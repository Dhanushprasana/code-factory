import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import * as fs from 'fs';
import * as path from 'path';
import { request as undiciRequest } from 'undici';
import { Repository } from 'typeorm';
import { RepositorySnapshotEntity } from '../repositories/entities/repository-snapshot.entity';
import { ReferenceSolutionEntity } from './entities/reference-solution.entity';
import { TaskEntity } from './entities/task.entity';

export interface HarborRefValidationRun {
  run_id: string;
  job_id: string;
  agent: 'oracle';
  status: 'queued' | 'running' | 'passed' | 'failed';
  requested_at: string;
  started_at: string | null;
  completed_at: string | null;
  reward: number | null;
  build_commands: string[];
  test_commands: string[];
  oracle_log: string | null;
  verifier_stdout: string | null;
  verifier_stderr: string | null;
  runner_log: string | null;
  error: string | null;
}

export interface HarborRefValidationState {
  current_run_id: string | null;
  latest_status: 'not_run' | 'queued' | 'running' | 'passed' | 'failed';
  runs: HarborRefValidationRun[];
}

const MAX_LOG_CHARS = 32_768;
const MAX_HARBOR_RUNS = 10;

@Injectable()
export class HarborReferenceValidationService {
  private readonly logger = new Logger(HarborReferenceValidationService.name);
  private readonly storagePath = process.env.ARTIFACT_STORAGE_PATH
    ? path.resolve(__dirname, '../../../../', process.env.ARTIFACT_STORAGE_PATH)
    : path.resolve(__dirname, '../../../../storage');

  constructor(
    private readonly config: ConfigService,
    @InjectRepository(ReferenceSolutionEntity)
    private readonly references: Repository<ReferenceSolutionEntity>,
    @InjectRepository(TaskEntity)
    private readonly tasks: Repository<TaskEntity>,
    @InjectRepository(RepositorySnapshotEntity)
    private readonly snapshots: Repository<RepositorySnapshotEntity>,
  ) {}

  private jobsRoot(): string {
    return path.join(this.storagePath, 'harbor-jobs');
  }

  private refValidationsRoot(): string {
    return path.join(this.storagePath, 'harbor-ref-validations');
  }

  private isSafeRelativePath(value: string): boolean {
    return (
      value.length > 0
      && !value.startsWith('/')
      && !value.includes('\\')
      && !value.includes('\0')
      && !value.includes(':')
      && value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
    );
  }

  private shouldCopyRepoEntry(sourcePath: string): boolean {
    const name = path.basename(sourcePath);
    const excluded = new Set([
      '.git',
      'node_modules',
      '.venv',
      'venv',
      '__pycache__',
      'dist',
      'build',
      '.next',
      '.turbo',
    ]);
    if (excluded.has(name)) {
      return false;
    }
    if (name.startsWith('.env') && !['.env.example', '.env.sample', '.env.template'].includes(name)) {
      return false;
    }
    return !fs.lstatSync(sourcePath).isSymbolicLink();
  }

  async startValidation(referenceId: string): Promise<ReferenceSolutionEntity> {
    const reference = await this.references.findOneBy({ id: referenceId });
    if (!reference) {
      throw new NotFoundException('Reference solution was not found.');
    }
    if (reference.status !== 'pending_review') {
      throw new BadRequestException('Harbor validation can only run on a reference awaiting review.');
    }

    const existingState = this.getHarborValidationState(reference);
    if (existingState?.runs.some((run) => run.status === 'queued' || run.status === 'running')) {
      throw new BadRequestException('A Harbor validation run is already in progress for this reference.');
    }

    const task = await this.tasks.findOneBy({ id: reference.taskId });
    if (!task) {
      throw new NotFoundException('Parent task was not found.');
    }

    const repoCheckoutPath = await this.resolveBaselineCheckoutPath(task);
    if (!repoCheckoutPath) {
      throw new BadRequestException(
        'Baseline repository snapshot checkout is not available on disk for Harbor validation.',
      );
    }

    const { buildCommands, testCommands } = this.resolveCommands(reference, repoCheckoutPath);
    const jobId = `refval-${reference.id.slice(0, 8)}-${Date.now()}`;
    const packageDir = path.join(this.refValidationsRoot(), jobId, 'package');
    const jobDir = path.join(this.jobsRoot(), jobId);

    await this.stageHarborPackage({
      packageDir,
      task,
      reference,
      repoCheckoutPath,
      buildCommands,
      testCommands,
    });

    await fs.promises.mkdir(jobDir, { recursive: true });
    const startedAt = new Date().toISOString();

    const jobYaml = [
      'schema_version: 1',
      `job_name: ${jobId}`,
      `jobs_dir: /workspace/storage/harbor-jobs/${jobId}/runs`,
      'n_concurrent_trials: 1',
      'n_attempts: 1',
      'timeout_multiplier: 2.0',
      '',
      'agents:',
      '  - name: oracle',
      '',
      'environment:',
      '  delete: true',
      '',
      'tasks:',
      `  - path: /workspace/storage/harbor-ref-validations/${jobId}/package`,
      '',
    ].join('\n');

    await fs.promises.writeFile(
      path.join(jobDir, 'meta.json'),
      JSON.stringify({
        jobId,
        purpose: 'reference_validation',
        referenceId: reference.id,
        taskId: task.id,
        taskTitle: task.title,
        harborAgent: 'oracle',
        startedAt,
      }),
      'utf8',
    );

    const runnerUrl = this.config.get<string>('HARBOR_RUNNER_URL', 'http://harbor:8020').replace(/\/+$/, '');
    try {
      const res = await undiciRequest(`${runnerUrl}/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          job_id: jobId,
          job_yaml: jobYaml,
          env: {},
        }),
      });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`Harbor runner returned HTTP ${res.statusCode}`);
      }
    } catch (error) {
      await fs.promises.rm(path.join(this.refValidationsRoot(), jobId), { recursive: true, force: true }).catch(() => undefined);
      await fs.promises.rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
      throw new ServiceUnavailableException(
        error instanceof Error
          ? `Could not start Harbor validation: ${error.message}`
          : 'Could not reach the Harbor runner container.',
      );
    }

    const newRun: HarborRefValidationRun = {
      run_id: jobId,
      job_id: jobId,
      agent: 'oracle',
      status: 'running',
      requested_at: startedAt,
      started_at: startedAt,
      completed_at: null,
      reward: null,
      build_commands: buildCommands,
      test_commands: testCommands,
      oracle_log: null,
      verifier_stdout: null,
      verifier_stderr: null,
      runner_log: null,
      error: null,
    };

    const previousRuns = existingState?.runs ?? [];
    const nextState: HarborRefValidationState = {
      current_run_id: jobId,
      latest_status: 'running',
      runs: [newRun, ...previousRuns].slice(0, MAX_HARBOR_RUNS),
    };

    reference.validation = {
      ...reference.validation,
      harbor_validation: nextState,
    };
    return this.references.save(reference);
  }

  async getValidationStatus(referenceId: string): Promise<ReferenceSolutionEntity> {
    const reference = await this.references.findOneBy({ id: referenceId });
    if (!reference) {
      throw new NotFoundException('Reference solution was not found.');
    }

    const state = this.getHarborValidationState(reference);
    if (!state || state.runs.length === 0) {
      return reference;
    }

    let changed = false;
    const updatedRuns = await Promise.all(
      state.runs.map(async (run) => {
        if (run.status !== 'queued' && run.status !== 'running') {
          return run;
        }
        const synced = await this.syncRunFromDisk(run);
        if (synced !== run) {
          changed = true;
        }
        return synced;
      }),
    );

    if (!changed) {
      return reference;
    }

    const latest = updatedRuns[0];
    const nextState: HarborRefValidationState = {
      current_run_id: state.current_run_id,
      latest_status: latest?.status ?? state.latest_status,
      runs: updatedRuns,
    };
    reference.validation = {
      ...reference.validation,
      harbor_validation: nextState,
    };
    return this.references.save(reference);
  }

  private getHarborValidationState(reference: ReferenceSolutionEntity): HarborRefValidationState | null {
    const raw = reference.validation?.harbor_validation;
    if (!raw || typeof raw !== 'object') {
      return null;
    }
    const obj = raw as Record<string, unknown>;
    const runs = Array.isArray(obj.runs) ? (obj.runs as HarborRefValidationRun[]) : [];
    const latestStatus = typeof obj.latest_status === 'string'
      ? (obj.latest_status as HarborRefValidationState['latest_status'])
      : (runs[0]?.status ?? 'not_run');
    return {
      current_run_id: typeof obj.current_run_id === 'string' ? obj.current_run_id : null,
      latest_status: latestStatus,
      runs,
    };
  }

  private async syncRunFromDisk(run: HarborRefValidationRun): Promise<HarborRefValidationRun> {
    const jobDir = path.join(this.jobsRoot(), run.job_id);
    if (!fs.existsSync(jobDir)) {
      return run;
    }

    const statusJson = this.readJsonSafe(path.join(jobDir, 'status.json'));
    const runsDir = path.join(jobDir, 'runs');
    const resultJson = this.findResultJson(runsDir);
    const trialDir = this.findFirstTrialDir(runsDir);

    const runnerLog = this.readTailSafe(path.join(jobDir, 'runner.log'));
    const oracleLog = trialDir ? this.readTailSafe(path.join(trialDir, 'agent', 'oracle.txt')) : null;
    const verifierStdout = trialDir ? this.readTailSafe(path.join(trialDir, 'verifier', 'test-stdout.txt')) : null;
    const verifierStderr = trialDir ? this.readTailSafe(path.join(trialDir, 'verifier', 'test-stderr.txt')) : null;
    const rewardText = trialDir ? this.readTextSafe(path.join(trialDir, 'verifier', 'reward.txt')) : null;
    const exceptionLine = trialDir ? this.readLastNonEmptyLine(path.join(trialDir, 'exception.txt')) : null;

    let reward: number | null = run.reward;
    if (rewardText !== null && rewardText.trim() !== '') {
      const parsed = Number(rewardText.trim());
      if (Number.isFinite(parsed)) {
        reward = parsed;
      }
    }

    const isResultFinished = Boolean(resultJson?.finished_at);
    const isRunnerRunning = statusJson?.status === 'running' && !isResultFinished;

    let status: HarborRefValidationRun['status'] = run.status;
    let error: string | null = run.error;
    let completedAt: string | null = run.completed_at;

    if (statusJson?.status === 'failed' && !isRunnerRunning) {
      status = 'failed';
      error = (typeof statusJson.error === 'string' && statusJson.error)
        || exceptionLine
        || 'Harbor oracle validation job failed.';
      completedAt = (statusJson.finished_at as string | undefined)
        ?? (resultJson?.finished_at as string | undefined)
        ?? new Date().toISOString();
    } else if (!isRunnerRunning && (isResultFinished || statusJson?.status === 'completed')) {
      const erroredTrials = Number((resultJson?.stats as Record<string, unknown> | undefined)?.n_errored_trials ?? 0);
      const evals = (resultJson?.stats as { evals?: Record<string, any> } | undefined)?.evals;
      let meanScore: number | null = null;
      if (evals && typeof evals === 'object') {
        const firstEval = Object.values(evals)[0] as Record<string, any> | undefined;
        const mean = firstEval?.metrics?.[0]?.mean;
        if (typeof mean === 'number') {
          meanScore = mean;
        }
      }
      if (reward === null && meanScore !== null) {
        reward = meanScore;
      }

      const passed = erroredTrials === 0 && ((reward !== null && reward >= 1) || (meanScore !== null && meanScore >= 1));
      status = passed ? 'passed' : 'failed';
      error = passed
        ? null
        : (typeof statusJson?.error === 'string' && statusJson.error)
          || exceptionLine
          || 'Harbor oracle verification failed (reward 0).';
      completedAt = (resultJson?.finished_at as string | undefined)
        ?? (statusJson?.finished_at as string | undefined)
        ?? new Date().toISOString();
    }

    if (status === 'passed' || status === 'failed') {
      await fs.promises.rm(path.join(this.refValidationsRoot(), run.job_id), {
        recursive: true,
        force: true,
      }).catch((err: unknown) => {
        this.logger.warn(`Could not clean staged Harbor validation package for ${run.job_id}: ${String(err)}`);
      });
    }

    return {
      ...run,
      status,
      completed_at: completedAt,
      reward,
      oracle_log: oracleLog ?? run.oracle_log,
      verifier_stdout: verifierStdout ?? run.verifier_stdout,
      verifier_stderr: verifierStderr ?? run.verifier_stderr,
      runner_log: runnerLog ?? run.runner_log,
      error,
    };
  }

  private async resolveBaselineCheckoutPath(task: TaskEntity): Promise<string | null> {
    const firstBaseline = Array.isArray(task.baselineManifest) ? task.baselineManifest[0] : undefined;
    if (!firstBaseline || typeof firstBaseline.snapshotId !== 'string') {
      return null;
    }
    const snapshot = await this.snapshots
      .createQueryBuilder('snapshot')
      .addSelect('snapshot.checkoutPath')
      .where('snapshot.id = :snapshotId', { snapshotId: firstBaseline.snapshotId })
      .getOne();
    if (snapshot?.checkoutPath && fs.existsSync(snapshot.checkoutPath)) {
      return snapshot.checkoutPath;
    }
    return null;
  }

  private resolveCommands(
    reference: ReferenceSolutionEntity,
    repoPath: string,
  ): { buildCommands: string[]; testCommands: string[] } {
    const workspaceRepos = (
      reference.validation?.workspace as {
        repositories?: Array<{ build_commands?: string[]; test_commands?: string[] }>;
      } | undefined
    )?.repositories ?? [];
    const existingBuild = workspaceRepos.flatMap((r) => r.build_commands ?? []).filter(Boolean);
    const existingTests = workspaceRepos.flatMap((r) => r.test_commands ?? []).filter(Boolean);
    if (existingBuild.length > 0 || existingTests.length > 0) {
      return { buildCommands: existingBuild, testCommands: existingTests };
    }

    const buildCommands: string[] = [];
    const testCommands: string[] = [];
    const pkgJsonPath = path.join(repoPath, 'package.json');
    if (fs.existsSync(pkgJsonPath)) {
      try {
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
          packageManager?: unknown;
          scripts?: Record<string, unknown>;
        };
        const scripts = pkgJson.scripts ?? {};
        const declared = typeof pkgJson.packageManager === 'string'
          ? pkgJson.packageManager.split('@')[0].trim()
          : '';
        const pm = ['npm', 'pnpm', 'yarn', 'nub'].includes(declared)
          ? declared
          : fs.existsSync(path.join(repoPath, 'pnpm-lock.yaml'))
            ? 'pnpm'
            : fs.existsSync(path.join(repoPath, 'yarn.lock'))
              ? 'yarn'
              : 'npm';
        if (typeof scripts.build === 'string') {
          buildCommands.push(`${pm} run build`);
        }
        if (typeof scripts.test === 'string') {
          testCommands.push(`${pm} run test`);
        }
      } catch {
        // Ignore malformed package.json
      }
    } else if (
      fs.existsSync(path.join(repoPath, 'pyproject.toml'))
      || fs.existsSync(path.join(repoPath, 'requirements.txt'))
    ) {
      testCommands.push('pytest -v');
    } else if (fs.existsSync(path.join(repoPath, 'go.mod'))) {
      testCommands.push('go test ./...');
    }

    return { buildCommands, testCommands };
  }

  private async stageHarborPackage(input: {
    packageDir: string;
    task: TaskEntity;
    reference: ReferenceSolutionEntity;
    repoCheckoutPath: string;
    buildCommands: string[];
    testCommands: string[];
  }): Promise<void> {
    const { packageDir, task, reference, repoCheckoutPath, buildCommands, testCommands } = input;
    const envDir = path.join(packageDir, 'environment');
    const solutionDir = path.join(packageDir, 'solution');
    const testsDir = path.join(packageDir, 'tests');
    await Promise.all([
      fs.promises.mkdir(envDir, { recursive: true }),
      fs.promises.mkdir(solutionDir, { recursive: true }),
      fs.promises.mkdir(testsDir, { recursive: true }),
    ]);

    await fs.promises.cp(repoCheckoutPath, path.join(envDir, 'repo'), {
      recursive: true,
      filter: (src) => this.shouldCopyRepoEntry(src),
    });

    const instructionMd = this.renderInstructionMarkdown(task);
    const taskToml = this.renderTaskToml(task, reference);
    const dockerfile = this.renderDockerfile(repoCheckoutPath);
    const solveSh = this.renderSolveScript(reference);

    const writtenTestFiles: string[] = [];
    const patchText = (reference.patches ?? []).map((p) => p.patch_diff).join('\n');
    for (const test of reference.tests ?? []) {
      const filePath = typeof test.file_path === 'string' ? test.file_path : '';
      const content = typeof test.content === 'string' ? test.content : '';
      if (!this.isSafeRelativePath(filePath) || !content) {
        continue;
      }
      if (patchText.includes(`+++ b/${filePath}\n`) || patchText.includes(`--- a/${filePath}\n`)) {
        continue;
      }
      const dest = path.join(testsDir, 'files', filePath);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.writeFile(dest, content.replace(/\r\n/g, '\n'), 'utf8');
      writtenTestFiles.push(filePath);
    }

    const testSh = this.renderTestScript(testCommands, writtenTestFiles, buildCommands);

    await Promise.all([
      fs.promises.writeFile(path.join(packageDir, 'instruction.md'), instructionMd, 'utf8'),
      fs.promises.writeFile(path.join(packageDir, 'task.toml'), taskToml, 'utf8'),
      fs.promises.writeFile(path.join(envDir, 'Dockerfile'), dockerfile, 'utf8'),
      fs.promises.writeFile(path.join(solutionDir, 'solve.sh'), solveSh, { encoding: 'utf8', mode: 0o755 }),
      fs.promises.writeFile(path.join(testsDir, 'test.sh'), testSh, { encoding: 'utf8', mode: 0o755 }),
    ]);
  }

  private renderInstructionMarkdown(task: TaskEntity): string {
    const reqs = (task.requirements ?? []).map((r) => `- ${r}`).join('\n');
    const acs = (task.acceptanceCriteria ?? []).map((a) => `- ${a}`).join('\n');
    const cons = (task.constraints ?? []).map((c) => `- ${c}`).join('\n');
    return [
      `# ${task.title}`,
      '',
      task.description,
      '',
      '## Requirements',
      reqs || '- Implement the requested change.',
      '',
      '## Acceptance Criteria',
      acs || '- All existing and new tests pass.',
      ...(cons ? ['', '## Constraints', cons] : []),
      '',
    ].join('\n');
  }

  private renderTaskToml(task: TaskEntity, reference: ReferenceSolutionEntity): string {
    return [
      'version = "1.0"',
      '',
      '[metadata]',
      `task_id = "${task.id}"`,
      `task_version = ${task.currentVersion}`,
      `reference_version = ${reference.version}`,
      `category = "${task.category}"`,
      `difficulty = "${task.difficulty}"`,
      '',
      '[verifier]',
      'timeout_sec = 1800.0',
      'environment_mode = "shared"',
      '',
      '[agent]',
      'timeout_sec = 1800.0',
      '',
      '[environment]',
      'build_timeout_sec = 600.0',
      'cpus = 2',
      'memory_mb = 4096',
      'storage_mb = 10240',
      '',
    ].join('\n');
  }

  private renderDockerfile(repoPath: string): string {
    const pkgJsonPath = path.join(repoPath, 'package.json');
    const hasPkgJson = fs.existsSync(pkgJsonPath);
    const hasYarn = fs.existsSync(path.join(repoPath, 'yarn.lock'));
    const hasPnpm = fs.existsSync(path.join(repoPath, 'pnpm-lock.yaml'));
    const hasPy = fs.existsSync(path.join(repoPath, 'pyproject.toml')) || fs.existsSync(path.join(repoPath, 'requirements.txt'));
    const hasGo = fs.existsSync(path.join(repoPath, 'go.mod'));
    const hasCpp = fs.existsSync(path.join(repoPath, 'CMakeLists.txt'))
      || fs.existsSync(path.join(repoPath, 'meson.build'))
      || fs.existsSync(path.join(repoPath, 'Makefile'));

    if (hasPkgJson) {
      let declaredManager = '';
      let nubVersion = '0.8.3';
      try {
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { packageManager?: unknown };
        if (typeof pkgJson.packageManager === 'string') {
          const [name, rawVersion] = pkgJson.packageManager.split('@');
          declaredManager = name.trim();
          if (declaredManager === 'nub' && rawVersion && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.]+)?$/.test(rawVersion.trim())) {
            nubVersion = rawVersion.trim();
          }
        }
      } catch {
        // Fall back to lockfile detection.
      }

      if (declaredManager === 'nub') {
        return [
          'FROM node:22-bookworm-slim',
          '',
          'RUN apt-get update && apt-get install -y --no-install-recommends bash curl git python3 ca-certificates \\',
          '    && rm -rf /var/lib/apt/lists/*',
          '',
          'RUN arch="$(dpkg --print-architecture)" \\',
          '    && case "$arch" in amd64) nub_arch="x64";; arm64) nub_arch="arm64";; *) echo "Unsupported arch: $arch" >&2; exit 1;; esac \\',
          '    && mkdir -p /opt/nub \\',
          `    && curl -fsSL "https://github.com/nubjs/nub/releases/download/v${nubVersion}/nub-linux-\${nub_arch}.tar.gz" -o /tmp/nub.tar.gz \\`,
          '    && tar -xzf /tmp/nub.tar.gz -C /opt/nub \\',
          '    && rm -f /tmp/nub.tar.gz \\',
          '    && chmod +x /opt/nub/bin/nub \\',
          '    && ln -sf /opt/nub/bin/nub /usr/local/bin/nub',
          '',
          'WORKDIR /workspace',
          'COPY repo/ /workspace/',
          'RUN nub install',
          'RUN git init -q && git config user.email "harbor@local" && git config user.name "Harbor" && git add -A && git commit -q -m "baseline"',
          '',
        ].join('\n');
      }

      const installCmd = declaredManager === 'yarn' || (!declaredManager && hasYarn)
        ? 'yarn install --frozen-lockfile'
        : declaredManager === 'pnpm' || (!declaredManager && hasPnpm)
          ? 'corepack enable && pnpm install --frozen-lockfile'
          : 'npm install';
      return [
        'FROM node:22-bookworm-slim',
        '',
        'RUN apt-get update && apt-get install -y --no-install-recommends bash git python3 ca-certificates \\',
        '    && rm -rf /var/lib/apt/lists/*',
        '',
        'WORKDIR /workspace',
        'COPY repo/ /workspace/',
        `RUN ${installCmd}`,
        'RUN git init -q && git config user.email "harbor@local" && git config user.name "Harbor" && git add -A && git commit -q -m "baseline"',
        '',
      ].join('\n');
    }

    if (hasPy) {
      const installCmd = fs.existsSync(path.join(repoPath, 'requirements.txt'))
        ? 'pip install --no-cache-dir -r requirements.txt'
        : 'pip install --no-cache-dir -e .';
      return [
        'FROM python:3.12-slim',
        '',
        'RUN apt-get update && apt-get install -y --no-install-recommends bash git ca-certificates \\',
        '    && rm -rf /var/lib/apt/lists/*',
        '',
        'WORKDIR /workspace',
        'COPY repo/ /workspace/',
        `RUN ${installCmd}`,
        'RUN git init -q && git config user.email "harbor@local" && git config user.name "Harbor" && git add -A && git commit -q -m "baseline"',
        '',
      ].join('\n');
    }

    if (hasGo) {
      return [
        'FROM golang:1.22-bookworm',
        '',
        'WORKDIR /workspace',
        'COPY repo/ /workspace/',
        'RUN go mod download',
        'RUN git init -q && git config user.email "harbor@local" && git config user.name "Harbor" && git add -A && git commit -q -m "baseline"',
        '',
      ].join('\n');
    }

    if (hasCpp) {
      return [
        'FROM ubuntu:24.04',
        '',
        'RUN apt-get update && apt-get install -y --no-install-recommends bash git python3 ca-certificates build-essential cmake ninja-build meson pkg-config \\',
        '    && rm -rf /var/lib/apt/lists/*',
        '',
        'WORKDIR /workspace',
        'COPY repo/ /workspace/',
        'RUN git init -q && git config user.email "harbor@local" && git config user.name "Harbor" && git add -A && git commit -q -m "baseline"',
        '',
      ].join('\n');
    }

    return [
      'FROM ubuntu:24.04',
      '',
      'RUN apt-get update && apt-get install -y --no-install-recommends bash git python3 ca-certificates \\',
      '    && rm -rf /var/lib/apt/lists/*',
      '',
      'WORKDIR /workspace',
      'COPY repo/ /workspace/',
      'RUN git init -q && git config user.email "harbor@local" && git config user.name "Harbor" && git add -A && git commit -q -m "baseline"',
      '',
    ].join('\n');
  }

  private renderSolveScript(reference: ReferenceSolutionEntity): string {
    if (reference.solveScript && reference.solveScript.trim()) {
      return reference.solveScript.replace(/\r\n/g, '\n');
    }
    const patchDiffs = (reference.patches ?? [])
      .map((p) => p.patch_diff)
      .filter((diff) => typeof diff === 'string' && diff.trim().length > 0);
    if (patchDiffs.length > 0) {
      const combined = patchDiffs.join('\n').replace(/\r\n/g, '\n');
      return [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'cd /workspace',
        "git apply --whitespace=nowarn - <<'__HARBOR_PATCH__'",
        combined,
        '__HARBOR_PATCH__',
        '',
      ].join('\n');
    }
    return [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `# Reference solution v${reference.version}`,
      'echo "No solve_script or patch recorded for this reference." >&2',
      'exit 1',
      '',
    ].join('\n');
  }

  private toVerboseTestCommand(cmd: string): string {
    const trimmed = cmd.trim();
    if (!trimmed) return trimmed;
    if (/^nub\s+run\s+test\b/.test(trimmed) && !trimmed.includes('--reporter')) {
      return `${trimmed} -- --reporter=verbose`;
    }
    if (/\bvitest\b/.test(trimmed) && !trimmed.includes('--reporter')) {
      return `${trimmed} --reporter=verbose`;
    }
    if (/\bjest\b/.test(trimmed) && !trimmed.includes('--verbose')) {
      return `${trimmed} --verbose`;
    }
    if (/\bpytest\b/.test(trimmed) && !/\s(-v|--verbose)\b/.test(trimmed)) {
      return `${trimmed} -v`;
    }
    return trimmed;
  }

  private renderTestScript(
    testCommands: string[],
    extraTestFiles: string[],
    buildCommands: string[],
  ): string {
    const lines = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      '',
      'mkdir -p /logs/verifier',
    ];
    if (extraTestFiles.length > 0) {
      lines.push('if [ -d /tests/files ]; then cp -r /tests/files/. /workspace/; fi');
    }
    const commands = (testCommands.length ? testCommands : ['echo "No test command configured"'])
      .map((cmd) => this.toVerboseTestCommand(cmd));
    lines.push('set +e');
    lines.push('STATUS=0');
    for (const cmd of buildCommands) {
      lines.push(`echo "=== [Harbor Verifier] Build: ${cmd.replace(/"/g, '\\"')} ==="`);
      lines.push(`${cmd} || STATUS=$?`);
    }
    if (buildCommands.length > 0) {
      lines.push('if [ "$STATUS" -eq 0 ]; then');
      for (const cmd of commands) {
        lines.push(`  echo "=== [Harbor Verifier] Test: ${cmd.replace(/"/g, '\\"')} ==="`);
        lines.push(`  ${cmd} || STATUS=$?`);
      }
      lines.push('fi');
    } else {
      for (const cmd of commands) {
        lines.push(`echo "=== [Harbor Verifier] Test: ${cmd.replace(/"/g, '\\"')} ==="`);
        lines.push(`${cmd} || STATUS=$?`);
      }
    }
    lines.push('set -e');
    lines.push('if [ "$STATUS" -eq 0 ]; then echo 1 > /logs/verifier/reward.txt; else echo 0 > /logs/verifier/reward.txt; fi');
    lines.push('exit "$STATUS"');
    lines.push('');
    return lines.join('\n');
  }

  private readJsonSafe(filePath: string): Record<string, any> | null {
    try {
      if (!fs.existsSync(filePath)) return null;
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return null;
    }
  }

  private readTextSafe(filePath: string): string | null {
    try {
      if (!fs.existsSync(filePath)) return null;
      return fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
  }

  private readTailSafe(filePath: string): string | null {
    const text = this.readTextSafe(filePath);
    if (text === null) return null;
    if (text.length <= MAX_LOG_CHARS) return text;
    return `... (truncated)\n${text.slice(-MAX_LOG_CHARS)}`;
  }

  private readLastNonEmptyLine(filePath: string): string | null {
    const text = this.readTextSafe(filePath);
    if (!text) return null;
    const lines = text.trim().split(/\r?\n/).filter(Boolean);
    return lines.length > 0 ? lines[lines.length - 1] : null;
  }

  private findResultJson(runsDir: string): Record<string, any> | null {
    try {
      if (!fs.existsSync(runsDir)) return null;
      for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(runsDir, entry.name, 'result.json');
        if (fs.existsSync(candidate)) {
          return JSON.parse(fs.readFileSync(candidate, 'utf8'));
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  private findFirstTrialDir(runsDir: string): string | null {
    try {
      if (!fs.existsSync(runsDir)) return null;
      for (const runEntry of fs.readdirSync(runsDir, { withFileTypes: true })) {
        if (!runEntry.isDirectory()) continue;
        const runPath = path.join(runsDir, runEntry.name);
        for (const trialEntry of fs.readdirSync(runPath, { withFileTypes: true })) {
          if (trialEntry.isDirectory()) {
            return path.join(runPath, trialEntry.name);
          }
        }
      }
      return null;
    } catch {
      return null;
    }
  }
}
