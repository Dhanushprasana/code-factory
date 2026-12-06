import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { request as undiciRequest } from 'undici';
import { Repository } from 'typeorm';
import { AgentEntity } from '../agents/entities/agent.entity';
import { RepositoryAnalysisEntity } from '../analysis/entities/repository-analysis.entity';
import {
  extractExistingFeaturesFromAnalysis,
  extractWorkspaceTestCases,
  parseRunnerTestCases,
} from '../common/test-case-parser';
import { TaskEntity } from './entities/task.entity';
import { HarborPackageService } from './harbor-package.service';

const execFileAsync = promisify(execFile);

const AGENT_CREDENTIAL_REFERENCES = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
]);

export interface HarborPackageSummaryRef {
  packageId: string;
  title: string;
}

export interface HarborPackageRunArtifacts {
  packageId: string;
  title: string;
  status: 'queued' | 'running' | 'passed' | 'failed';
  score: number | null;
  error: string | null;
  containerName: string | null;
  gitDiff: string;
  changedFiles: string[];
  files: Array<{ path: string; size: number; content: string }>;
}

export interface HarborRunSummary {
  id: string;
  jobId: string;
  agentId: string;
  agentName: string;
  provider: string;
  harborAgent: string;
  modelName: string;
  packageId: string | null;
  packages?: HarborPackageSummaryRef[];
  taskTitle: string;
  status: 'queued' | 'running' | 'passed' | 'failed';
  passedTasks: number;
  totalTasks: number;
  score: number;
  durationSeconds: number;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

@Injectable()
export class HarborRunnerService {
  private readonly storagePath = process.env.ARTIFACT_STORAGE_PATH
    ? path.resolve(__dirname, '../../../../', process.env.ARTIFACT_STORAGE_PATH)
    : path.resolve(__dirname, '../../../../storage');

  constructor(
    private readonly config: ConfigService,
    @InjectRepository(AgentEntity)
    private readonly agents: Repository<AgentEntity>,
    private readonly harborPackages: HarborPackageService,
    @Optional()
    @InjectRepository(TaskEntity)
    private readonly tasks?: Repository<TaskEntity>,
    @Optional()
    @InjectRepository(RepositoryAnalysisEntity)
    private readonly analyses?: Repository<RepositoryAnalysisEntity>,
  ) {}

  private jobsRoot(): string {
    return path.join(this.storagePath, 'harbor-jobs');
  }

  async startRun(input: {
    agentId?: string;
    agentIds?: string[];
    packageId?: string;
    packageIds?: string[];
  }): Promise<HarborRunSummary[]> {
    const allAgents = await this.agents.find({ order: { createdAt: 'DESC' } });
    let targetAgents: AgentEntity[];
    if (Array.isArray(input.agentIds)) {
      const requestedAgentIds = input.agentIds.filter((id) => typeof id === 'string' && id.trim());
      if (requestedAgentIds.includes('all')) {
        targetAgents = allAgents.filter((a) => a.status === 'ready');
      } else if (requestedAgentIds.length === 0) {
        throw new BadRequestException('Select at least one agent to run Harbor.');
      } else {
        const idSet = new Set(requestedAgentIds);
        targetAgents = allAgents.filter((a) => idSet.has(a.id));
      }
    } else {
      targetAgents = !input.agentId || input.agentId === 'all'
        ? allAgents.filter((a) => a.status === 'ready')
        : allAgents.filter((a) => a.id === input.agentId);
    }

    if (!targetAgents.length) {
      const isAll = Array.isArray(input.agentIds)
        ? input.agentIds.includes('all')
        : !input.agentId || input.agentId === 'all';
      throw new BadRequestException(
        isAll
          ? 'No ready agents found. Register or set an agent to Ready in Settings.'
          : 'Selected agent(s) were not found.',
      );
    }

    const packages = await this.harborPackages.listPackages();
    let targetPackages;
    if (Array.isArray(input.packageIds)) {
      const requestedPackageIds = input.packageIds.filter((id) => typeof id === 'string' && id.trim());
      if (requestedPackageIds.includes('all')) {
        targetPackages = packages;
      } else if (requestedPackageIds.length === 0) {
        throw new BadRequestException('Select at least one Harbor package to run.');
      } else {
        const pkgSet = new Set(requestedPackageIds);
        targetPackages = packages.filter((p) => pkgSet.has(p.packageId));
      }
    } else {
      targetPackages = !input.packageId || input.packageId === 'all'
        ? packages
        : packages.filter((p) => p.packageId === input.packageId);
    }

    if (!targetPackages.length) {
      const isAllPackages = Array.isArray(input.packageIds)
        ? input.packageIds.includes('all')
        : !input.packageId || input.packageId === 'all';
      throw new BadRequestException(
        isAllPackages
          ? 'No finalized Harbor packages found. Finalize an approved task first.'
          : 'Selected Harbor package(s) were not found.',
      );
    }

    const runnerUrl = this.config.get<string>('HARBOR_RUNNER_URL', 'http://harbor:8020').replace(/\/+$/, '');
    const queued: HarborRunSummary[] = [];

    for (const agent of targetAgents) {
      const harborAgent = typeof agent.settings?.harborAgent === 'string' && agent.settings.harborAgent.trim()
        ? agent.settings.harborAgent.trim()
        : 'aider';

      const rawModel = (agent.modelName || '').trim();
      const isOpenRouter = agent.provider.toLowerCase().includes('openrouter') || rawModel.startsWith('openrouter/');
      const isGeminiNative = !isOpenRouter && ['antigravity-cli', 'antigravity-sdk', 'gemini-cli'].includes(harborAgent);
      const modelName = isOpenRouter && rawModel.startsWith('openrouter/')
        ? rawModel.slice('openrouter/'.length)
        : rawModel || 'nvidia/nemotron-3.5-super-vl:free';

      const credentialReference = agent.credentialReference?.trim();
      if (credentialReference && !AGENT_CREDENTIAL_REFERENCES.has(credentialReference)) {
        throw new BadRequestException('Agent credential reference is not supported.');
      }
      const apiKeyEnv = credentialReference || 'OPENROUTER_API_KEY';
      const apiKey = process.env[apiKeyEnv]?.trim() || '';

      const jobId = `run-${harborAgent}-${Date.now()}-${agent.id.slice(0, 6)}`;
      const jobDir = path.join(this.jobsRoot(), jobId);
      await fs.promises.mkdir(jobDir, { recursive: true });

      const taskPathsYaml = targetPackages
        .map((pkg) => `  - path: /workspace/storage/harbor-packages/${pkg.packageId}`)
        .join('\n');

      const agentLines = [
        `  - name: ${harborAgent}`,
        `    model_name: ${modelName}`,
        '    override_setup_timeout_sec: 180',
      ];
      if (isOpenRouter) {
        agentLines.push(
          '    base_url: https://openrouter.ai/api/v1',
          `    model_api_key_name: ${apiKeyEnv}`,
          '    model_api_format: openai_chat_completions',
          '    skip_model_parsing: true',
        );
      } else if (isGeminiNative) {
        agentLines.push(
          '    skip_model_parsing: true',
          `    model_api_key_name: ${apiKeyEnv || 'GEMINI_API_KEY'}`,
        );
      } else if (apiKeyEnv) {
        agentLines.push(`    model_api_key_name: ${apiKeyEnv}`);
      }

      const jobYaml = [
        'schema_version: 1',
        `job_name: ${jobId}`,
        `jobs_dir: /workspace/storage/harbor-jobs/${jobId}/runs`,
        'n_concurrent_trials: 1',
        'n_attempts: 1',
        'timeout_multiplier: 2.0',
        '',
        'agents:',
        ...agentLines,
        '',
        'environment:',
        '  delete: false',
        '',
        'tasks:',
        taskPathsYaml,
        '',
      ].join('\n');

      const startedAt = new Date().toISOString();
      const taskTitle = targetPackages.length === 1
        ? targetPackages[0].title
        : targetPackages.length === packages.length
          ? `All packages (${targetPackages.length})`
          : `${targetPackages.length} selected packages`;

      const selectedPackages: HarborPackageSummaryRef[] = targetPackages.map((pkg) => ({
        packageId: pkg.packageId,
        title: pkg.title,
      }));

      await fs.promises.writeFile(
        path.join(jobDir, 'meta.json'),
        JSON.stringify({
          jobId,
          agentId: agent.id,
          agentName: agent.name,
          provider: agent.provider,
          harborAgent,
          modelName,
          packageId: targetPackages.length === 1 ? targetPackages[0].packageId : null,
          packages: selectedPackages,
          taskTitle,
          totalTasks: targetPackages.length,
          startedAt,
        }),
        'utf8',
      );

      try {
        const res = await undiciRequest(`${runnerUrl}/run`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            job_id: jobId,
            job_yaml: jobYaml,
            env: apiKey ? { [apiKeyEnv]: apiKey } : {},
          }),
        });
        if (res.statusCode < 200 || res.statusCode >= 300) {
          throw new Error(`Harbor runner returned HTTP ${res.statusCode}`);
        }
      } catch (error) {
        throw new ServiceUnavailableException(
          error instanceof Error
            ? `Could not start Harbor run: ${error.message}`
            : 'Could not reach the Harbor runner container.',
        );
      }

      queued.push({
        id: jobId,
        jobId,
        agentId: agent.id,
        agentName: agent.name,
        provider: agent.provider,
        harborAgent,
        modelName,
        packageId: targetPackages.length === 1 ? targetPackages[0].packageId : null,
        packages: selectedPackages,
        taskTitle,
        status: 'running',
        passedTasks: 0,
        totalTasks: targetPackages.length,
        score: 0,
        durationSeconds: 0,
        startedAt,
        finishedAt: null,
        error: null,
      });
    }

    return queued;
  }

  async listRuns(): Promise<HarborRunSummary[]> {
    const root = this.jobsRoot();
    if (!fs.existsSync(root)) {
      return [];
    }
    const allAgents = await this.agents.find();
    const packages = await this.harborPackages.listPackages();
    const pkgById = new Map(packages.map((p) => [p.packageId, p]));

    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    const summaries: HarborRunSummary[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const jobDir = path.join(root, entry.name);
      const meta = this.readJsonSafe(path.join(jobDir, 'meta.json'));
      const statusJson = this.readJsonSafe(path.join(jobDir, 'status.json'));
      const resultJson = this.findResultJson(path.join(jobDir, 'runs'));
      const jobYamlText = this.readTextSafe(path.join(jobDir, 'job.yaml'));

      let harborAgent = typeof meta?.harborAgent === 'string' ? meta.harborAgent : '';
      let modelName = typeof meta?.modelName === 'string' ? meta.modelName : '';
      let packageId = typeof meta?.packageId === 'string' ? meta.packageId : null;
      if (!harborAgent && jobYamlText) {
        harborAgent = /- name:\s*(\S+)/.exec(jobYamlText)?.[1] ?? 'aider';
      }
      if (!modelName && jobYamlText) {
        modelName = /model_name:\s*(\S+)/.exec(jobYamlText)?.[1] ?? 'unknown';
      }
      if (!packageId && jobYamlText) {
        packageId = /harbor-packages\/([^\s]+)/.exec(jobYamlText)?.[1] ?? null;
      }

      const matchedAgent = (typeof meta?.agentId === 'string'
        ? allAgents.find((a) => a.id === meta.agentId)
        : undefined)
        ?? allAgents.find((a) => a.settings?.harborAgent === harborAgent);

      const totalTasks = typeof resultJson?.n_total_trials === 'number'
        ? resultJson.n_total_trials
        : (typeof meta?.totalTasks === 'number' ? meta.totalTasks : 1);

      let score = 0;
      let passedTasks = 0;
      const evals = (resultJson?.stats as { evals?: Record<string, any> } | undefined)?.evals;
      if (evals && typeof evals === 'object') {
        const firstEval = Object.values(evals)[0] as Record<string, any> | undefined;
        const mean = firstEval?.metrics?.[0]?.mean;
        if (typeof mean === 'number') {
          score = Math.round(mean * 100);
          passedTasks = Math.round(mean * totalTasks);
        }
      }

      const startedAt = (resultJson?.started_at as string | undefined)
        ?? (statusJson?.started_at as string | undefined)
        ?? (meta?.startedAt as string | undefined)
        ?? (await fs.promises.stat(jobDir)).mtime.toISOString();
      const finishedAt = (resultJson?.finished_at as string | undefined)
        ?? (statusJson?.finished_at as string | undefined)
        ?? null;

      let durationSeconds = 0;
      if (startedAt && finishedAt) {
        const ms = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
        if (Number.isFinite(ms) && ms >= 0) {
          durationSeconds = Math.round(ms / 1000);
        }
      }

      let status: HarborRunSummary['status'] = 'running';
      const erroredTrials = Number((resultJson?.stats as Record<string, any> | undefined)?.n_errored_trials ?? 0);
      const isResultFinished = Boolean(resultJson?.finished_at);
      const isRunnerRunning = statusJson?.status === 'running' && !isResultFinished;

      if (statusJson?.status === 'failed') {
        status = 'failed';
      } else if (isRunnerRunning) {
        status = 'running';
      } else if (resultJson && isResultFinished) {
        if (erroredTrials > 0) {
          status = 'failed';
          score = 0;
          passedTasks = 0;
        } else {
          status = score > 0 ? 'passed' : 'failed';
        }
      } else if (statusJson?.status === 'completed') {
        status = score > 0 ? 'passed' : 'failed';
      }

      const exceptionSummary = this.findTrialException(path.join(jobDir, 'runs'));
      const errorText = typeof statusJson?.error === 'string'
        ? statusJson.error
        : exceptionSummary;

      const taskTitle = (meta?.taskTitle as string | undefined)
        ?? (packageId ? pkgById.get(packageId)?.title : undefined)
        ?? packageId
        ?? entry.name;

      summaries.push({
        id: entry.name,
        jobId: entry.name,
        agentId: matchedAgent?.id ?? (typeof meta?.agentId === 'string' ? meta.agentId : harborAgent),
        agentName: matchedAgent?.name ?? (typeof meta?.agentName === 'string' ? meta.agentName : harborAgent),
        provider: matchedAgent?.provider ?? (typeof meta?.provider === 'string' ? meta.provider : 'Harbor'),
        harborAgent: harborAgent || 'aider',
        modelName,
        packageId,
        taskTitle,
        status,
        passedTasks,
        totalTasks,
        score,
        durationSeconds,
        startedAt,
        finishedAt,
        error: errorText,
      });
    }

    return summaries.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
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

  private findTrialException(runsDir: string): string | null {
    try {
      if (!fs.existsSync(runsDir)) return null;
      for (const runEntry of fs.readdirSync(runsDir, { withFileTypes: true })) {
        if (!runEntry.isDirectory()) continue;
        const runPath = path.join(runsDir, runEntry.name);
        for (const trialEntry of fs.readdirSync(runPath, { withFileTypes: true })) {
          if (!trialEntry.isDirectory()) continue;
          const excFile = path.join(runPath, trialEntry.name, 'exception.txt');
          if (fs.existsSync(excFile)) {
            const lines = fs.readFileSync(excFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
            if (lines.length) {
              return lines[lines.length - 1];
            }
          }
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  async getRunArtifacts(jobId: string): Promise<{
    jobId: string;
    containerName: string | null;
    gitDiff: string;
    changedFiles: string[];
    files: Array<{ path: string; size: number; content: string }>;
    packages: HarborPackageRunArtifacts[];
  }> {
    if (!/^[a-zA-Z0-9_-]+$/.test(jobId)) {
      throw new BadRequestException('Invalid Harbor job identifier.');
    }
    const jobDir = path.join(this.jobsRoot(), jobId);
    if (!fs.existsSync(jobDir)) {
      throw new BadRequestException('Harbor job was not found.');
    }

    const meta = this.readJsonSafe(path.join(jobDir, 'meta.json'));
    const statusJson = this.readJsonSafe(path.join(jobDir, 'status.json'));
    const jobYamlText = this.readTextSafe(path.join(jobDir, 'job.yaml')) ?? '';
    const selectedPackages = await this.resolveSelectedPackages(meta, jobYamlText);

    let gitDiff = this.readTextSafe(path.join(jobDir, 'agent_diff.patch')) ?? '';
    let packageDiffs: Record<string, string> = {};
    if (!gitDiff || selectedPackages.length > 1) {
      try {
        const runnerUrl = this.config.get<string>('HARBOR_RUNNER_URL', 'http://harbor:8020').replace(/\/+$/, '');
        const res = await undiciRequest(`${runnerUrl}/runs/${jobId}/diff`, {
          method: 'GET',
          signal: AbortSignal.timeout(4000),
        });
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const body = (await res.body.json()) as {
            git_diff?: string;
            package_diffs?: Record<string, string>;
          };
          if (!gitDiff && typeof body.git_diff === 'string') {
            gitDiff = body.git_diff;
          }
          if (body.package_diffs && typeof body.package_diffs === 'object') {
            packageDiffs = body.package_diffs;
          }
        }
      } catch {
        // Ignore if harbor container is offline or trial container was removed.
      }
    }

    const files: Array<{ path: string; size: number; content: string }> = [];
    const textExts = new Set(['.txt', '.md', '.log', '.json', '.jsonl', '.yaml', '.yml', '.err', '.patch']);
    const walk = async (dir: string) => {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const fullPath = path.join(dir, entry.name);
        const rel = path.relative(jobDir, fullPath).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (!textExts.has(ext) && entry.name !== 'Dockerfile') {
            continue;
          }
          const stat = await fs.promises.stat(fullPath);
          if (stat.size > 512_000) {
            files.push({
              path: rel,
              size: stat.size,
              content: (await fs.promises.readFile(fullPath, 'utf8')).slice(0, 200_000) + '\n... (truncated)',
            });
          } else {
            files.push({
              path: rel,
              size: stat.size,
              content: await fs.promises.readFile(fullPath, 'utf8'),
            });
          }
        }
      }
    };
    await walk(jobDir);

    const { changedFiles, fallbackDiff } = this.extractChangesFromLogs(gitDiff, files);
    if (!gitDiff && fallbackDiff) {
      gitDiff = fallbackDiff;
    }

    let containerName: string | null = null;
    let livePackageId: string | null = null;
    try {
      const runnerUrl = this.config.get<string>('HARBOR_RUNNER_URL', 'http://harbor:8020').replace(/\/+$/, '');
      const liveRes = await undiciRequest(`${runnerUrl}/runs/${jobId}/live-logs`, {
        method: 'GET',
        signal: AbortSignal.timeout(4000),
      });
      if (liveRes.statusCode >= 200 && liveRes.statusCode < 300) {
        const liveBody = (await liveRes.body.json()) as {
          container_name?: string | null;
          package_id?: string | null;
          files?: Array<{ path: string; size: number; content: string }>;
        };
        containerName = typeof liveBody.container_name === 'string' ? liveBody.container_name : null;
        livePackageId = typeof liveBody.package_id === 'string' ? liveBody.package_id : null;
        if (Array.isArray(liveBody.files)) {
          for (const liveFile of liveBody.files) {
            if (liveFile?.path && typeof liveFile.content === 'string') {
              files.unshift(liveFile);
            }
          }
        }
      }
    } catch {
      // Ignore if harbor container is offline.
    }

    const jobResultJson = this.findResultJson(path.join(jobDir, 'runs'));
    const isJobFinished = Boolean(jobResultJson?.finished_at) ||
      statusJson?.status === 'completed' ||
      statusJson?.status === 'failed';

    const packageSpaces = this.buildPackageSpaces({
      selectedPackages,
      files,
      packageDiffs,
      fallbackJobDiff: selectedPackages.length <= 1 ? gitDiff : '',
      containerName,
      livePackageId,
      isJobFinished,
      jobFailed: statusJson?.status === 'failed',
    });

    return { jobId, containerName, gitDiff, changedFiles, files, packages: packageSpaces };
  }

  private async resolveSelectedPackages(
    meta: Record<string, any> | null,
    jobYamlText: string,
  ): Promise<HarborPackageSummaryRef[]> {
    const allPackages = await this.harborPackages.listPackages().catch(() => []);
    const titleById = new Map<string, string>(
      allPackages.map((p): [string, string] => [p.packageId, p.title]),
    );
    const result: HarborPackageSummaryRef[] = [];
    const seen = new Set<string>();

    const add = (packageId: unknown, title?: unknown) => {
      if (typeof packageId !== 'string') return;
      const id = packageId.trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      const resolvedTitle =
        (typeof title === 'string' && title.trim()) ||
        titleById.get(id) ||
        id;
      result.push({ packageId: id, title: resolvedTitle });
    };

    if (Array.isArray(meta?.packages)) {
      for (const item of meta.packages) {
        if (item && typeof item === 'object') {
          add((item as Record<string, any>).packageId, (item as Record<string, any>).title);
        }
      }
    }

    if (typeof meta?.packageId === 'string') {
      add(meta.packageId, meta.taskTitle);
    }

    for (const match of jobYamlText.matchAll(/harbor-packages\/([^\s]+)/g)) {
      if (match[1]) {
        add(match[1]);
      }
    }

    return result;
  }

  private matchFilePackageId(
    filePath: string,
    selectedPackages: HarborPackageSummaryRef[],
    livePackageId: string | null,
  ): string | null {
    if (filePath.startsWith('live/')) {
      if (livePackageId) return livePackageId;
      return selectedPackages.length === 1 ? selectedPackages[0].packageId : null;
    }

    const trialMatch = /^runs\/[^/]+\/([^/]+)\//.exec(filePath);
    if (!trialMatch?.[1]) {
      return null;
    }
    const trialDir = trialMatch[1];
    for (const pkg of selectedPackages) {
      if (
        trialDir === pkg.packageId ||
        trialDir.startsWith(`${pkg.packageId}__`) ||
        trialDir.includes(pkg.packageId)
      ) {
        return pkg.packageId;
      }
    }
    return selectedPackages.length === 1 ? selectedPackages[0].packageId : null;
  }

  private buildPackageSpaces(input: {
    selectedPackages: HarborPackageSummaryRef[];
    files: Array<{ path: string; size: number; content: string }>;
    packageDiffs: Record<string, string>;
    fallbackJobDiff: string;
    containerName: string | null;
    livePackageId: string | null;
    isJobFinished: boolean;
    jobFailed: boolean;
  }): HarborPackageRunArtifacts[] {
    const {
      selectedPackages,
      files,
      packageDiffs,
      fallbackJobDiff,
      containerName,
      livePackageId,
      isJobFinished,
      jobFailed,
    } = input;

    const filesByPkg = new Map<string, Array<{ path: string; size: number; content: string }>>();
    for (const pkg of selectedPackages) {
      filesByPkg.set(pkg.packageId, []);
    }

    for (const file of files) {
      const matchedPkgId = this.matchFilePackageId(file.path, selectedPackages, livePackageId);
      if (matchedPkgId && filesByPkg.has(matchedPkgId)) {
        filesByPkg.get(matchedPkgId)!.push(file);
      }
    }

    return selectedPackages.map((pkg) => {
      const pkgFiles = filesByPkg.get(pkg.packageId) ?? [];
      const patchFile = pkgFiles.find((f) => f.path.endsWith('/agent_diff.patch'));
      let pkgDiff = patchFile?.content?.trim()
        ? patchFile.content
        : (packageDiffs[pkg.packageId] ?? fallbackJobDiff ?? '');

      const { changedFiles, fallbackDiff } = this.extractChangesFromLogs(pkgDiff, pkgFiles);
      if (!pkgDiff && fallbackDiff) {
        pkgDiff = fallbackDiff;
      }

      const trialResultFile = pkgFiles.find((f) => /^runs\/[^/]+\/[^/]+\/result\.json$/.test(f.path));
      const rewardFile = pkgFiles.find((f) => f.path.endsWith('/verifier/reward.txt'));
      const exceptionFile = pkgFiles.find((f) => f.path.endsWith('/exception.txt'));

      let status: HarborPackageRunArtifacts['status'] = isJobFinished ? (jobFailed ? 'failed' : 'queued') : 'queued';
      let score: number | null = null;
      let error: string | null = null;

      if (exceptionFile?.content?.trim()) {
        const lines = exceptionFile.content.trim().split(/\r?\n/).filter(Boolean);
        error = lines[lines.length - 1] ?? null;
      }

      if (trialResultFile) {
        try {
          const parsed = JSON.parse(trialResultFile.content) as Record<string, any>;
          const rewards = parsed?.verifier_result?.rewards as Record<string, any> | undefined;
          const rewardVal = typeof rewards?.reward === 'number'
            ? rewards.reward
            : typeof parsed?.reward === 'number'
              ? parsed.reward
              : null;
          if (rewardVal !== null) {
            score = Math.round(rewardVal * 100);
          }
          if (parsed?.exception_info) {
            status = 'failed';
            if (!error && typeof parsed.exception_info?.exception_message === 'string') {
              error = parsed.exception_info.exception_message;
            }
          } else if (parsed?.finished_at) {
            status = (score ?? 0) > 0 ? 'passed' : 'failed';
          } else {
            status = 'running';
          }
        } catch {
          // Ignore malformed partial result.json
        }
      } else if (rewardFile?.content?.trim()) {
        const numeric = Number.parseFloat(rewardFile.content.trim());
        if (Number.isFinite(numeric)) {
          score = Math.round(numeric * 100);
          status = score > 0 ? 'passed' : 'failed';
        }
      } else if (error) {
        status = 'failed';
      } else if (livePackageId === pkg.packageId || (pkgFiles.length > 0 && !isJobFinished)) {
        status = 'running';
      }

      const isActivePkg = livePackageId === pkg.packageId || (selectedPackages.length === 1 && Boolean(containerName));

      return {
        packageId: pkg.packageId,
        title: pkg.title,
        status,
        score,
        error,
        containerName: isActivePkg ? containerName : null,
        gitDiff: pkgDiff,
        changedFiles,
        files: pkgFiles,
      };
    });
  }

  private extractChangesFromLogs(
    gitDiff: string,
    files: Array<{ path: string; size: number; content: string }>,
  ): { changedFiles: string[]; fallbackDiff: string } {
    const found = new Set<string>();
    const diffChunks: string[] = [];

    if (gitDiff) {
      for (const line of gitDiff.split(/\r?\n/)) {
        const gitMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
        if (gitMatch?.[2]) {
          found.add(gitMatch[2]);
          continue;
        }
        const plusMatch = /^\+\+\+ (?:b\/)?([^\t\r\n]+)$/.exec(line);
        if (plusMatch?.[1] && plusMatch[1] !== '/dev/null') {
          found.add(plusMatch[1].replace(/^b\//, ''));
        }
      }
    }

    if (found.size === 0) {
      for (const file of files) {
        if (file.path.endsWith('/agent/aider.txt')) {
          for (const match of file.content.matchAll(/Applied edit to\s+([^\s\r\n]+)/g)) {
            if (match[1]) found.add(match[1]);
          }
        } else if (file.path.endsWith('/agent/trajectory.json')) {
          try {
            const parsed = JSON.parse(file.content) as {
              steps?: Array<{
                tool_calls?: Array<{
                  function_name?: string;
                  arguments?: Record<string, any>;
                }>;
              }>;
            };
            const editTools = new Set([
              'edit_file',
              'write_file',
              'replace_file_content',
              'multi_replace_file_content',
              'write_to_file',
              'create_file',
            ]);
            for (const step of parsed.steps ?? []) {
              for (const call of step.tool_calls ?? []) {
                const fn = (call.function_name ?? '').toLowerCase();
                if (!editTools.has(fn)) continue;
                const args = call.arguments ?? {};
                const rawPath = args.Path ?? args.path ?? args.file_path ?? args.TargetFile ?? args.file;
                if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.startsWith('/tmp/')) {
                  continue;
                }
                const relPath = rawPath.replace(/^\/workspace\//, '').replace(/^\.\//, '');
                found.add(relPath);

                const target = typeof args.Target === 'string' ? args.Target : typeof args.TargetContent === 'string' ? args.TargetContent : '';
                const replacement = typeof args.Replacement === 'string'
                  ? args.Replacement
                  : typeof args.ReplacementContent === 'string'
                    ? args.ReplacementContent
                    : typeof args.Content === 'string'
                      ? args.Content
                      : typeof args.CodeContent === 'string'
                        ? args.CodeContent
                        : '';
                if (target || replacement) {
                  diffChunks.push(
                    `--- a/${relPath}`,
                    `+++ b/${relPath}`,
                    '@@',
                    ...target.split(/\r?\n/).filter((l, i, arr) => i < arr.length - 1 || l !== '').map((l) => `-${l}`),
                    ...replacement.split(/\r?\n/).filter((l, i, arr) => i < arr.length - 1 || l !== '').map((l) => `+${l}`),
                  );
                }
              }
            }
          } catch {
            // Fall back to regex if trajectory.json is truncated or malformed.
            for (const match of file.content.matchAll(/(?:"Path"|"path"|"file_path"|"TargetFile"|"file"):\s*"(?:\/workspace\/)?([^"\r\n]+)"/g)) {
              if (match[1] && !match[1].startsWith('/tmp/')) {
                found.add(match[1].replace(/^\/workspace\//, ''));
              }
            }
          }
        }
      }
    }

    return { changedFiles: Array.from(found), fallbackDiff: diffChunks.join('\n') };
  }

  private collectRelativeFiles(rootDir: string, maxFiles = 200): string[] {
    if (!fs.existsSync(rootDir)) return [];
    const results: string[] = [];
    const walk = (dir: string) => {
      if (results.length >= maxFiles) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (results.length >= maxFiles) return;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
          walk(fullPath);
        } else if (entry.isFile()) {
          results.push(path.relative(rootDir, fullPath).replace(/\\/g, '/'));
        }
      }
    };
    walk(rootDir);
    return results;
  }

  async getRunTestCases(jobId: string, requestedPackageId?: string) {
    const artifacts = await this.getRunArtifacts(jobId);
    const packages = artifacts.packages ?? [];
    const pkg = requestedPackageId
      ? packages.find((item) => item.packageId === requestedPackageId)
      : packages[0];

    if (!pkg) {
      return {
        jobId,
        packageId: requestedPackageId ?? null,
        status: 'not_run',
        testCases: [],
        existingFeatures: [],
      };
    }

    const match = /^(.+)-v(\d+)$/.exec(pkg.packageId);
    const taskId = match ? match[1] : pkg.packageId;
    const task = taskId && this.tasks ? await this.tasks.findOneBy({ id: taskId }) : null;
    const manifest = Array.isArray(task?.baselineManifest) ? task.baselineManifest : [];
    const firstEntry = manifest[0] as { analysisId?: string; snapshotId?: string; repositoryId?: string } | undefined;
    const analysis = this.analyses
      ? (firstEntry?.analysisId
        ? await this.analyses.findOneBy({ id: firstEntry.analysisId })
        : firstEntry?.repositoryId
          ? await this.analyses.findOne({
            where: { repositoryId: firstEntry.repositoryId, status: 'completed' },
            order: { createdAt: 'DESC' },
          })
          : null)
      : null;

    const existingFeatures = extractExistingFeaturesFromAnalysis(analysis);
    const report = (analysis?.report ?? {}) as { tests?: { files?: unknown } };
    const reportTestFiles = Array.isArray(report.tests?.files)
      ? report.tests.files.filter((item): item is string => typeof item === 'string')
      : [];

    const packageTestsDir = path.join(this.storagePath, 'harbor-packages', pkg.packageId, 'tests', 'files');
    const packageTestFiles = this.collectRelativeFiles(packageTestsDir);

    const reviewRepoPath = path.join(this.storagePath, 'harbor-review-workspaces', jobId, pkg.packageId, 'repositories', pkg.packageId);
    const baselineRepoPath = path.join(this.storagePath, 'harbor-packages', pkg.packageId, 'environment', 'repo');
    const checkoutPath = fs.existsSync(reviewRepoPath)
      ? reviewRepoPath
      : fs.existsSync(baselineRepoPath)
        ? baselineRepoPath
        : '';

    const verifierFiles = (pkg.files ?? []).filter(
      (file) => file.path.includes('verifier/test-stdout.txt') || (file.path.includes('verifier/') && file.path.endsWith('.txt')),
    );
    const runnerCases = parseRunnerTestCases([
      {
        tests: verifierFiles.map((file) => ({ stdout: file.content, stderr: '' })),
      },
    ]);
    const overallStatus = pkg.status === 'passed'
      ? 'passed'
      : pkg.status === 'failed'
        ? 'failed'
        : 'not_run';

    const packageFileSet = new Set(packageTestFiles);
    const regressionFiles = reportTestFiles.filter((file) => !packageFileSet.has(file));

    const regressionTestCases = checkoutPath && regressionFiles.length > 0
      ? extractWorkspaceTestCases({
        checkoutPath,
        testFiles: regressionFiles,
        runnerCases,
        overallStatus,
      })
      : [];

    const newFeatureRepoCases = checkoutPath && packageTestFiles.length > 0
      ? extractWorkspaceTestCases({
        checkoutPath,
        testFiles: packageTestFiles,
        runnerCases,
        overallStatus,
      })
      : [];

    const missingPackageFiles = checkoutPath
      ? packageTestFiles.filter((relPath) => !fs.existsSync(path.join(checkoutPath, relPath)))
      : packageTestFiles;
    const packageOnlyCases = missingPackageFiles.length > 0 && fs.existsSync(packageTestsDir)
      ? extractWorkspaceTestCases({
        checkoutPath: packageTestsDir,
        testFiles: missingPackageFiles,
        runnerCases,
        overallStatus,
      })
      : [];

    const dedupeCases = (items: typeof regressionTestCases) => {
      const seenIds = new Set<string>();
      return items.filter((tc) => {
        if (seenIds.has(tc.id)) return false;
        seenIds.add(tc.id);
        return true;
      });
    };

    const newFeatureTestCases = dedupeCases([...newFeatureRepoCases, ...packageOnlyCases]);
    const testCases = dedupeCases([...newFeatureTestCases, ...regressionTestCases]);

    return {
      jobId,
      packageId: pkg.packageId,
      status: overallStatus,
      testCases,
      regressionTestCases,
      newFeatureTestCases,
      existingFeatures,
    };
  }

  async getRunWorkspaceTree(jobId: string, packageId?: string) {
    const { pkg, workspaceRoot, baselineRepoPath, patchText } = await this.ensureHarborReviewWorkspace(jobId, packageId);
    const entries: Array<{ path: string; type: 'file' | 'directory' }> = [];
    const maxEntries = 25_000;
    const walk = (dirPath: string, relativeBase: string) => {
      if (entries.length >= maxEntries) return;
      const dirEntries = fs.readdirSync(dirPath, { withFileTypes: true });
      for (const entry of dirEntries) {
        if (entries.length >= maxEntries) break;
        if (entry.isSymbolicLink()) continue;
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        const relPath = relativeBase ? `${relativeBase}/${entry.name}` : entry.name;
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          entries.push({ path: relPath, type: 'directory' });
          walk(fullPath, relPath);
        } else if (entry.isFile()) {
          entries.push({ path: relPath, type: 'file' });
        }
      }
    };
    walk(workspaceRoot, '');

    const repositories = [{
      repositoryId: pkg.packageId,
      repositoryName: pkg.title || pkg.packageId,
      directory: `repositories/${pkg.packageId}`,
    }];

    const changes: Array<{
      path: string;
      relativePath: string;
      repositoryId: string;
      repositoryName: string;
      status: 'added' | 'modified' | 'deleted';
    }> = [];
    const seen = new Set<string>();
    const candidatePaths = new Set<string>([
      ...(pkg.changedFiles ?? []),
      ...this.extractPathsFromPatchDiff(patchText),
    ]);
    const workspaceRepoPath = path.join(workspaceRoot, 'repositories', pkg.packageId);

    for (const rawRelPath of candidatePaths) {
      const relPath = rawRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!this.isSafeRelativePath(relPath)) continue;
      const fullRelPath = `repositories/${pkg.packageId}/${relPath}`;
      if (seen.has(fullRelPath)) continue;
      seen.add(fullRelPath);
      const baselineTarget = path.resolve(baselineRepoPath, relPath);
      const workspaceTarget = path.resolve(workspaceRepoPath, relPath);
      const hasBaseline = fs.existsSync(baselineTarget) && fs.statSync(baselineTarget).isFile();
      const hasWorkspace = fs.existsSync(workspaceTarget) && fs.statSync(workspaceTarget).isFile();
      if (!hasBaseline && !hasWorkspace) continue;
      changes.push({
        path: fullRelPath,
        relativePath: relPath,
        repositoryId: pkg.packageId,
        repositoryName: pkg.title || pkg.packageId,
        status: !hasBaseline ? 'added' : !hasWorkspace ? 'deleted' : 'modified',
      });
    }

    return {
      jobId,
      packageId: pkg.packageId,
      repositories,
      entries,
      changes,
    };
  }

  async getRunWorkspaceFileContent(jobId: string, filePath?: string, packageId?: string) {
    const { workspaceRoot } = await this.ensureHarborReviewWorkspace(jobId, packageId);
    const { targetPath, relativePath } = this.resolveWorkspaceFile(workspaceRoot, filePath);
    const preview = this.readWorkspaceFilePreview(targetPath);
    return {
      path: relativePath,
      ...preview,
    };
  }

  async getRunWorkspaceFileDiff(jobId: string, filePath?: string, packageId?: string) {
    const normalizedInput = typeof filePath === 'string'
      ? filePath.trim().replace(/\\/g, '/').replace(/^\/+/, '')
      : '';
    if (!normalizedInput) {
      throw new BadRequestException('A file path query parameter is required.');
    }
    const { pkg, workspaceRoot, baselineRepoPath } = await this.ensureHarborReviewWorkspace(jobId, packageId);
    const workspaceTargetPath = path.resolve(workspaceRoot, normalizedInput);
    const relativeToWorkspace = path.relative(workspaceRoot, workspaceTargetPath).replace(/\\/g, '/');
    if (!relativeToWorkspace || relativeToWorkspace.startsWith('..') || path.isAbsolute(relativeToWorkspace)) {
      throw new BadRequestException('File path must stay within the Harbor workspace directory.');
    }

    const prefix = `repositories/${pkg.packageId}/`;
    const repoRelativePath = relativeToWorkspace.startsWith(prefix)
      ? relativeToWorkspace.slice(prefix.length)
      : relativeToWorkspace.replace(/^repositories\/[^/]+\//, '');
    if (!this.isSafeRelativePath(repoRelativePath)) {
      throw new BadRequestException('File path must stay within the repository directory.');
    }

    const baselineTargetPath = path.resolve(baselineRepoPath, repoRelativePath);
    const relBaseline = path.relative(path.resolve(baselineRepoPath), baselineTargetPath);
    if (!relBaseline || relBaseline.startsWith('..') || path.isAbsolute(relBaseline)) {
      throw new BadRequestException('File path must stay within the baseline repository directory.');
    }

    const hasBaselineFile = fs.existsSync(baselineTargetPath) && fs.statSync(baselineTargetPath).isFile();
    const hasWorkspaceFile = fs.existsSync(workspaceTargetPath) && fs.statSync(workspaceTargetPath).isFile();
    if (!hasBaselineFile && !hasWorkspaceFile) {
      throw new NotFoundException('File was not found in the baseline package or Harbor workspace.');
    }

    const baselinePreview = hasBaselineFile ? this.readWorkspaceFilePreview(baselineTargetPath) : null;
    const workspacePreview = hasWorkspaceFile ? this.readWorkspaceFilePreview(workspaceTargetPath) : null;
    const status: 'added' | 'modified' | 'deleted' = !hasBaselineFile
      ? 'added'
      : !hasWorkspaceFile
        ? 'deleted'
        : 'modified';
    const binary = Boolean(baselinePreview?.binary || workspacePreview?.binary);
    const truncated = Boolean(baselinePreview?.truncated || workspacePreview?.truncated);

    return {
      path: relativeToWorkspace,
      status,
      binary,
      truncated,
      size: workspacePreview?.size ?? baselinePreview?.size ?? 0,
      originalContent: binary ? null : (baselinePreview?.content ?? ''),
      modifiedContent: binary ? null : (workspacePreview?.content ?? ''),
    };
  }

  async getRunWorkspaceRawFileStream(jobId: string, filePath?: string, packageId?: string) {
    const { workspaceRoot } = await this.ensureHarborReviewWorkspace(jobId, packageId);
    const { targetPath, relativePath } = this.resolveWorkspaceFile(workspaceRoot, filePath);
    const ext = path.extname(targetPath).toLowerCase();
    const mimeByExt: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.pdf': 'application/pdf',
    };
    return {
      stream: fs.createReadStream(targetPath),
      mimeType: mimeByExt[ext] ?? 'application/octet-stream',
      fileName: path.basename(relativePath),
    };
  }

  private async ensureHarborReviewWorkspace(jobId: string, requestedPackageId?: string) {
    const artifacts = await this.getRunArtifacts(jobId);
    const pkg = (requestedPackageId
      ? artifacts.packages.find((item) => item.packageId === requestedPackageId)
      : artifacts.packages[0]) ?? artifacts.packages[0];
    if (!pkg) {
      throw new NotFoundException('No Harbor package was found for this run.');
    }

    const baselineRepoPath = path.join(this.storagePath, 'harbor-packages', pkg.packageId, 'environment', 'repo');
    if (!fs.existsSync(baselineRepoPath)) {
      throw new NotFoundException(`Baseline repository for Harbor package "${pkg.packageId}" was not found.`);
    }

    const workspaceRoot = path.join(this.storagePath, 'harbor-review-workspaces', jobId, pkg.packageId);
    const patchText = (pkg.gitDiff || artifacts.gitDiff || '').trim();
    const markerPath = path.join(workspaceRoot, '.forgebench-harbor-marker.json');
    const markerSignature = JSON.stringify({
      jobId,
      packageId: pkg.packageId,
      status: pkg.status,
      patchLen: patchText.length,
    });

    let alreadyMaterialized = false;
    if (fs.existsSync(markerPath)) {
      try {
        if (fs.readFileSync(markerPath, 'utf8') === markerSignature) {
          alreadyMaterialized = true;
        }
      } catch {
        alreadyMaterialized = false;
      }
    }

    if (!alreadyMaterialized) {
      await fs.promises.rm(workspaceRoot, { recursive: true, force: true });
      await fs.promises.mkdir(workspaceRoot, { recursive: true });
      const repoDest = path.join(workspaceRoot, 'repositories', pkg.packageId);
      await fs.promises.mkdir(path.dirname(repoDest), { recursive: true });
      await fs.promises.cp(baselineRepoPath, repoDest, {
        recursive: true,
        filter: (src) => path.basename(src) !== '.git' && path.basename(src) !== 'node_modules',
      });
      if (patchText) {
        const patchPath = path.join(workspaceRoot, '.harbor-agent.patch');
        await fs.promises.writeFile(patchPath, `${patchText}\n`, 'utf8');
        await this.tryApplyPatch(repoDest, patchPath);
      }
      await fs.promises.writeFile(markerPath, markerSignature, 'utf8');
    }

    return {
      pkg,
      workspaceRoot,
      baselineRepoPath,
      patchText,
    };
  }

  private async tryApplyPatch(repositoryPath: string, patchPath: string) {
    const attemptModes: string[][] = [
      ['apply', '--recount', '--allow-binary-replacement', '--whitespace=nowarn'],
      ['apply', '--recount', '--allow-binary-replacement', '--ignore-space-change', '--whitespace=nowarn'],
      ['apply', '--recount', '--allow-binary-replacement', '--3way', '--whitespace=nowarn'],
    ];
    for (const mode of attemptModes) {
      try {
        await execFileAsync('git', [...mode, '--check', '--', patchPath], {
          cwd: repositoryPath,
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        });
        await execFileAsync('git', [...mode, '--', patchPath], {
          cwd: repositoryPath,
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        });
        return;
      } catch {
        // Try next git apply mode
      }
    }
  }

  private resolveWorkspaceFile(workspaceRoot: string, filePath?: string) {
    const normalized = typeof filePath === 'string'
      ? filePath.trim().replace(/\\/g, '/').replace(/^\/+/, '')
      : '';
    if (!normalized) {
      throw new BadRequestException('A file path query parameter is required.');
    }
    const targetPath = path.resolve(workspaceRoot, normalized);
    const rel = path.relative(workspaceRoot, targetPath).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new BadRequestException('File path must stay within the Harbor workspace directory.');
    }
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      throw new NotFoundException('File was not found in the Harbor workspace.');
    }
    return { targetPath, relativePath: rel };
  }

  private readWorkspaceFilePreview(targetPath: string) {
    const stat = fs.statSync(targetPath);
    const maxBytes = 512 * 1024;
    const bytesToRead = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(bytesToRead);
    const fd = fs.openSync(targetPath, 'r');
    try {
      fs.readSync(fd, buffer, 0, bytesToRead, 0);
    } finally {
      fs.closeSync(fd);
    }
    const binary = buffer.includes(0);
    return {
      size: stat.size,
      truncated: stat.size > maxBytes,
      binary,
      content: binary ? null : buffer.toString('utf8'),
    };
  }

  private isSafeRelativePath(filePath: string): boolean {
    if (!filePath || path.isAbsolute(filePath)) return false;
    const parts = filePath.replace(/\\/g, '/').split('/');
    return parts.every((part) => part !== '' && part !== '.' && part !== '..');
  }

  private extractPathsFromPatchDiff(patchDiff: string): string[] {
    const paths = new Set<string>();
    for (const line of patchDiff.split(/\r?\n/)) {
      if (line.startsWith('diff --git ')) {
        const rest = line.slice('diff --git '.length).trim();
        const quoted = rest.match(/^"a\/(.+?)"\s+"b\/(.+?)"$/);
        if (quoted) {
          if (this.isSafeRelativePath(quoted[1])) paths.add(quoted[1]);
          if (this.isSafeRelativePath(quoted[2])) paths.add(quoted[2]);
          continue;
        }
        const unquoted = rest.match(/^a\/(\S+)\s+b\/(\S+)$/);
        if (unquoted) {
          if (this.isSafeRelativePath(unquoted[1])) paths.add(unquoted[1]);
          if (this.isSafeRelativePath(unquoted[2])) paths.add(unquoted[2]);
        }
      } else if (line.startsWith('+++ b/') || line.startsWith('--- a/')) {
        const p = line.slice(6).trim();
        if (p !== '/dev/null' && this.isSafeRelativePath(p)) {
          paths.add(p);
        }
      }
    }
    return Array.from(paths);
  }
}
