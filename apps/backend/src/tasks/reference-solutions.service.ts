import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { request as undiciRequest } from 'undici';
import { promisify } from 'util';
import { Repository } from 'typeorm';
import { dedupeCommandArgs, findProjectManifests, suggestBuildAndTestCommands } from '../common/build-test-commands';
import {
  extractExistingFeaturesFromAnalysis,
  extractWorkspaceTestCases,
  parseRunnerTestCases,
} from '../common/test-case-parser';
import { RepositoryAnalysisEntity } from '../analysis/entities/repository-analysis.entity';
import { RepositoryEntity } from '../repositories/entities/repository.entity';
import { RepositorySnapshotEntity } from '../repositories/entities/repository-snapshot.entity';
import { ReferenceSolutionEntity } from './entities/reference-solution.entity';
import { TaskEntity } from './entities/task.entity';
import { TaskGenerationEntity } from './entities/task-generation.entity';
import { TaskVersionEntity } from './entities/task-version.entity';

type Provider = 'openrouter' | 'ollama' | 'antigravity' | 'anthropic';
type BuildOrTestStatus = 'not_run' | 'passed' | 'failed' | 'blocked' | 'not_configured';
const execFileAsync = promisify(execFile);
const MAX_PATCH_REPAIR_CHARS = 30_000;
const MAX_PATCH_REPAIR_ERROR_CHARS = 2_000;
const MAX_VALIDATION_RUNS = 5;

interface GenerateReferenceInput {
  reviewerFeedback?: unknown;
}

interface ReferenceGenerationResponse {
  operation_id: string;
  status: string;
  provider: string;
  model: string;
  prompt_version: string;
  target_files?: string[];
  implementation_plan?: Record<string, unknown>[];
  modifications?: Record<string, unknown>[];
  file_changes?: Array<{
    repository_id: string;
    file_path: string;
    operation: string;
    original_content: string;
    modified_content: string;
  }>;
  patches?: GeneratedRepositoryPatch[];
  solve_script?: string;
  tests?: Record<string, unknown>[];
  context_manifest?: Record<string, unknown>;
  validation?: Record<string, unknown>;
  error_message?: string;
}

interface GeneratedRepositoryPatch {
  repository_id: string;
  patch_diff: string;
}

interface PatchRepairRequest {
  repositoryId: string;
  patchDiff: string;
  error: string;
}

class GeneratedPatchPreflightError extends Error {
  constructor(
    readonly repositoryId: string,
    readonly patchDiff: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : 'The generated patch failed pinned-snapshot preflight.');
    this.name = GeneratedPatchPreflightError.name;
  }
}

interface ReviewInput {
  action?: unknown;
  note?: unknown;
}

@Injectable()
export class ReferenceSolutionsService {
  private readonly logger = new Logger(ReferenceSolutionsService.name);
  private readonly storagePath = process.env.ARTIFACT_STORAGE_PATH
    ? path.resolve(__dirname, '../../../../', process.env.ARTIFACT_STORAGE_PATH)
    : path.resolve(__dirname, '../../../../storage');

  constructor(
    @InjectQueue('reference-generation')
    private readonly referenceQueue: Queue,
    private readonly config: ConfigService,
    @InjectRepository(TaskEntity)
    private readonly tasks: Repository<TaskEntity>,
    @InjectRepository(TaskGenerationEntity)
    private readonly generations: Repository<TaskGenerationEntity>,
    @InjectRepository(TaskVersionEntity)
    private readonly taskVersions: Repository<TaskVersionEntity>,
    @InjectRepository(ReferenceSolutionEntity)
    private readonly references: Repository<ReferenceSolutionEntity>,
    @InjectRepository(RepositoryAnalysisEntity)
    private readonly analyses: Repository<RepositoryAnalysisEntity>,
    @InjectRepository(RepositorySnapshotEntity)
    private readonly snapshots: Repository<RepositorySnapshotEntity>,
    @InjectRepository(RepositoryEntity)
    private readonly repositories: Repository<RepositoryEntity>,
  ) {}

  async generate(taskId: string, input: GenerateReferenceInput = {}) {
    const task = await this.findTask(taskId);
    if (!task.generationId) {
      throw new BadRequestException('This task has no task-generation record to select its AI provider.');
    }
    const generation = await this.generations.findOneBy({ id: task.generationId });
    if (
      !generation
      || (
        generation.provider !== 'openrouter'
        && generation.provider !== 'ollama'
        && generation.provider !== 'antigravity'
        && generation.provider !== 'anthropic'
      )
    ) {
      throw new BadRequestException('The task generation has no supported OpenRouter, Antigravity, Anthropic, or Ollama provider.');
    }
    const reviewerFeedback = input.reviewerFeedback;
    if (reviewerFeedback !== undefined &&
      (typeof reviewerFeedback !== 'string' || reviewerFeedback.length > 2000)) {
      throw new BadRequestException('Reviewer feedback must be a string of at most 2,000 characters.');
    }
    const taskVersion = await this.taskVersions.findOneBy({
      taskId,
      version: task.currentVersion,
    });
    if (!taskVersion) {
      throw new BadRequestException('The current task version is unavailable.');
    }
    const previous = await this.references.findOne({
      where: { taskId },
      order: { version: 'DESC' },
    });
    const feedback = typeof reviewerFeedback === 'string' && reviewerFeedback.trim()
      ? reviewerFeedback.trim()
      : previous?.status === 'changes_requested'
        ? previous.reviewNote ?? ''
        : '';
    const reference = await this.references.save(this.references.create({
      taskId,
      taskVersion: task.currentVersion,
      version: (previous?.version ?? 0) + 1,
      status: 'queued',
      provider: generation.provider,
      input: {
        taskId,
        projectId: task.projectId,
        taskVersion: task.currentVersion,
        provider: generation.provider,
        task: taskVersion.content,
        baselineManifest: task.baselineManifest,
        reviewerFeedback: feedback,
      },
      validation: {
        patch_format: 'not_run',
        patch_preflight: 'not_run',
        test_files_present: 'not_run',
        apply_status: 'not_applied',
        build: 'not_run',
        tests: 'not_run',
        execution_mode: 'not_run',
      },
    }));
    try {
      await this.referenceQueue.add(
        'generate',
        { referenceId: reference.id },
        { jobId: reference.id, attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
      );
    } catch (error) {
      reference.status = 'failed';
      reference.errorMessage = 'Reference generation could not be queued. Check the Redis connection and try again.';
      await this.references.save(reference);
      this.logger.error(
        `Could not enqueue reference generation ${reference.id}.`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new ServiceUnavailableException(reference.errorMessage);
    }
    return reference;
  }

  async listForTask(taskId: string) {
    await this.findTask(taskId);
    const items = await this.references.find({
      where: { taskId },
      order: { version: 'DESC' },
      take: 50,
    });
    return items.map((item) => ({ ...item, fileChanges: null }));
  }

  async get(referenceId: string) {
    return this.findReference(referenceId);
  }

  async getArtifacts(referenceId: string) {
    const reference = await this.findReference(referenceId);
    return {
      id: reference.id,
      taskId: reference.taskId,
      taskVersion: reference.taskVersion,
      version: reference.version,
      status: reference.status,
      errorMessage: reference.errorMessage,
      targetFiles: reference.targetFiles ?? [],
      modifications: reference.modifications ?? [],
      fileChanges: reference.fileChanges ?? [],
      patches: reference.patches ?? [],
      solveScript: reference.solveScript ?? null,
      validation: reference.validation ?? {},
    };
  }

  async applyPatches(referenceId: string) {
    const reference = await this.findReference(referenceId);
    if (reference.status !== 'pending_review') {
      throw new BadRequestException('Only a generated reference awaiting review can be applied.');
    }
    if (!reference.patches?.length) {
      throw new BadRequestException('This reference has no code patches to apply.');
    }
    if (reference.validation.apply_status === 'applying') {
      throw new BadRequestException('Patch application is already in progress.');
    }
    const existingWorkspace = reference.validation.workspace as { status?: string } | undefined;
    const workspaceRoot = this.workspacePath(reference.id);
    if (existingWorkspace?.status === 'applied' && fs.existsSync(workspaceRoot)) {
      const baselines = await this.resolveBaseline(reference.input.baselineManifest);
      const baselineById = new Map(
        baselines.map((baseline) => [baseline.repository_id as string, baseline]),
      );
      const workspaceData = reference.validation.workspace as {
        status?: string;
        applied_at?: string;
        repositories?: Array<Record<string, unknown>>;
      };
      const refreshedRepositories = (workspaceData.repositories ?? []).map((repository) => {
        const repositoryId = repository.repository_id as string;
        const repositoryPath = path.join(workspaceRoot, 'repositories', repositoryId);
        if (!baselineById.has(repositoryId) || !fs.existsSync(repositoryPath)) {
          return repository;
        }
        const commands = this.suggestBuildAndTestCommands(repositoryPath);
        const baseline = baselineById.get(repositoryId);
        return {
          repository_id: repositoryId,
          repository_name: repository.repository_name ?? baseline?.repository_name,
          directory: path.posix.join('repositories', repositoryId),
          build_commands: commands.build,
          test_commands: commands.tests,
          setup_commands: commands.setup,
          build_command_args: commands.buildArgs,
          test_command_args: commands.testArgs,
        };
      });
      reference.validation = {
        ...reference.validation,
        patch_preflight: 'passed',
        build: 'not_run',
        tests: 'not_run',
        execution_mode: 'not_run',
        workspace: {
          ...workspaceData,
          status: 'applied',
          repositories: refreshedRepositories,
        },
      };
      return this.references.save(reference);
    }
    if (fs.existsSync(workspaceRoot)) {
      throw new BadRequestException(
        'A partial review workspace already exists. Remove it before applying this reference again.',
      );
    }

    const baselines = await this.resolveBaseline(reference.input.baselineManifest);
    const baselineById = new Map(
      baselines.map((baseline) => [baseline.repository_id as string, baseline]),
    );
    const patchByRepository = new Map<string, string>();
    for (const patch of reference.patches) {
      if (patchByRepository.has(patch.repository_id)) {
        throw new BadRequestException('A reference may contain only one patch bundle per repository.');
      }
      patchByRepository.set(patch.repository_id, patch.patch_diff);
    }
    const testsByRepository = new Map<string, Array<Record<string, unknown>>>();
    for (const test of reference.tests ?? []) {
      if (typeof test.repository_id !== 'string' || typeof test.file_path !== 'string'
        || typeof test.content !== 'string' || !this.isSafeRelativePath(test.file_path)) {
        throw new BadRequestException('A generated test file contains invalid repository or path data.');
      }
      const current = testsByRepository.get(test.repository_id) ?? [];
      current.push(test);
      testsByRepository.set(test.repository_id, current);
    }

    const repositoryIds = new Set([...patchByRepository.keys(), ...testsByRepository.keys()]);
    for (const repositoryId of repositoryIds) {
      if (!baselineById.has(repositoryId) || !/^[a-zA-Z0-9_-]{1,128}$/.test(repositoryId)) {
        throw new BadRequestException('A patch or test refers to a repository outside the pinned baseline.');
      }
    }

    const workspaceParent = path.dirname(workspaceRoot);
    this.assertStoragePath(workspaceRoot);
    await fs.promises.mkdir(workspaceParent, { recursive: true });
    const stagingRoot = path.join(workspaceParent, `${reference.id}.tmp-${randomUUID()}`);
    reference.validation = {
      ...reference.validation,
      apply_status: 'applying',
      apply_error: null,
      workspace: null,
    };
    await this.references.save(reference);

    let workspaceCreated = false;
    try {
      const workspaceRepositories: Array<Record<string, unknown>> = [];
      for (const repositoryId of repositoryIds) {
        const baseline = baselineById.get(repositoryId)!;
        const sourcePath = baseline.repository_path;
        if (typeof sourcePath !== 'string') {
          throw new BadRequestException('A pinned repository checkout path is invalid.');
        }
        const repositoryPath = path.join(stagingRoot, 'repositories', repositoryId);
        await fs.promises.mkdir(path.dirname(repositoryPath), { recursive: true });
        await fs.promises.cp(sourcePath, repositoryPath, {
          recursive: true,
          filter: (source) => this.shouldCopySnapshotEntry(source),
        });

        const patch = patchByRepository.get(repositoryId);
        if (patch) {
          const patchesPath = path.join(stagingRoot, '.patches');
          await fs.promises.mkdir(patchesPath, { recursive: true });
          const patchPath = path.join(patchesPath, `${repositoryId}.patch`);
          await fs.promises.writeFile(patchPath, patch, { flag: 'wx' });
          await this.applyGitPatch(repositoryPath, patchPath, true);
          await this.applyGitPatch(repositoryPath, patchPath, false);
        }

        for (const test of testsByRepository.get(repositoryId) ?? []) {
          const relativePath = test.file_path as string;
          const destination = path.resolve(repositoryPath, relativePath);
          const relativeDestination = path.relative(repositoryPath, destination);
          if (!relativeDestination || relativeDestination.startsWith('..')
            || path.isAbsolute(relativeDestination)) {
            throw new BadRequestException('A generated test file is outside its review workspace.');
          }
          const content = test.content as string;
          const patchedInRepo = Boolean(
            patch && (patch.includes(`+++ b/${relativePath}\n`) || patch.includes(`--- a/${relativePath}\n`)),
          );
          if (fs.existsSync(destination)) {
            const existing = await fs.promises.readFile(destination, 'utf8');
            if (existing !== content) {
              if (patchedInRepo) {
                this.logger.log(
                  `Skipping generated test write for ${relativePath}; already updated by applied patch.`,
                );
                continue;
              }
              throw new BadRequestException(
                `Generated test ${relativePath} would overwrite an existing file in the review workspace.`,
              );
            }
          } else {
            await fs.promises.mkdir(path.dirname(destination), { recursive: true });
            await fs.promises.writeFile(destination, content, { flag: 'wx' });
          }
        }

        const commands = this.suggestBuildAndTestCommands(repositoryPath);
        workspaceRepositories.push({
          repository_id: repositoryId,
          repository_name: baseline.repository_name,
          directory: path.posix.join('repositories', repositoryId),
          build_commands: commands.build,
          test_commands: commands.tests,
          setup_commands: commands.setup,
          build_command_args: commands.buildArgs,
          test_command_args: commands.testArgs,
        });
      }

      await fs.promises.rm(path.join(stagingRoot, '.patches'), { recursive: true, force: true });
      await fs.promises.rename(stagingRoot, workspaceRoot);
      workspaceCreated = true;
      reference.validation = {
        ...reference.validation,
        apply_status: 'applied',
        apply_error: null,
        workspace: {
          status: 'applied',
          applied_at: new Date().toISOString(),
          repositories: workspaceRepositories,
        },
        build: 'not_run',
        tests: 'not_run',
        execution_mode: 'not_run',
      };
      return this.references.save(reference);
    } catch (error) {
      await fs.promises.rm(stagingRoot, { recursive: true, force: true });
      if (workspaceCreated) {
        await fs.promises.rm(workspaceRoot, { recursive: true, force: true });
      }
      reference.validation = {
        ...reference.validation,
        apply_status: 'failed',
        apply_error: error instanceof Error ? error.message : 'Patch application failed.',
        workspace: null,
      };
      await this.references.save(reference);
      if (error instanceof BadRequestException) {
        throw error;
      }
      this.logger.error(
        `Could not apply reference ${reference.id} to its review workspace.`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new BadRequestException('The generated patch could not be applied to the pinned snapshot.');
    }
  }

  async createWorkspaceArchive(referenceId: string) {
    const { reference, workspaceRoot } = await this.requireAppliedWorkspace(referenceId);
    const archivePath = `${workspaceRoot}-${randomUUID()}.tar.gz`;
    this.assertStoragePath(archivePath);
    await execFileAsync('tar', [
      '-czf',
      archivePath,
      '-C',
      workspaceRoot,
      '.',
    ], { timeout: 120_000, maxBuffer: 1024 * 1024 });
    return {
      path: archivePath,
      filename: `reference-${reference.id}-workspace.tar.gz`,
    };
  }

  async getWorkspaceTree(referenceId: string) {
    const { reference, workspaceRoot } = await this.requireAppliedWorkspace(referenceId);
    const workspace = reference.validation.workspace as {
      applied_at?: string;
      repositories?: Array<{
        repository_id?: string;
        repository_name?: string;
        directory?: string;
      }>;
    } | undefined;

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

    const repositories = (workspace?.repositories ?? []).map((repo) => ({
      repositoryId: repo.repository_id ?? '',
      repositoryName: repo.repository_name ?? repo.repository_id ?? '',
      directory: repo.directory ?? '',
    }));
    const changes = await this.computeWorkspaceChanges(reference, workspaceRoot, repositories);

    return {
      referenceId: reference.id,
      taskId: reference.taskId,
      appliedAt: workspace?.applied_at ?? null,
      repositories,
      entries,
      changes,
    };
  }

  async getWorkspaceFileContent(referenceId: string, filePath?: string) {
    const { targetPath, relativePath } = await this.resolveWorkspaceFile(referenceId, filePath);
    const preview = this.readWorkspaceFilePreview(targetPath);
    return {
      path: relativePath,
      ...preview,
    };
  }

  async getWorkspaceFileDiff(referenceId: string, filePath?: string) {
    const normalizedInput = typeof filePath === 'string'
      ? filePath.trim().replace(/\\/g, '/').replace(/^\/+/, '')
      : '';
    if (!normalizedInput) {
      throw new BadRequestException('A file path query parameter is required.');
    }

    const { reference, workspaceRoot } = await this.requireAppliedWorkspace(referenceId);
    const workspaceTargetPath = path.resolve(workspaceRoot, normalizedInput);
    const relativeToWorkspace = path.relative(workspaceRoot, workspaceTargetPath).replace(/\\/g, '/');
    if (!relativeToWorkspace || relativeToWorkspace.startsWith('..') || path.isAbsolute(relativeToWorkspace)) {
      throw new BadRequestException('File path must stay within the review workspace directory.');
    }

    const match = relativeToWorkspace.match(/^repositories\/([^/]+)\/(.+)$/);
    if (!match) {
      throw new BadRequestException('Diff path must point to a file inside a repository folder.');
    }
    const [, repositoryId, repoRelativePath] = match;
    if (!this.isSafeRelativePath(repoRelativePath)) {
      throw new BadRequestException('File path must stay within the repository directory.');
    }

    const baselineById = await this.tryResolveBaselineMap(reference.input.baselineManifest);
    const baselineRepoPath = baselineById.get(repositoryId)?.repository_path;
    const baselineTargetPath = typeof baselineRepoPath === 'string'
      ? path.resolve(baselineRepoPath, repoRelativePath)
      : null;
    if (baselineTargetPath && typeof baselineRepoPath === 'string') {
      const relBaseline = path.relative(path.resolve(baselineRepoPath), baselineTargetPath);
      if (!relBaseline || relBaseline.startsWith('..') || path.isAbsolute(relBaseline)) {
        throw new BadRequestException('File path must stay within the baseline repository directory.');
      }
    }

    const hasBaselineFile = Boolean(
      baselineTargetPath && fs.existsSync(baselineTargetPath) && fs.statSync(baselineTargetPath).isFile(),
    );
    const hasWorkspaceFile = fs.existsSync(workspaceTargetPath) && fs.statSync(workspaceTargetPath).isFile();
    if (!hasBaselineFile && !hasWorkspaceFile) {
      throw new NotFoundException('File was not found in the baseline snapshot or review workspace.');
    }

    const baselinePreview = hasBaselineFile && baselineTargetPath
      ? this.readWorkspaceFilePreview(baselineTargetPath)
      : null;
    const workspacePreview = hasWorkspaceFile
      ? this.readWorkspaceFilePreview(workspaceTargetPath)
      : null;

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

  private async tryResolveBaselineMap(baselineManifest: unknown) {
    try {
      const baselines = await this.resolveBaseline(baselineManifest);
      return new Map(
        baselines.map((baseline) => [baseline.repository_id as string, baseline]),
      );
    } catch {
      return new Map<string, Record<string, unknown>>();
    }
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
      } else if (line.startsWith('--- a/') || line.startsWith('+++ b/')) {
        const candidate = line.slice(6).trim().replace(/^"(.*)"$/, '$1');
        if (candidate !== '/dev/null' && this.isSafeRelativePath(candidate)) {
          paths.add(candidate);
        }
      }
    }
    return [...paths];
  }

  private async computeWorkspaceChanges(
    reference: ReferenceSolutionEntity,
    workspaceRoot: string,
    repositories: Array<{ repositoryId: string; repositoryName: string; directory: string }>,
  ) {
    const baselineById = await this.tryResolveBaselineMap(reference.input.baselineManifest);
    const repoNameById = new Map(repositories.map((repo) => [repo.repositoryId, repo.repositoryName]));
    const pathsByRepo = new Map<string, Set<string>>();
    const addPath = (repositoryId: string, filePath: string) => {
      const normalized = filePath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
      if (!this.isSafeRelativePath(normalized)) return;
      const set = pathsByRepo.get(repositoryId) ?? new Set<string>();
      set.add(normalized);
      pathsByRepo.set(repositoryId, set);
    };

    for (const patch of reference.patches ?? []) {
      if (typeof patch.repository_id !== 'string' || typeof patch.patch_diff !== 'string') continue;
      for (const relPath of this.extractPathsFromPatchDiff(patch.patch_diff)) {
        addPath(patch.repository_id, relPath);
      }
    }
    for (const test of reference.tests ?? []) {
      if (typeof test.repository_id !== 'string' || typeof test.file_path !== 'string') continue;
      addPath(test.repository_id, test.file_path);
    }

    const changes: Array<{
      path: string;
      relativePath: string;
      repositoryId: string;
      repositoryName: string;
      status: 'added' | 'modified' | 'deleted';
    }> = [];

    for (const [repositoryId, relPaths] of pathsByRepo.entries()) {
      const baselineRepoPath = baselineById.get(repositoryId)?.repository_path;
      const workspaceRepoPath = path.join(workspaceRoot, 'repositories', repositoryId);
      const repositoryName = repoNameById.get(repositoryId) ?? repositoryId;

      for (const relPath of relPaths) {
        const baselineFile = typeof baselineRepoPath === 'string'
          ? path.join(baselineRepoPath, relPath)
          : null;
        const workspaceFile = path.join(workspaceRepoPath, relPath);
        const inBaseline = Boolean(baselineFile && fs.existsSync(baselineFile) && fs.statSync(baselineFile).isFile());
        const inWorkspace = fs.existsSync(workspaceFile) && fs.statSync(workspaceFile).isFile();

        let status: 'added' | 'modified' | 'deleted' | null = null;
        if (!inBaseline && inWorkspace) {
          status = 'added';
        } else if (inBaseline && !inWorkspace) {
          status = 'deleted';
        } else if (inBaseline && inWorkspace && baselineFile) {
          const left = fs.readFileSync(baselineFile);
          const right = fs.readFileSync(workspaceFile);
          if (Buffer.compare(left, right) !== 0) {
            status = 'modified';
          }
        } else if (!baselineRepoPath && inWorkspace) {
          status = 'modified';
        }

        if (status) {
          changes.push({
            path: path.posix.join('repositories', repositoryId, relPath),
            relativePath: relPath,
            repositoryId,
            repositoryName,
            status,
          });
        }
      }
    }

    changes.sort((a, b) => a.path.localeCompare(b.path));
    return changes;
  }

  async getWorkspaceRawFileStream(referenceId: string, filePath?: string) {
    const { targetPath } = await this.resolveWorkspaceFile(referenceId, filePath);
    const ext = path.extname(targetPath).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.bmp': 'image/bmp',
      '.avif': 'image/avif',
      '.pdf': 'application/pdf',
    };
    return {
      stream: fs.createReadStream(targetPath),
      mimeType: mimeMap[ext] ?? 'application/octet-stream',
      fileName: path.basename(targetPath),
    };
  }

  private async requireAppliedWorkspace(referenceId: string) {
    const reference = await this.findReference(referenceId);
    if (reference.validation.apply_status !== 'applied') {
      throw new BadRequestException('Apply the patches to a review workspace before opening it.');
    }
    const workspaceRoot = this.workspacePath(reference.id);
    this.assertStoragePath(workspaceRoot);
    if (!fs.existsSync(workspaceRoot)) {
      throw new NotFoundException('The applied review workspace is no longer available.');
    }
    return { reference, workspaceRoot: path.resolve(workspaceRoot) };
  }

  private async resolveWorkspaceFile(referenceId: string, filePath?: string) {
    const normalizedInput = typeof filePath === 'string'
      ? filePath.trim().replace(/\\/g, '/').replace(/^\/+/, '')
      : '';
    if (!normalizedInput) {
      throw new BadRequestException('A file path query parameter is required.');
    }

    const { workspaceRoot } = await this.requireAppliedWorkspace(referenceId);
    const targetPath = path.resolve(workspaceRoot, normalizedInput);
    const relative = path.relative(workspaceRoot, targetPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new BadRequestException('File path must stay within the review workspace directory.');
    }
    if (!fs.existsSync(targetPath)) {
      throw new NotFoundException('File was not found in this review workspace.');
    }
    const stat = fs.statSync(targetPath);
    if (!stat.isFile()) {
      throw new BadRequestException('Selected path is not a file.');
    }
    return {
      targetPath,
      relativePath: relative.replace(/\\/g, '/'),
      stat,
    };
  }

  async executeValidation(referenceId: string) {
    const reference = await this.findReference(referenceId);
    if (reference.status !== 'pending_review') {
      throw new BadRequestException('Only a generated reference awaiting review can be executed.');
    }
    if (reference.validation.apply_status !== 'applied') {
      throw new BadRequestException('Apply the patches to a review workspace before executing build or tests.');
    }
    const workspace = reference.validation.workspace as {
      status?: string;
      repositories?: Array<Record<string, unknown> & { repository_id?: string }>;
    } | undefined;
    if (workspace?.status !== 'applied' || !workspace.repositories?.length) {
      throw new BadRequestException('The applied review workspace is unavailable for execution.');
    }
    const workspaceRoot = this.storagePath ? this.workspacePath(reference.id) : null;
    if (workspaceRoot && fs.existsSync(workspaceRoot)) {
      workspace.repositories = workspace.repositories.map((repository) => {
        const repositoryId = repository.repository_id;
        if (typeof repositoryId !== 'string') {
          return repository;
        }
        const repositoryPath = path.join(workspaceRoot, 'repositories', repositoryId);
        if (!fs.existsSync(repositoryPath)) {
          return repository;
        }
        const commands = this.suggestBuildAndTestCommands(repositoryPath);
        return {
          ...repository,
          build_commands: commands.build,
          test_commands: commands.tests,
          setup_commands: commands.setup,
          build_command_args: commands.buildArgs,
          test_command_args: commands.testArgs,
        };
      });
    }
    const runs = Array.isArray(reference.validation.execution_runs)
      ? reference.validation.execution_runs as Array<Record<string, unknown>>
      : [];
    if (runs.some((run) => run.status === 'queued' || run.status === 'running')) {
      throw new BadRequestException('Build and test execution is already in progress.');
    }
    const runId = randomUUID();
    const run: Record<string, unknown> = {
      run_id: runId,
      status: 'queued',
      requested_at: new Date().toISOString(),
      execution_mode: 'automatic_container',
    };
    reference.validation = {
      ...reference.validation,
      build: 'not_run',
      tests: 'not_run',
      execution_mode: 'automatic_container',
      current_validation_run_id: runId,
      execution_runs: [run, ...runs].slice(0, MAX_VALIDATION_RUNS),
    };
    await this.references.save(reference);
    try {
      await this.referenceQueue.add(
        'validate',
        { referenceId, runId },
        { jobId: `validate-${referenceId}-${runId}`, attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
      );
    } catch (error) {
      run.status = 'failed';
      run.error = 'Validation execution could not be queued. Check the Redis connection and try again.';
      run.completed_at = new Date().toISOString();
      await this.references.save(reference);
      this.logger.error(
        `Could not enqueue validation run ${runId} for reference ${referenceId}.`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new ServiceUnavailableException(run.error as string);
    }
    return reference;
  }

  async processValidation(referenceId: string, runId: string) {
    const reference = await this.references.findOneBy({ id: referenceId });
    if (!reference || reference.status !== 'pending_review'
      || reference.validation.apply_status !== 'applied') {
      return;
    }
    const runs = Array.isArray(reference.validation.execution_runs)
      ? reference.validation.execution_runs as Array<Record<string, unknown>>
      : [];
    const run = runs.find((item) => item.run_id === runId);
    if (!run || run.status !== 'queued') {
      return;
    }
    run.status = 'running';
    run.started_at = new Date().toISOString();
    await this.references.save(reference);

    try {
      const runnerUrl = this.config.get<string>('VALIDATION_RUNNER_URL');
      const runnerToken = this.config.get<string>('VALIDATION_RUNNER_TOKEN');
      if (!runnerUrl || !runnerToken) {
        throw new ServiceUnavailableException(
          'Automatic validation is not configured. Set VALIDATION_RUNNER_URL and VALIDATION_RUNNER_TOKEN.',
        );
      }
      const workspace = reference.validation.workspace as {
        repositories: Array<{
          repository_id: string;
          directory?: string;
          setup_commands?: string[][];
          build_command_args?: string[][];
          test_command_args?: string[][];
        }>;
      };
      const executeContainerValidation = async () => {
        const resolvedRepositories = workspace.repositories.map((repository) => {
          const repoDir = repository.directory
            ? path.join(this.storagePath, 'reference-workspaces', reference.id, repository.directory)
            : '';
          if (repoDir && fs.existsSync(repoDir)) {
            const detected = this.suggestBuildAndTestCommands(repoDir);
            return {
              repository_id: repository.repository_id,
              setup_commands: detected.setup.map((args) => ({ args })),
              build_commands: detected.buildArgs.map((args) => ({ args })),
              test_commands: detected.testArgs.map((args) => ({ args })),
            };
          }
          return {
            repository_id: repository.repository_id,
            setup_commands: (repository.setup_commands ?? []).map((args) => ({ args })),
            build_commands: dedupeCommandArgs(repository.build_command_args ?? []).map((args) => ({ args })),
            test_commands: (repository.test_command_args ?? []).map((args) => ({ args })),
          };
        });
        const response = await undiciRequest(`${runnerUrl.replace(/\/+$/, '')}/execute`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${runnerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            reference_id: reference.id,
            allow_network: this.config.get<string>('REFERENCE_VALIDATION_ALLOW_NETWORK') === 'true',
            repositories: resolvedRepositories,
          }),
          headersTimeout: 3_600_000,
          bodyTimeout: 3_600_000,
        });
        const result = await response.body.json() as Record<string, unknown>;
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const detail = typeof result.detail === 'string'
            ? result.detail
            : `Validation runner returned HTTP ${response.statusCode}.`;
          throw new Error(detail);
        }
        if (!Array.isArray(result.repositories)) {
          throw new Error('The validation runner returned an invalid evidence response.');
        }
        return result;
      };

      let result = await executeContainerValidation();
      let repositoryResults = result.repositories as Array<Record<string, unknown>>;
      let buildStatus = this.aggregateExecutionStatus(repositoryResults, 'build_status');
      let buildRepairAttempts = Number(reference.validation.build_repair_attempts ?? 0);
      const configuredBuildRepairs = Number(
        this.config.get<string>('REFERENCE_BUILD_REPAIR_ATTEMPTS', '0'),
      );
      const maxBuildRepairs = Number.isFinite(configuredBuildRepairs)
        ? Math.max(0, Math.min(3, configuredBuildRepairs))
        : 0;

      while (
        buildStatus === 'failed'
        && buildRepairAttempts < maxBuildRepairs
        && reference.patches?.length
        && reference.input?.baselineManifest
      ) {
        buildRepairAttempts += 1;
        try {
          const repaired = await this.attemptBuildRepair(reference, workspace.repositories, repositoryResults);
          if (!repaired) {
            break;
          }
          reference.patches = repaired.patches;
          await this.references.save(reference);
          await this.applyPatches(reference.id);
          result = await executeContainerValidation();
          repositoryResults = result.repositories as Array<Record<string, unknown>>;
          buildStatus = this.aggregateExecutionStatus(repositoryResults, 'build_status');
        } catch (repairError) {
          this.logger.warn(
            `Automatic build repair attempt ${buildRepairAttempts} failed for reference ${reference.id}: ${
              repairError instanceof Error ? repairError.message : String(repairError)
            }`,
          );
          continue;
        }
      }

      run.status = result.status === 'passed' ? 'passed' : 'failed';
      run.environment = {
        execution_mode: 'automatic_container',
        network_policy: result.network_policy,
        image: 'code-factory-validation:local',
        repository_count: repositoryResults.length,
      };
      run.repositories = repositoryResults;
      run.completed_at = new Date().toISOString();
      reference.validation = {
        ...reference.validation,
        build: buildStatus,
        tests: this.aggregateExecutionStatus(repositoryResults, 'test_status'),
        build_repair_attempts: buildRepairAttempts,
        execution_mode: 'automatic_container',
        execution_runs: runs,
      };
      await this.references.save(reference);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Automatic validation failed unexpectedly.';
      run.status = 'failed';
      run.error = message.slice(0, 2000);
      run.completed_at = new Date().toISOString();
      reference.validation = {
        ...reference.validation,
        build: 'blocked',
        tests: 'blocked',
        execution_mode: 'automatic_container',
        execution_runs: runs,
      };
      await this.references.save(reference);
      this.logger.error(
        `Automatic validation run ${runId} failed for reference ${referenceId}.`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  async review(referenceId: string, input: ReviewInput) {
    const reference = await this.findReference(referenceId);
    if (reference.status !== 'pending_review') {
      throw new BadRequestException('Only a generated reference awaiting review can be reviewed.');
    }
    if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 2000)) {
      throw new BadRequestException('Review note must be a string of at most 2,000 characters.');
    }
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    if (input.action === 'request_changes') {
      if (!note) {
        throw new BadRequestException('Add a review note describing the requested changes.');
      }
      reference.status = 'changes_requested';
      reference.reviewNote = note;
    } else if (input.action === 'reject') {
      reference.status = 'rejected';
      reference.reviewNote = note || null;
    } else if (input.action === 'approve') {
      if (!reference.patches?.length || !reference.tests?.length
        || reference.validation.apply_status !== 'applied'
        || reference.validation.execution_mode !== 'automatic_container'
        || reference.validation.build !== 'passed'
        || reference.validation.tests !== 'passed') {
        throw new BadRequestException(
          'Approval requires a patch, generated tests, and passing build and test execution evidence.',
        );
      }
      reference.status = 'approved';
      reference.reviewNote = note || null;
    } else {
      throw new BadRequestException('Choose approve, request_changes, or reject.');
    }
    return this.references.save(reference);
  }

  async processGeneration(referenceId: string) {
    const reference = await this.references.findOneBy({ id: referenceId });
    if (!reference || reference.status !== 'queued') {
      return;
    }
    reference.status = 'running';
    await this.references.save(reference);

    try {
      const request = reference.input;
      const task = request.task as Record<string, unknown>;
      const repositories = await this.resolveBaseline(request.baselineManifest);
      const repositoryPaths = new Map<string, string>();
      for (const repository of repositories) {
        if (typeof repository.repository_id === 'string'
          && typeof repository.repository_path === 'string') {
          repositoryPaths.set(repository.repository_id, repository.repository_path);
        }
      }
      const serviceUrl = this.config.get<string>('AI_SERVICE_URL', 'http://localhost:8000')
        .replace(/\/+$/, '');
      let patchRepair: PatchRepairRequest | undefined;
      let previousPatches: GeneratedRepositoryPatch[] | undefined;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await undiciRequest(`${serviceUrl}/api/v1/references/generate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            operation_id: patchRepair ? `${reference.id}-repair` : reference.id,
            project_id: request.projectId,
            provider: reference.provider,
            reviewer_feedback: request.reviewerFeedback,
            patch_repair: patchRepair ? {
              repository_id: patchRepair.repositoryId,
              patch_diff: patchRepair.patchDiff,
              preflight_error: patchRepair.error,
            } : undefined,
            task: this.toReferenceTaskInput(task, reference.taskVersion),
            repositories,
          }),
          headersTimeout: 1_220_000,
          bodyTimeout: 1_220_000,
          signal: AbortSignal.timeout(1_210_000),
        });
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const detail = this.readProviderError(response.statusCode, await response.body.text());
          throw new Error(detail);
        }
        const result = await response.body.json() as ReferenceGenerationResponse;
        if (result.status === 'failed') {
          reference.model = result.model ?? reference.model;
          reference.promptVersion = result.prompt_version ?? reference.promptVersion;
          reference.targetFiles = result.target_files ?? null;
          reference.implementationPlan = result.implementation_plan ?? null;
          reference.modifications = result.modifications ?? null;
          reference.tests = result.tests ?? null;
          reference.contextManifest = result.context_manifest ?? null;
          reference.status = 'failed';
          reference.errorMessage = result.error_message || 'Reference solution failed patch validation.';
          reference.validation = {
            ...reference.validation,
            ...(result.validation ?? {}),
          };
          await this.references.save(reference);
          return;
        }
        if (
          result.status !== 'pending_review'
          || result.provider !== reference.provider
          || !result.model
          || !result.patches?.length
          || !result.context_manifest
          || (!patchRepair && (!result.implementation_plan?.length || !result.tests?.length))
        ) {
          throw new Error('AI service returned an incomplete reference solution.');
        }
        const generatedPatches = result.patches.map((patch) => ({
          ...patch,
          patch_diff: this.normalizeGeneratedPatch(
            patch.patch_diff,
            repositoryPaths.get(patch.repository_id),
          ),
        }));
        let patches = generatedPatches;
        if (patchRepair) {
          if (
            !previousPatches
            || generatedPatches.length !== 1
            || generatedPatches[0].repository_id !== patchRepair.repositoryId
          ) {
            throw new Error('The AI service did not return only the repository patch requested for repair.');
          }
          patches = previousPatches.map((patch) => (
            patch.repository_id === patchRepair?.repositoryId ? generatedPatches[0] : patch
          ));
        }

        reference.model = result.model;
        reference.promptVersion = result.prompt_version;
        reference.patches = patches;
        if (!patchRepair) {
          if (!result.implementation_plan || !result.tests || !result.context_manifest) {
            throw new Error('AI service returned an incomplete reference solution.');
          }
          reference.targetFiles = result.target_files ?? null;
          reference.implementationPlan = result.implementation_plan;
          reference.modifications = result.modifications ?? null;
          reference.fileChanges = result.file_changes ?? null;
          reference.solveScript = result.solve_script ?? null;
          reference.tests = result.tests;
          reference.contextManifest = result.context_manifest;
        }
        try {
          await this.checkGeneratedPatchesApply(repositories, patches);
        } catch (error) {
          reference.validation = {
            ...reference.validation,
            patch_preflight: 'failed',
          };
          if (
            attempt === 0
            && error instanceof GeneratedPatchPreflightError
            && error.patchDiff.length <= MAX_PATCH_REPAIR_CHARS
          ) {
            previousPatches = patches;
            patchRepair = {
              repositoryId: error.repositoryId,
              patchDiff: error.patchDiff,
              error: error.message.slice(0, MAX_PATCH_REPAIR_ERROR_CHARS),
            };
            reference.validation = {
              ...reference.validation,
              patch_repair_attempts: 1,
            };
            await this.references.save(reference);
            this.logger.warn(
              `Reference generation ${reference.id} failed pinned-snapshot preflight; requesting one patch repair.`,
            );
            continue;
          }
          throw error;
        }

        reference.status = 'pending_review';
        reference.validation = {
          ...(result.validation ?? {}),
          patch_preflight: 'passed',
          patch_repair_attempts: attempt,
          apply_status: 'not_applied',
        };
        await this.references.save(reference);
        return;
      }
    } catch (error) {
      reference.status = 'failed';
      reference.errorMessage = error instanceof Error ? error.message : 'Reference generation failed.';
      await this.references.save(reference);
      this.logger.error(
        `Reference generation ${reference.id} failed.`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  private async resolveBaseline(value: unknown): Promise<Array<Record<string, unknown>>> {
    if (!Array.isArray(value) || !value.length || value.length > 10) {
      throw new BadRequestException('The task does not have a valid pinned repository baseline.');
    }
    const resolved: Array<Record<string, unknown>> = [];
    for (const baseline of value) {
      if (!baseline || typeof baseline !== 'object') {
        throw new BadRequestException('The task baseline manifest is invalid.');
      }
      const item = baseline as Record<string, unknown>;
      const repositoryId = item.repositoryId;
      const snapshotId = item.snapshotId;
      const analysisId = item.analysisId;
      const commitSha = item.commitSha;
      if (
        typeof repositoryId !== 'string' || typeof snapshotId !== 'string'
        || typeof analysisId !== 'string' || typeof commitSha !== 'string'
      ) {
        throw new BadRequestException('The task baseline manifest is incomplete.');
      }
      const analysis = await this.analyses.findOneBy({ id: analysisId, status: 'completed' });
      if (
        !analysis || analysis.repositoryId !== repositoryId
        || analysis.snapshotId !== snapshotId
        || analysis.commitSha.toLowerCase() !== commitSha.toLowerCase()
        || !analysis.summary || !analysis.report
      ) {
        throw new BadRequestException('The task baseline analysis is unavailable or does not match its saved commit.');
      }
      const snapshot = await this.snapshots
        .createQueryBuilder('snapshot')
        .addSelect('snapshot.checkoutPath')
        .where('snapshot.id = :snapshotId', { snapshotId })
        .andWhere('snapshot.repositoryId = :repositoryId', { repositoryId })
        .andWhere('snapshot.status = :status', { status: 'ready' })
        .getOne();
      if (!snapshot?.checkoutPath || !fs.existsSync(snapshot.checkoutPath)) {
        throw new BadRequestException('A repository snapshot in the task baseline is no longer available.');
      }
      this.assertStoragePath(snapshot.checkoutPath);
      const repository = await this.repositories.findOneBy({ id: repositoryId });
      if (!repository) {
        throw new BadRequestException('A repository in the task baseline is unavailable.');
      }
      resolved.push({
        repository_id: repositoryId,
        repository_name: repository.fullName,
        snapshot_id: snapshotId,
        analysis_id: analysisId,
        commit_sha: commitSha,
        repository_path: snapshot.checkoutPath,
        summary: analysis.summary,
        report: analysis.report,
        context_markdown: analysis.contextMarkdown ?? null,
      });
    }
    return resolved;
  }

  private workspacePath(referenceId: string) {
    return path.join(this.storagePath, 'reference-workspaces', referenceId);
  }

  private shouldCopySnapshotEntry(sourcePath: string) {
    const name = path.basename(sourcePath);
    const excludedNames = new Set([
      '.git',
      'node_modules',
      '.venv',
      'venv',
      '__pycache__',
      'dist',
      'build',
      '.next',
      '.turbo',
      'examples',
      'example',
      'samples',
      'fixtures',
    ]);
    if (excludedNames.has(name)) {
      return false;
    }
    if (name.startsWith('.env') && !['.env.example', '.env.sample', '.env.template'].includes(name)) {
      return false;
    }
    return !fs.lstatSync(sourcePath).isSymbolicLink();
  }

  private isSafeRelativePath(value: string) {
    return value.length > 0
      && !value.startsWith('/')
      && !value.includes('\\')
      && !value.includes('\0')
      && !value.includes(':')
      && value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..');
  }

  private async applyGitPatch(repositoryPath: string, patchPath: string, checkOnly: boolean) {
    const args = ['apply', '--recount', '--whitespace=nowarn'];
    if (checkOnly) {
      args.push('--check');
    }
    args.push('--', patchPath);
    try {
      await execFileAsync('git', args, {
        cwd: repositoryPath,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
    } catch (error) {
      const stderr = error && typeof error === 'object' && 'stderr' in error
        && typeof error.stderr === 'string'
        ? error.stderr.trim()
        : '';
      const detail = stderr || (error instanceof Error ? error.message : 'git apply failed.');
      throw new BadRequestException(
        `The generated patch does not apply cleanly to the pinned snapshot: ${detail.slice(0, 1000)}`,
      );
    }
  }

  private normalizeGeneratedPatch(patch: string, repositoryPath?: string) {
    const normalizedInput = patch.replace(/\r\n/g, '\n').replace(/\n+$/, '\n');
    const hasTrailingNewline = normalizedInput.endsWith('\n');
    const lines = normalizedInput.split('\n');
    if (hasTrailingNewline) {
      lines.pop();
    }
    for (let lineIndex = 0; lineIndex < lines.length - 2; lineIndex += 1) {
      const indentedFileHeader = /^ diff --git a\/(.+) b\/(.+)$/.exec(lines[lineIndex]);
      if (
        indentedFileHeader
        && lines[lineIndex + 1] === `--- a/${indentedFileHeader[1]}`
        && lines[lineIndex + 2] === `+++ b/${indentedFileHeader[2]}`
      ) {
        lines[lineIndex] = lines[lineIndex].slice(1);
      }
    }
    const normalized: string[] = [];
    let sectionStart = 0;
    while (sectionStart < lines.length) {
      if (!lines[sectionStart].startsWith('diff --git ')) {
        normalized.push(lines[sectionStart]);
        sectionStart += 1;
        continue;
      }

      let sectionEnd = sectionStart + 1;
      while (sectionEnd < lines.length && !lines[sectionEnd].startsWith('diff --git ')) {
        sectionEnd += 1;
      }
      const section = lines.slice(sectionStart, sectionEnd);
      const fileHeader = /^diff --git a\/(.+) b\/(.+)$/.exec(section[0]);
      const pinnedLines = fileHeader && repositoryPath
        ? this.pinnedFileLines(repositoryPath, fileHeader[1])
        : undefined;
      const firstHunkIndex = section.findIndex((line) => line.startsWith('@@ '));
      const hasFileHeaders = section.some((line) => line.startsWith('--- ') || line.startsWith('+++ '));
      const hasSpecialFileMode = section.some((line) =>
        /^(new file mode|deleted file mode|rename from|rename to)\b/.test(line));
      if (fileHeader && firstHunkIndex >= 0 && !hasFileHeaders && !hasSpecialFileMode) {
        section.splice(
          firstHunkIndex,
          0,
          `--- a/${fileHeader[1]}`,
          `+++ b/${fileHeader[2]}`,
        );
      }

      let previousOldEnd: number | undefined;
      let previousNewEnd: number | undefined;
      for (let hunkIndex = 0; hunkIndex < section.length; hunkIndex += 1) {
        const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(section[hunkIndex]);
        if (!hunkHeader) {
          continue;
        }
        let oldCount = 0;
        let newCount = 0;
        let validHunk = true;
        for (let lineIndex = hunkIndex + 1; lineIndex < section.length; lineIndex += 1) {
          const line = section[lineIndex];
          if (line.startsWith('@@ ') || line.startsWith('diff --git ')) {
            break;
          }
          if (line === '') {
            section[lineIndex] = ' ';
            oldCount += 1;
            newCount += 1;
            continue;
          }
          if (line.startsWith('\\')) {
            continue;
          }
          if (line.startsWith(' ')) {
            oldCount += 1;
            newCount += 1;
          } else if (line.startsWith('-')) {
            oldCount += 1;
          } else if (line.startsWith('+')) {
            const previousLine = section[lineIndex - 1];
            const nextLine = section[lineIndex + 1];
            if (
              pinnedLines
              && previousLine?.startsWith(' ')
              && nextLine?.startsWith(' ')
              && this.hasUniqueAdjacentLines(
                pinnedLines,
                previousLine.slice(1),
                line.slice(1),
                nextLine.slice(1),
              )
            ) {
              section[lineIndex] = ` ${line.slice(1)}`;
              oldCount += 1;
              newCount += 1;
            } else {
              newCount += 1;
            }
          } else {
            validHunk = false;
            break;
          }
        }
        if (validHunk && oldCount + newCount > 0) {
          const oldStart = previousOldEnd === undefined
            ? Number(hunkHeader[1])
            : Math.max(Number(hunkHeader[1]), previousOldEnd + 1);
          const newStart = previousNewEnd === undefined
            ? Number(hunkHeader[2])
            : Math.max(Number(hunkHeader[2]), previousNewEnd + 1);
          section[hunkIndex] = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${hunkHeader[3]}`;
          previousOldEnd = oldStart + oldCount - 1;
          previousNewEnd = newStart + newCount - 1;
        }
      }

      normalized.push(...section);
      sectionStart = sectionEnd;
    }
    return normalized.join('\n') + '\n';
  }

  private pinnedFileLines(repositoryPath: string, relativePath: string) {
    if (!this.isSafeRelativePath(relativePath)) {
      return undefined;
    }
    let filePath = path.resolve(repositoryPath);
    for (const part of relativePath.split('/')) {
      filePath = path.join(filePath, part);
      if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) {
        return undefined;
      }
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 100_000) {
      return undefined;
    }
    return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n').split('\n');
  }

  private hasUniqueAdjacentLines(lines: string[], previous: string, current: string, next: string) {
    let matches = 0;
    for (let index = 1; index < lines.length - 1; index += 1) {
      if (
        lines[index - 1] === previous
        && lines[index] === current
        && lines[index + 1] === next
      ) {
        matches += 1;
        if (matches > 1) {
          return false;
        }
      }
    }
    return matches === 1;
  }

  private async checkGeneratedPatchesApply(
    repositories: Array<Record<string, unknown>>,
    patches: GeneratedRepositoryPatch[],
  ) {
    const repositoryPaths = new Map<string, string>();
    for (const repository of repositories) {
      if (typeof repository.repository_id === 'string'
        && typeof repository.repository_path === 'string') {
        repositoryPaths.set(repository.repository_id, repository.repository_path);
      }
    }
    for (const patch of patches) {
      if (!repositoryPaths.has(patch.repository_id)) {
        throw new BadRequestException('The AI service returned a patch outside the pinned repository baseline.');
      }
    }

    const preflightRoot = path.join(this.storagePath, `.reference-preflight-${randomUUID()}`);
    this.assertStoragePath(preflightRoot);
    await fs.promises.mkdir(preflightRoot);
    try {
      for (const [index, patch] of patches.entries()) {
        const repositoryPath = repositoryPaths.get(patch.repository_id);
        if (!repositoryPath) {
          throw new BadRequestException('The AI service returned a patch outside the pinned repository baseline.');
        }
        const patchPath = path.join(preflightRoot, `${index}.patch`);
        await fs.promises.writeFile(patchPath, patch.patch_diff, { flag: 'wx' });
        try {
          await this.applyGitPatch(repositoryPath, patchPath, true);
        } catch (error) {
          throw new GeneratedPatchPreflightError(patch.repository_id, patch.patch_diff, error);
        }
      }
    } finally {
      await fs.promises.rm(preflightRoot, { recursive: true, force: true });
    }
  }

  private findProjectManifests(repositoryPath: string) {
    return findProjectManifests(repositoryPath);
  }

  private suggestBuildAndTestCommands(repositoryPath: string) {
    return suggestBuildAndTestCommands(repositoryPath);
  }

  private toReferenceTaskInput(task: Record<string, unknown>, taskVersion: number) {
    return {
      title: task.title,
      description: task.description,
      category: task.category,
      difficulty: task.difficulty,
      requirements: task.requirements,
      acceptance_criteria: task.acceptanceCriteria ?? task.acceptance_criteria,
      constraints: task.constraints,
      affected_modules: task.affectedModules ?? task.affected_modules,
      target_files: task.targetFiles ?? task.target_files ?? [],
      task_version: taskVersion,
    };
  }

  private async findTask(taskId: string) {
    const task = await this.tasks.findOneBy({ id: taskId });
    if (!task) {
      throw new NotFoundException('Task was not found.');
    }
    return task;
  }

  async getValidationLogs(referenceId: string) {
    const reference = await this.findReference(referenceId);
    const runs = Array.isArray(reference.validation?.execution_runs)
      ? (reference.validation.execution_runs as Array<{ status?: string }>)
      : [];
    const status = runs[0]?.status ?? 'not_run';
    const runnerUrl = this.config.get<string>('VALIDATION_RUNNER_URL');
    const runnerToken = this.config.get<string>('VALIDATION_RUNNER_TOKEN');
    if (!runnerUrl || !runnerToken) {
      return { referenceId, status, logs: '' };
    }
    try {
      const response = await undiciRequest(`${runnerUrl.replace(/\/+$/, '')}/execute/${referenceId}/logs`, {
        method: 'GET',
        headers: { authorization: `Bearer ${runnerToken}` },
        headersTimeout: 10_000,
        bodyTimeout: 10_000,
      });
      if (response.statusCode >= 200 && response.statusCode < 300) {
        const body = await response.body.json() as { logs?: string };
        return {
          referenceId,
          status,
          logs: typeof body.logs === 'string' ? body.logs : '',
        };
      }
    } catch {
      // Runner may be restarting or log not yet initialized.
    }
    return { referenceId, status, logs: '' };
  }

  async getReferenceTestCases(referenceId: string) {
    const reference = await this.findReference(referenceId);
    const task = await this.tasks.findOneBy({ id: reference.taskId });
    const manifest = Array.isArray(task?.baselineManifest) ? task.baselineManifest : [];
    const firstEntry = manifest[0] as { analysisId?: string; snapshotId?: string; repositoryId?: string } | undefined;
    const analysis = firstEntry?.analysisId
      ? await this.analyses.findOneBy({ id: firstEntry.analysisId })
      : firstEntry?.repositoryId
        ? await this.analyses.findOne({
          where: { repositoryId: firstEntry.repositoryId, status: 'completed' },
          order: { createdAt: 'DESC' },
        })
        : null;

    const existingFeatures = extractExistingFeaturesFromAnalysis(analysis);
    const report = (analysis?.report ?? {}) as { tests?: { files?: unknown } };
    const reportTestFiles = Array.isArray(report.tests?.files)
      ? report.tests.files.filter((item): item is string => typeof item === 'string')
      : [];
    const generatedTestFiles = (reference.tests ?? [])
      .map((item) => item?.file_path)
      .filter((item): item is string => typeof item === 'string' && item.length > 0);

    const repoId = firstEntry?.repositoryId ?? '';
    const appliedRepoDir = repoId
      ? path.join(this.workspacePath(reference.id), 'repositories', repoId)
      : '';
    let checkoutPath = appliedRepoDir && fs.existsSync(appliedRepoDir) ? appliedRepoDir : '';
    if (!checkoutPath && firstEntry?.snapshotId) {
      const snapshot = await this.snapshots
        .createQueryBuilder('snapshot')
        .addSelect('snapshot.checkoutPath')
        .where('snapshot.id = :snapshotId', { snapshotId: firstEntry.snapshotId })
        .getOne();
      if (snapshot?.checkoutPath && fs.existsSync(snapshot.checkoutPath)) {
        checkoutPath = snapshot.checkoutPath;
      }
    }

    if (!checkoutPath) {
      return {
        referenceId,
        testCases: [],
        newFeatureTestCases: [],
        regressionTestCases: [],
        existingFeatures,
      };
    }

    const runs = Array.isArray(reference.validation?.execution_runs)
      ? (reference.validation.execution_runs as Array<{ repositories?: Array<Record<string, unknown>> }>)
      : [];
    const latestRunRepos = runs[0]?.repositories ?? [];
    const runnerCases = parseRunnerTestCases(latestRunRepos);
    const overallStatus = String(reference.validation?.tests ?? 'not_run');
    const generatedSet = new Set(generatedTestFiles);
    const regressionFiles = reportTestFiles.filter((filePath) => !generatedSet.has(filePath));
    const newFeatureTestCases = generatedTestFiles.length
      ? extractWorkspaceTestCases({
        checkoutPath,
        testFiles: generatedTestFiles,
        runnerCases,
        overallStatus,
      })
      : [];
    const regressionTestCases = regressionFiles.length
      ? extractWorkspaceTestCases({
        checkoutPath,
        testFiles: regressionFiles,
        runnerCases,
        overallStatus,
      })
      : [];
    const testCases = [...newFeatureTestCases, ...regressionTestCases];
    return {
      referenceId,
      status: overallStatus,
      testCases,
      newFeatureTestCases,
      regressionTestCases,
      existingFeatures,
    };
  }

  private async findReference(referenceId: string) {
    const reference = await this.references.findOneBy({ id: referenceId });
    if (!reference) {
      throw new NotFoundException('Reference solution was not found.');
    }
    return reference;
  }

  private aggregateExecutionStatus(
    repositories: Array<Record<string, unknown>>,
    field: 'build_status' | 'test_status',
  ): BuildOrTestStatus {
    const statuses = repositories.map((repository) => repository[field]);
    if (statuses.includes('failed')) {
      return 'failed';
    }
    if (statuses.includes('blocked')) {
      return 'blocked';
    }
    return statuses.length > 0 && statuses.every((status) => status === 'passed')
      ? 'passed'
      : 'not_configured';
  }

  private async attemptBuildRepair(
    reference: ReferenceSolutionEntity,
    workspaceRepos: Array<{ repository_id: string; directory?: string }>,
    repositoryResults: Array<Record<string, unknown>>,
  ): Promise<{ patches: GeneratedRepositoryPatch[] } | null> {
    const failedBuildLines: string[] = [];
    let buildCommand = 'build';
    for (const repoResult of repositoryResults) {
      const buildCommands = Array.isArray(repoResult.build)
        ? (repoResult.build as Array<Record<string, unknown>>)
        : [];
      for (const cmd of buildCommands) {
        if (cmd.status === 'failed') {
          if (Array.isArray(cmd.command)) {
            buildCommand = cmd.command.map(String).join(' ');
          }
          const combined = [cmd.stdout, cmd.stderr, cmd.error]
            .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
            .join('\n');
          if (combined) {
            failedBuildLines.push(combined);
          }
        }
      }
    }
    const errorLogs = failedBuildLines.join('\n---\n').slice(0, 18000);
    if (!errorLogs) {
      return null;
    }

    const modifiedSources: Array<{ repository_id: string; file_path: string; content: string }> = [];
    for (const patch of reference.patches ?? []) {
      const wsRepo = workspaceRepos.find((r) => r.repository_id === patch.repository_id);
      if (!wsRepo?.directory) {
        continue;
      }
      const repoDir = path.join(this.storagePath, 'reference-workspaces', reference.id, wsRepo.directory);
      const matches = Array.from(patch.patch_diff.matchAll(/^diff --git a\/(.+?) b\/(.+?)$/gm));
      const uniquePaths = Array.from(new Set(matches.flatMap((m) => [m[1], m[2]])));
      for (const relPath of uniquePaths.slice(0, 8)) {
        const fullPath = path.resolve(repoDir, relPath);
        if (!fullPath.startsWith(path.resolve(repoDir) + path.sep) || !fs.existsSync(fullPath)) {
          continue;
        }
        try {
          const content = fs.readFileSync(fullPath, 'utf8');
          modifiedSources.push({
            repository_id: patch.repository_id,
            file_path: relPath,
            content: content.slice(0, 50000),
          });
        } catch {
          // Ignore unreadable modified files
        }
      }
    }

    const repositories = await this.resolveBaseline(reference.input.baselineManifest);
    const serviceUrl = this.config.get<string>('AI_SERVICE_URL', 'http://localhost:8000').replace(/\/+$/, '');
    const response = await undiciRequest(`${serviceUrl}/api/v1/references/repair-build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operation_id: `${reference.id}-build-repair`,
        provider: reference.provider,
        task: this.toReferenceTaskInput(reference.input.task as Record<string, unknown>, reference.taskVersion),
        repositories,
        current_patches: reference.patches,
        build_command: buildCommand,
        error_logs: errorLogs,
        modified_sources: modifiedSources,
      }),
      headersTimeout: 1_220_000,
      bodyTimeout: 1_220_000,
      signal: AbortSignal.timeout(1_210_000),
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(this.readProviderError(response.statusCode, await response.body.text()));
    }
    const repaired = await response.body.json() as { patches?: GeneratedRepositoryPatch[] };
    if (!Array.isArray(repaired.patches) || !repaired.patches.length) {
      return null;
    }
    return { patches: repaired.patches };
  }

  private assertStoragePath(checkoutPath: string) {
    const resolved = path.resolve(checkoutPath);
    const relative = path.relative(this.storagePath, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new BadRequestException('A task baseline snapshot is outside the configured artifact storage root.');
    }
  }

  private readProviderError(statusCode: number, raw: string) {
    try {
      const body = JSON.parse(raw) as { detail?: unknown };
      return typeof body.detail === 'string'
        ? body.detail
        : `AI service returned HTTP ${statusCode}.`;
    } catch {
      return `AI service returned HTTP ${statusCode}.`;
    }
  }
}
