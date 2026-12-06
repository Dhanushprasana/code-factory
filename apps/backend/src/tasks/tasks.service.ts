import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import * as fs from 'fs';
import * as path from 'path';
import { In, Repository } from 'typeorm';
import { VectorContextService } from '../analysis/vector-context.service';
import { LlmConfigsService, ResolvedLlmConfig } from '../llm-configs/llm-configs.service';
import { ProjectEntity } from '../projects/entities/project.entity';
import { ProjectRepositoryEntity } from '../repositories/entities/project-repository.entity';
import { RepositoryAnalysisEntity } from '../analysis/entities/repository-analysis.entity';
import { RepositorySnapshotEntity } from '../repositories/entities/repository-snapshot.entity';
import { TaskEntity } from './entities/task.entity';
import { TaskGenerationEntity } from './entities/task-generation.entity';
import { TaskVersionEntity } from './entities/task-version.entity';

const TASK_CATEGORIES = [
  'feature',
  'bug_fix',
  'api_enhancement',
  'refactoring',
  'database_change',
  'performance',
  'test_improvement',
  'new_feature',
  'feature_enhancement',
  'benchmarking',
  'testing',
  'documentation',
  'ui_enhancement',
] as const;
const TASK_DIFFICULTIES = ['easy', 'medium', 'hard'] as const;

interface SuggestTasksInput {
  llmConfigId?: unknown;
  provider?: unknown;
  analysisIds?: unknown;
  userIdea?: unknown;
  category?: unknown;
  difficulty?: unknown;
  constraints?: unknown;
  count?: unknown;
  scopeFilter?: unknown;
  taskCategories?: unknown;
  verifyTasks?: unknown;
}

interface SaveTaskInput {
  generationId?: unknown;
  candidateIndex?: unknown;
  title?: unknown;
  description?: unknown;
  category?: unknown;
  difficulty?: unknown;
  requirements?: unknown;
  acceptanceCriteria?: unknown;
  constraints?: unknown;
  affectedModules?: unknown;
  targetFiles?: unknown;
  evidence?: unknown;
}

interface TaskSuggestionResponse {
  operation_id: string;
  status: string;
  provider: string;
  model: string;
  prompt_version: string;
  tasks: Record<string, unknown>[];
  rejected_tasks?: Record<string, unknown>[];
  context_manifest: Record<string, unknown>;
}

type TaskProvider = 'openrouter' | 'ollama' | 'antigravity' | 'anthropic';

@Injectable()
export class TasksService {
  private readonly logger = new Logger(TasksService.name);
  private readonly storagePath = process.env.ARTIFACT_STORAGE_PATH
    ? path.resolve(__dirname, '../../../../', process.env.ARTIFACT_STORAGE_PATH)
    : path.resolve(__dirname, '../../../../storage');

  constructor(
    private readonly config: ConfigService,
    @InjectRepository(ProjectEntity)
    private readonly projects: Repository<ProjectEntity>,
    @InjectRepository(ProjectRepositoryEntity)
    private readonly projectRepositories: Repository<ProjectRepositoryEntity>,
    @InjectRepository(RepositoryAnalysisEntity)
    private readonly analyses: Repository<RepositoryAnalysisEntity>,
    @InjectRepository(RepositorySnapshotEntity)
    private readonly snapshots: Repository<RepositorySnapshotEntity>,
    @InjectRepository(TaskEntity)
    private readonly tasks: Repository<TaskEntity>,
    @InjectRepository(TaskGenerationEntity)
    private readonly generations: Repository<TaskGenerationEntity>,
    @InjectRepository(TaskVersionEntity)
    private readonly versions: Repository<TaskVersionEntity>,
    @Optional()
    private readonly vectorContext?: VectorContextService,
    @Optional()
    private readonly llmConfigs?: LlmConfigsService,
  ) {}

  async getProjectContext(projectId: string) {
    await this.requireProject(projectId);
    const associations = await this.projectRepositories.find({
      where: { projectId },
      relations: { repository: true },
      order: { createdAt: 'ASC' },
    });
    const components = await Promise.all(associations.map(async (association) => {
      const selectedCommitSha = association.selectedCommitSha;
      const analysis = selectedCommitSha
        ? await this.analyses.findOne({
          where: {
            repositoryId: association.repositoryId,
            commitSha: selectedCommitSha,
            status: 'completed',
          },
          order: { createdAt: 'DESC' },
        })
        : null;
      const snapshot = analysis
        ? await this.findReadySnapshot(analysis.snapshotId, association.repositoryId)
        : null;
      const modules = Array.isArray(analysis?.summary?.modules)
        ? analysis.summary.modules
          .filter((module): module is Record<string, unknown> => typeof module === 'object' && module !== null)
          .map((module) => String(module.path ?? module.name ?? ''))
          .filter(Boolean)
        : [];
      return {
        repositoryId: association.repositoryId,
        repositoryName: association.repository.fullName,
        role: association.repoRole,
        branch: association.selectedBranch,
        commitSha: selectedCommitSha,
        analysisId: analysis && snapshot?.checkoutPath ? analysis.id : null,
        snapshotId: analysis && snapshot?.checkoutPath ? analysis.snapshotId : null,
        analyzedAt: analysis?.createdAt ?? null,
        modules,
        ready: Boolean(analysis && snapshot?.checkoutPath && fs.existsSync(snapshot.checkoutPath)),
        regressionStatus: analysis?.regressionStatus ?? null,
        regressionError: analysis?.regressionError ?? null,
        testsPassed: analysis?.regressionStatus === 'passed',
      };
    }));
    return { projectId, components };
  }

  async listProjectTasks(projectId: string) {
    await this.requireProject(projectId);
    const items = await this.tasks.find({
      where: { projectId },
      relations: ['project'],
      order: { updatedAt: 'DESC' },
    });
    return this.enrichTasks(items);
  }

  async listTasks(projectId?: string) {
    if (projectId) {
      return this.listProjectTasks(projectId);
    }
    const items = await this.tasks.find({
      relations: ['project'],
      order: { updatedAt: 'DESC' },
      take: 200,
    });
    return this.enrichTasks(items);
  }

  private async enrichTasks(items: TaskEntity[]) {
    if (items.length === 0) return [];
    const projectIds = Array.from(new Set(items.map((item) => item.projectId).filter(Boolean)));
    const associations = projectIds.length > 0
      ? await this.projectRepositories.find({
          where: { projectId: In(projectIds) },
          relations: ['repository'],
        })
      : [];
    const repoNameById = new Map<string, string>();
    for (const assoc of associations) {
      if (assoc.repository?.fullName) {
        repoNameById.set(assoc.repositoryId, assoc.repository.fullName);
      }
    }
    return items.map((task) => {
      const repoNames = Array.isArray(task.baselineManifest)
        ? Array.from(
            new Set(
              task.baselineManifest
                .map((entry) => {
                  const repoId = typeof entry?.repositoryId === 'string' ? entry.repositoryId : '';
                  return repoId ? repoNameById.get(repoId) : undefined;
                })
                .filter((name): name is string => Boolean(name)),
            ),
          )
        : [];
      return {
        ...this.toTask(task),
        projectName: task.project?.name ?? null,
        repositoryNames: repoNames,
      };
    });
  }

  async listGenerations(projectId: string) {
    await this.requireProject(projectId);
    return this.generations.find({
      where: { projectId },
      order: { createdAt: 'DESC' },
      take: 50,
    });
  }

  async suggestTasks(projectId: string, input: SuggestTasksInput) {
    await this.requireProject(projectId);
    const validated = this.validateSuggestionInput(input);
    const repositories = await this.resolveRepositories(projectId, validated.analysisIds);
    const queryText = [
      validated.userIdea,
      validated.category,
      validated.difficulty,
      ...validated.constraints,
    ]
      .filter(Boolean)
      .join(' ');
    if (this.vectorContext && queryText.trim()) {
      const semanticBySnapshot = await this.vectorContext.retrieveSemanticChunks({
        snapshotIds: repositories.map((repo) => String(repo.snapshot_id)),
        queryText,
        limit: 40,
      });
      for (const repository of repositories) {
        const snapshotId = String(repository.snapshot_id);
        repository.vector_chunks = semanticBySnapshot[snapshotId] ?? [];
      }
    }
    const resolvedLlm: ResolvedLlmConfig | null = validated.llmConfigId && this.llmConfigs
      ? await this.llmConfigs.resolveById(validated.llmConfigId)
      : validated.provider && this.llmConfigs
        ? this.llmConfigs.resolveFromEnv(validated.provider)
        : null;
    const effectiveProvider = resolvedLlm?.provider ?? validated.provider;
    if (!effectiveProvider) {
      throw new BadRequestException('Choose an LLM configuration or provider for task generation.');
    }

    const generation = await this.generations.save(this.generations.create({
      projectId,
      status: 'running',
      input: {
        llmConfigId: resolvedLlm?.id ?? null,
        provider: effectiveProvider,
        model: resolvedLlm?.model ?? null,
        analysisIds: validated.analysisIds,
        userIdea: validated.userIdea,
        category: validated.category,
        difficulty: validated.difficulty,
        constraints: validated.constraints,
        count: validated.count,
        scopeFilter: validated.scopeFilter,
        taskCategories: validated.taskCategories,
        verifyTasks: validated.verifyTasks,
      },
    }));

    try {
      const serviceUrl = this.config.get<string>('AI_SERVICE_URL', 'http://localhost:8000')
        .replace(/\/+$/, '');
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      const openRouterApiKey = this.config.get<string>('OPENROUTER_API_KEY')?.trim();
      const antigravityApiKey = (
        this.config.get<string>('ANTIGRAVITY_API_KEY')
        || this.config.get<string>('GEMINI_API_KEY')
      )?.trim();
      const anthropicApiKey = this.config.get<string>('ANTHROPIC_API_KEY')?.trim();
      const effectiveApiKey = resolvedLlm?.apiKey
        ?? (
          effectiveProvider === 'openrouter'
            ? openRouterApiKey
            : effectiveProvider === 'antigravity'
              ? antigravityApiKey
              : effectiveProvider === 'anthropic'
                ? anthropicApiKey
                : undefined
        );
      if (effectiveProvider !== 'ollama' && effectiveApiKey) {
        headers.authorization = `Bearer ${effectiveApiKey}`;
      }
      const aiRequestTimeout = AbortSignal.timeout(420_000);
      let response: Response;
      try {
        response = await fetch(`${serviceUrl}/api/v1/tasks/suggest`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            operation_id: generation.id,
            project_id: projectId,
            provider: effectiveProvider,
            ...(resolvedLlm?.model ? { model: resolvedLlm.model } : {}),
            ...(resolvedLlm?.baseUrl ? { base_url: resolvedLlm.baseUrl } : {}),
            user_idea: validated.userIdea,
            category: validated.category,
            difficulty: validated.difficulty,
            constraints: validated.constraints,
            count: validated.count,
            scope_filter: validated.scopeFilter,
            task_categories: validated.taskCategories,
            verify_tasks: validated.verifyTasks,
            repositories,
          }),
          signal: aiRequestTimeout,
        });
      } catch (error) {
        if (aiRequestTimeout.aborted) {
          throw new GatewayTimeoutException('Task generation timed out while waiting for the AI service.');
        }
        throw error;
      }
      if (!response.ok) {
        const detail = await this.readProviderError(response);
        generation.status = 'failed';
        generation.errorMessage = detail;
        await this.generations.save(generation);
        if (response.status === 503) {
          throw new ServiceUnavailableException(detail);
        }
        if (response.status === 504) {
          throw new GatewayTimeoutException(detail);
        }
        throw new BadGatewayException(detail);
      }
      const result = await response.json() as TaskSuggestionResponse;
      if (
        result.status !== 'completed'
        || !Array.isArray(result.tasks)
        || !result.tasks.length
        || typeof result.provider !== 'string'
        || typeof result.model !== 'string'
        || !result.context_manifest
      ) {
        throw new BadGatewayException('AI service returned an invalid task-generation response.');
      }
      generation.status = 'completed';
      generation.provider = result.provider;
      generation.model = result.model;
      generation.promptVersion = result.prompt_version;
      generation.contextManifest = result.context_manifest;
      generation.candidates = result.tasks;
      await this.generations.save(generation);
      return {
        ...generation,
        candidates: result.tasks,
        rejected_tasks: result.rejected_tasks ?? [],
      };
    } catch (error) {
      if (generation.status === 'running') {
        generation.status = 'failed';
        generation.errorMessage = error instanceof Error ? error.message : 'Task generation failed.';
        await this.generations.save(generation);
      }
      if (error instanceof BadGatewayException || error instanceof ServiceUnavailableException ||
        error instanceof GatewayTimeoutException) {
        throw error;
      }
      this.logger.error(
        `Task generation ${generation.id} failed.`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new ServiceUnavailableException(
        'Could not reach the AI service for task generation. Check AI_SERVICE_URL and the AI service health.',
      );
    }
  }

  async createTask(projectId: string, input: SaveTaskInput) {
    await this.requireProject(projectId);
    const generationId = this.requireString(input.generationId, 'Generation ID is required.');
    const candidateIndex = input.candidateIndex;
    if (!Number.isInteger(candidateIndex) || Number(candidateIndex) < 0) {
      throw new BadRequestException('Candidate index must be a non-negative integer.');
    }
    const generation = await this.generations.findOneBy({ id: generationId, projectId });
    if (!generation || generation.status !== 'completed' || !generation.candidates || !generation.contextManifest) {
      throw new BadRequestException('Select a completed task-generation suggestion for this project.');
    }
    const original = generation.candidates[Number(candidateIndex)] as Record<string, unknown> | undefined;
    if (!original) {
      throw new BadRequestException('The selected task suggestion was not found.');
    }
    const candidate = {
      ...original,
      title: input.title ?? original.title,
      description: input.description ?? original.description,
      category: input.category ?? original.category,
      difficulty: input.difficulty ?? original.difficulty,
      requirements: input.requirements ?? original.requirements,
      acceptance_criteria: input.acceptanceCriteria ?? original.acceptance_criteria,
      constraints: input.constraints ?? original.constraints,
      affected_modules: input.affectedModules ?? original.affected_modules,
      target_files: input.targetFiles ?? original.target_files ?? [],
    };
    const content = this.normalizeTask(candidate);
    const baselineManifest = this.getBaselineManifest(generation.contextManifest);
    const task = await this.tasks.save(this.tasks.create({
      projectId,
      generationId,
      currentVersion: 1,
      ...content,
      status: 'draft',
      baselineManifest,
      contextManifest: generation.contextManifest,
    }));
    await this.versions.save(this.versions.create({
      taskId: task.id,
      version: 1,
      content: this.versionContent(task),
    }));
    return this.toTask(task);
  }

  async getTask(taskId: string) {
    const task = await this.tasks.findOneBy({ id: taskId });
    if (!task) {
      throw new NotFoundException('Task was not found.');
    }
    return this.toTask(task);
  }

  async updateTask(taskId: string, input: SaveTaskInput) {
    const task = await this.tasks.findOneBy({ id: taskId });
    if (!task) {
      throw new NotFoundException('Task was not found.');
    }
    const current = this.versionContent(task) as Record<string, unknown>;
    const changes: Record<string, unknown> = {
      title: input.title ?? current.title,
      description: input.description ?? current.description,
      category: input.category ?? current.category,
      difficulty: input.difficulty ?? current.difficulty,
      requirements: input.requirements ?? current.requirements,
      acceptance_criteria: input.acceptanceCriteria ?? current.acceptanceCriteria,
      constraints: input.constraints ?? current.constraints,
      affected_modules: input.affectedModules ?? current.affectedModules,
      target_files: input.targetFiles ?? current.targetFiles ?? [],
      evidence: input.evidence ?? current.evidence,
    };
    const content = this.normalizeTask(changes);
    Object.assign(task, content);
    task.currentVersion += 1;
    const saved = await this.tasks.save(task);
    await this.versions.save(this.versions.create({
      taskId: saved.id,
      version: saved.currentVersion,
      content: this.versionContent(saved),
    }));
    return this.toTask(saved);
  }

  async listVersions(taskId: string) {
    await this.getTask(taskId);
    return this.versions.find({ where: { taskId }, order: { version: 'DESC' } });
  }

  private async resolveRepositories(projectId: string, analysisIds: string[]) {
    const associations = await this.projectRepositories.find({
      where: { projectId },
      relations: { repository: true },
    });
    const associationByRepository = new Map(associations.map((association) => [
      association.repositoryId,
      association,
    ]));
    const analyses = await this.analyses.find({
      where: { id: In(analysisIds), status: 'completed' },
    });
    if (analyses.length !== analysisIds.length) {
      throw new BadRequestException('Every selected repository analysis must be completed.');
    }
    const resolved: Array<Record<string, unknown>> = [];
    for (const analysis of analyses) {
      const association = associationByRepository.get(analysis.repositoryId);
      if (!association || association.selectedCommitSha?.toLowerCase() !== analysis.commitSha.toLowerCase()) {
        throw new BadRequestException(
          'Each analysis must belong to a repository in this project and match its selected commit baseline.',
        );
      }
      const snapshot = await this.findReadySnapshot(analysis.snapshotId, analysis.repositoryId);
      if (!snapshot?.checkoutPath || !fs.existsSync(snapshot.checkoutPath)) {
        throw new BadRequestException('A selected repository snapshot is no longer available.');
      }
      this.assertStoragePath(snapshot.checkoutPath);
      if (!analysis.summary || !analysis.report) {
        throw new BadRequestException('A selected analysis does not contain a complete report.');
      }
      if (analysis.regressionStatus !== 'passed') {
        throw new BadRequestException(
          `Existing repository tests must pass for ${association.repository.fullName} before generating tasks (status: ${analysis.regressionStatus ?? 'not_run'}).`,
        );
      }
      resolved.push({
        repository_id: analysis.repositoryId,
        repository_name: association.repository.fullName,
        snapshot_id: snapshot.id,
        analysis_id: analysis.id,
        commit_sha: analysis.commitSha,
        repository_path: snapshot.checkoutPath,
        summary: analysis.summary,
        report: analysis.report,
        context_markdown: analysis.contextMarkdown ?? null,
      });
    }
    return resolved;
  }

  private async findReadySnapshot(snapshotId: string, repositoryId: string) {
    return this.snapshots
      .createQueryBuilder('snapshot')
      .addSelect('snapshot.checkoutPath')
      .where('snapshot.id = :snapshotId', { snapshotId })
      .andWhere('snapshot.repositoryId = :repositoryId', { repositoryId })
      .andWhere('snapshot.status = :status', { status: 'ready' })
      .getOne();
  }

  private validateSuggestionInput(input: SuggestTasksInput) {
    const llmConfigId = typeof input.llmConfigId === 'string' && input.llmConfigId.trim()
      ? input.llmConfigId.trim()
      : undefined;
    const rawProvider = input.provider;
    let provider: TaskProvider | undefined;
    if (
      rawProvider === 'openrouter'
      || rawProvider === 'ollama'
      || rawProvider === 'antigravity'
      || rawProvider === 'anthropic'
    ) {
      provider = rawProvider;
    } else if (!llmConfigId) {
      throw new BadRequestException('Choose an LLM configuration or provider for task generation.');
    }
    if (!Array.isArray(input.analysisIds) || input.analysisIds.length < 1 || input.analysisIds.length > 10) {
      throw new BadRequestException('Select between 1 and 10 completed repository analyses.');
    }
    const analysisIds = input.analysisIds.map((id) => this.requireString(id, 'Analysis IDs must be strings.'));
    if (new Set(analysisIds).size !== analysisIds.length) {
      throw new BadRequestException('Selected repository analyses must be unique.');
    }
    const category = input.category ?? 'feature';
    const difficulty = input.difficulty ?? 'medium';
    const count = input.count ?? 3;
    if (typeof category !== 'string' || !TASK_CATEGORIES.includes(category as typeof TASK_CATEGORIES[number])) {
      throw new BadRequestException('Choose a supported task category.');
    }
    if (typeof difficulty !== 'string' || !TASK_DIFFICULTIES.includes(difficulty as typeof TASK_DIFFICULTIES[number])) {
      throw new BadRequestException('Choose a supported task difficulty.');
    }
    if (!Number.isInteger(count) || Number(count) < 1 || Number(count) > 5) {
      throw new BadRequestException('Task suggestion count must be between 1 and 5.');
    }
    if (input.userIdea !== undefined && (typeof input.userIdea !== 'string' || input.userIdea.length > 1000)) {
      throw new BadRequestException('Task idea must be a string of at most 1000 characters.');
    }
    if (input.constraints !== undefined &&
      (!Array.isArray(input.constraints) || input.constraints.length > 10 ||
        input.constraints.some((item) => typeof item !== 'string' || item.length > 500))) {
      throw new BadRequestException('Constraints must be up to 10 strings, each at most 500 characters.');
    }
    const scopeFilter = input.scopeFilter === 'all' ? 'all' : 'core_library';
    const taskCategories = Array.isArray(input.taskCategories)
      ? input.taskCategories
        .filter((item): item is string => typeof item === 'string' && TASK_CATEGORIES.includes(item as typeof TASK_CATEGORIES[number]))
      : [];
    const verifyTasks = input.verifyTasks !== false;
    return {
      llmConfigId,
      provider,
      analysisIds,
      userIdea: typeof input.userIdea === 'string' ? input.userIdea.trim() : '',
      category,
      difficulty,
      constraints: (input.constraints as string[] | undefined)?.map((item) => item.trim()).filter(Boolean) ?? [],
      count: Number(count),
      scopeFilter,
      taskCategories,
      verifyTasks,
    };
  }

  private normalizeTask(candidate: Record<string, unknown>) {
    const title = this.requireString(candidate.title, 'Task title is required.').trim();
    const description = this.requireString(candidate.description, 'Task description is required.').trim();
    const category = this.requireString(candidate.category, 'Task category is required.');
    const difficulty = this.requireString(candidate.difficulty, 'Task difficulty is required.');
    if (title.length < 8 || title.length > 160 || description.length < 30 || description.length > 3000) {
      throw new BadRequestException('Task title or description is outside the allowed length.');
    }
    if (!TASK_CATEGORIES.includes(category as typeof TASK_CATEGORIES[number]) ||
      !TASK_DIFFICULTIES.includes(difficulty as typeof TASK_DIFFICULTIES[number])) {
      throw new BadRequestException('Task category or difficulty is invalid.');
    }
    const requirements = this.requireStringList(candidate.requirements, 'At least two requirements are required.', 2, 10);
    const acceptanceCriteria = this.requireStringList(
      candidate.acceptance_criteria ?? candidate.acceptanceCriteria,
      'At least two acceptance criteria are required.',
      2,
      10,
    );
    const constraints = this.requireStringList(candidate.constraints ?? [], 'Invalid constraints.', 0, 10);
    const affectedModules = this.requireStringList(
      candidate.affected_modules ?? candidate.affectedModules,
      'At least one affected module is required.',
      1,
      10,
    );
    const targetFiles = this.requireStringList(
      candidate.target_files ?? candidate.targetFiles ?? [],
      'Invalid target files.',
      0,
      20,
    );
    const evidence = Array.isArray(candidate.evidence) ? candidate.evidence : [];
    if (!evidence.length) {
      throw new BadRequestException('Task evidence is required.');
    }
    return {
      title,
      description,
      category,
      difficulty,
      requirements,
      acceptanceCriteria,
      constraints,
      affectedModules,
      targetFiles,
      evidence: evidence as Record<string, unknown>[],
    };
  }

  private requireStringList(value: unknown, message: string, min: number, max: number): string[] {
    if (!Array.isArray(value) || value.length < min || value.length > max ||
      value.some((item) => typeof item !== 'string' || !item.trim())) {
      throw new BadRequestException(message);
    }
    return value.map((item: string) => item.trim());
  }

  private requireString(value: unknown, message: string) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException(message);
    }
    return value;
  }

  private getBaselineManifest(contextManifest: Record<string, unknown>) {
    const repositories = contextManifest.repositories;
    if (!Array.isArray(repositories)) {
      throw new BadRequestException('The generated task has no repository baseline manifest.');
    }
    return repositories.map((item) => {
      const repository = item as Record<string, unknown>;
      return {
        repositoryId: repository.repository_id,
        snapshotId: repository.snapshot_id,
        analysisId: repository.analysis_id,
        commitSha: repository.commit_sha,
      };
    });
  }

  private versionContent(task: TaskEntity) {
    return {
      title: task.title,
      description: task.description,
      category: task.category,
      difficulty: task.difficulty,
      status: task.status,
      requirements: task.requirements,
      acceptanceCriteria: task.acceptanceCriteria,
      constraints: task.constraints,
      affectedModules: task.affectedModules,
      targetFiles: task.targetFiles ?? [],
      baselineManifest: task.baselineManifest,
      contextManifest: task.contextManifest,
      evidence: task.evidence,
    };
  }

  private toTask(task: TaskEntity) {
    return { ...task, version: task.currentVersion };
  }

  private async readProviderError(response: Response) {
    const raw = await response.text();
    try {
      const body = JSON.parse(raw) as { detail?: unknown };
      return typeof body.detail === 'string' ? body.detail : `AI service returned HTTP ${response.status}.`;
    } catch {
      return `AI service returned HTTP ${response.status}.`;
    }
  }

  private async requireProject(projectId: string) {
    const project = await this.projects.findOneBy({ id: projectId });
    if (!project) {
      throw new NotFoundException('Project was not found.');
    }
    return project;
  }

  private assertStoragePath(checkoutPath: string) {
    const resolved = path.resolve(checkoutPath);
    const relative = path.relative(this.storagePath, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new BadRequestException('Selected snapshot is outside the configured artifact storage root.');
    }
  }
}
