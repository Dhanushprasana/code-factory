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
import { InjectQueue } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import * as fs from 'fs';
import * as path from 'path';
import { In, Repository } from 'typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { request as undiciRequest } from 'undici';
import { suggestBuildAndTestCommands } from '../common/build-test-commands';
import { RepositoryAnalysisEntity } from './entities/repository-analysis.entity';
import { RepositoryEntity } from '../repositories/entities/repository.entity';
import { RepositorySnapshotEntity } from '../repositories/entities/repository-snapshot.entity';
import { AnalyzedChunkInput, AnalyzedGraphInput, VectorContextService } from './vector-context.service';
import { LlmConfigsService, ResolvedLlmConfig } from '../llm-configs/llm-configs.service';

interface AnalysisServiceResponse {
  operation_id: string;
  status: string;
  summary: Record<string, unknown>;
  report: Record<string, unknown>;
  chunks?: AnalyzedChunkInput[];
  warnings: string[];
}

const AI_FEATURE_REQUEST_TIMEOUT_MS = 330_000;

@Injectable()
export class AnalysisService {
  private readonly logger = new Logger(AnalysisService.name);
  private readonly storagePath = process.env.ARTIFACT_STORAGE_PATH
    ? path.resolve(__dirname, '../../../../', process.env.ARTIFACT_STORAGE_PATH)
    : path.resolve(__dirname, '../../../../storage');

  constructor(
    @InjectQueue('repository-analysis')
    private readonly analysisQueue: Queue,
    private readonly config: ConfigService,
    @InjectRepository(RepositoryAnalysisEntity)
    private readonly analyses: Repository<RepositoryAnalysisEntity>,
    @InjectRepository(RepositoryEntity)
    private readonly repositories: Repository<RepositoryEntity>,
    @InjectRepository(RepositorySnapshotEntity)
    private readonly snapshots: Repository<RepositorySnapshotEntity>,
    @Optional()
    private readonly vectorContext?: VectorContextService,
    @Optional()
    private readonly llmConfigs?: LlmConfigsService,
  ) {}

  async startAnalysis(
    repositoryId: string,
    input: { commitSha?: unknown; llmConfigId?: unknown } | null = {},
  ) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BadRequestException('Analysis request body must be an object.');
    }
    const repository = await this.repositories.findOneBy({ id: repositoryId });
    if (!repository) {
      throw new NotFoundException('Repository was not found.');
    }

    if (input.commitSha !== undefined && typeof input.commitSha !== 'string') {
      throw new BadRequestException('Commit must be a hexadecimal Git SHA.');
    }
    const requestedSha = typeof input.commitSha === 'string' ? input.commitSha.trim() : '';
    if (requestedSha && !/^[a-f0-9]{7,40}$/i.test(requestedSha)) {
      throw new BadRequestException('Commit must be a hexadecimal Git SHA.');
    }
    const snapshot = await this.findReadySnapshot(repositoryId, requestedSha);
    if (!snapshot) {
      throw new BadRequestException(
        'Clone a ready snapshot for this repository and commit before starting analysis.',
      );
    }
    if (!snapshot.checkoutPath || !fs.existsSync(snapshot.checkoutPath)) {
      throw new BadRequestException('The ready snapshot checkout is no longer available.');
    }

    const active = await this.analyses.findOne({
      where: { snapshotId: snapshot.id, status: In(['queued', 'running']) },
      order: { createdAt: 'DESC' },
    });
    if (active) {
      return this.toAnalysisSummary(active);
    }

    const analysis = await this.analyses.save(
      this.analyses.create({
        repositoryId,
        snapshotId: snapshot.id,
        commitSha: snapshot.commitSha,
        status: 'queued',
        analyzerVersion: '0.1.1',
        warnings: [],
      }),
    );
    const requestedLlmConfigId = typeof input.llmConfigId === 'string' && input.llmConfigId.trim()
      ? input.llmConfigId.trim()
      : undefined;
    if (input.llmConfigId !== undefined && input.llmConfigId !== null && typeof input.llmConfigId !== 'string') {
      throw new BadRequestException('llmConfigId must be a string.');
    }
    if (requestedLlmConfigId && this.llmConfigs) {
      await this.llmConfigs.resolveById(requestedLlmConfigId);
    }

    try {
      await this.analysisQueue.add(
        'analyze',
        { analysisId: analysis.id, ...(requestedLlmConfigId ? { llmConfigId: requestedLlmConfigId } : {}) },
        { jobId: analysis.id, attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
      );
    } catch (error) {
      analysis.status = 'failed';
      analysis.errorMessage = this.errorMessage(error);
      await this.analyses.save(analysis);
      this.logger.error(
        `Could not enqueue analysis ${analysis.id}.`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new ServiceUnavailableException(
        'Repository analysis could not be queued. Check the Redis connection and try again.',
      );
    }
    return this.toAnalysisSummary(analysis);
  }

  async listForRepository(repositoryId: string) {
    const repository = await this.repositories.findOneBy({ id: repositoryId });
    if (!repository) {
      throw new NotFoundException('Repository was not found.');
    }
    const analyses = await this.analyses.find({
      where: { repositoryId },
      order: { createdAt: 'DESC' },
      take: 100,
    });
    return analyses.map((analysis) => this.toAnalysisSummary(analysis));
  }

  async getAnalysis(analysisId: string) {
    const analysis = await this.findAnalysis(analysisId);
    const repository = await this.repositories.findOneBy({ id: analysis.repositoryId });
    return {
      ...this.toAnalysisSummary(analysis),
      repository: repository
        ? {
          fullName: repository.fullName,
          cloneUrl: repository.cloneUrl,
          provider: repository.provider,
        }
        : undefined,
      summary: analysis.summary,
      report: analysis.report,
      warnings: analysis.warnings,
      errorMessage: analysis.errorMessage,
      regressionStatus: analysis.regressionStatus ?? 'pending',
      regressionResults: analysis.regressionResults ?? null,
      regressionError: analysis.regressionError ?? null,
      updatedAt: analysis.updatedAt,
    };
  }

  async getSummary(analysisId: string) {
    const analysis = await this.findAnalysis(analysisId);
    if (analysis.status !== 'completed' || !analysis.summary) {
      throw new BadRequestException('The analysis summary is not available yet.');
    }
    return { analysisId, summary: analysis.summary, warnings: analysis.warnings };
  }

  async getGraph(analysisId: string) {
    const analysis = await this.findAnalysis(analysisId);
    if (analysis.status !== 'completed' || !analysis.report) {
      throw new BadRequestException('The analysis graph is not available yet.');
    }
    const graph = analysis.report.graph;
    return { analysisId, graph: graph ?? { nodes: [], edges: [] } };
  }

  async processAnalysis(analysisId: string, llmConfigId?: string): Promise<void> {
    const analysis = await this.findAnalysis(analysisId);
    if (analysis.status === 'completed') {
      return;
    }
    analysis.status = 'running';
    analysis.errorMessage = null;
    await this.analyses.save(analysis);

    try {
      const snapshot = await this.snapshots
        .createQueryBuilder('snapshot')
        .addSelect('snapshot.checkoutPath')
        .where('snapshot.id = :snapshotId', { snapshotId: analysis.snapshotId })
        .andWhere('snapshot.repositoryId = :repositoryId', {
          repositoryId: analysis.repositoryId,
        })
        .andWhere('snapshot.status = :status', { status: 'ready' })
        .getOne();
      if (!snapshot?.checkoutPath || !fs.existsSync(snapshot.checkoutPath)) {
        throw new Error('The ready repository snapshot checkout is unavailable.');
      }
      this.assertStoragePath(snapshot.checkoutPath);
      const repository = await this.repositories.findOneBy({ id: analysis.repositoryId });
      if (!repository) {
        throw new Error('The analyzed repository record no longer exists.');
      }

      const serviceUrl = this.config.get<string>('AI_SERVICE_URL', 'http://localhost:8000')
        .replace(/\/+$/, '');
      const response = await fetch(`${serviceUrl}/api/v1/analyze`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operation_id: analysis.id,
          repository_id: repository.id,
          snapshot_id: snapshot.id,
          commit_sha: analysis.commitSha,
          repository_path: snapshot.checkoutPath,
          ecosystem: this.inferEcosystem(snapshot.checkoutPath),
        }),
        signal: AbortSignal.timeout(10 * 60 * 1000),
      });
      if (!response.ok) {
        const detail = await response.text();
        throw new Error(
          `AI service returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 500)}` : ''}.`,
        );
      }
      const result = await response.json() as AnalysisServiceResponse;
      if (
        result.status !== 'completed'
        || !result.summary
        || typeof result.summary !== 'object'
        || !result.report
        || typeof result.report !== 'object'
      ) {
        throw new Error('AI service returned an invalid or incomplete analysis response.');
      }
      analysis.summary = {
        ...result.summary,
        ...(llmConfigId ? { requested_llm_config_id: llmConfigId } : {}),
      };
      analysis.report = result.report;
      analysis.warnings = Array.isArray(result.warnings) ? result.warnings : [];
      analysis.errorMessage = null;
      await this.analyses.save(analysis);
      if (this.vectorContext) {
        try {
          await this.vectorContext.persistAnalysisContext({
            repositoryId: repository.id,
            snapshotId: snapshot.id,
            commitSha: analysis.commitSha,
            chunks: result.chunks,
            graph: result.report.graph as AnalyzedGraphInput | undefined,
          });
          if (this.llmConfigs) {
            const selectedLlm = llmConfigId
              ? await this.llmConfigs.resolveById(llmConfigId)
              : await this.llmConfigs.getSelectedResolved();
            if (selectedLlm.provider === 'ollama' || Boolean(selectedLlm.apiKey)) {
              try {
                await this.extractFeaturesWithLlm(analysis.id, {
                  llmConfigId: selectedLlm.id,
                  provider: selectedLlm.provider,
                  allowWhileRunning: true,
                });
              } catch (featureError) {
                const msg = featureError instanceof Error ? featureError.message : String(featureError);
                analysis.warnings = [...analysis.warnings, `AI feature descriptions could not be generated: ${msg}`];
                this.logger.warn(
                  `Could not run automatic LLM feature extraction for analysis ${analysis.id}: ${msg}`,
                );
              }
            }
          } else {
            const hasOpenRouter = Boolean(this.config.get<string>('OPENROUTER_API_KEY')?.trim());
            const hasAntigravity = Boolean(
              this.config.get<string>('ANTIGRAVITY_API_KEY')?.trim()
              || this.config.get<string>('GEMINI_API_KEY')?.trim(),
            );
            const configuredProvider = this.config.get<string>('ANALYSIS_FEATURE_PROVIDER')?.trim();
            if (
              hasOpenRouter
              || hasAntigravity
              || configuredProvider === 'openrouter'
              || configuredProvider === 'ollama'
              || configuredProvider === 'antigravity'
            ) {
              try {
                const autoProvider = configuredProvider === 'ollama'
                  ? 'ollama'
                  : configuredProvider === 'antigravity' || (!hasOpenRouter && hasAntigravity)
                    ? 'antigravity'
                    : 'openrouter';
                await this.extractFeaturesWithLlm(analysis.id, {
                  provider: autoProvider,
                  allowWhileRunning: true,
                });
              } catch (featureError) {
                const msg = featureError instanceof Error ? featureError.message : String(featureError);
                analysis.warnings = [...analysis.warnings, `AI feature descriptions could not be generated: ${msg}`];
                this.logger.warn(
                  `Could not run automatic LLM feature extraction for analysis ${analysis.id}: ${msg}`,
                );
              }
            }
          }
        } catch (vectorError) {
          this.logger.warn(
            `Could not persist vector/graph context for snapshot ${snapshot.id}: ${
              vectorError instanceof Error ? vectorError.message : String(vectorError)
            }`,
          );
        }
      }

      await this.analyses.update(
        { id: analysis.id },
        { status: 'completed', errorMessage: null, warnings: analysis.warnings },
      );

      try {
        await this.analysisQueue.add(
          'generate-context',
          { analysisId: analysis.id },
          { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
        );
        await this.analyses.update({ id: analysis.id }, { contextStatus: 'running' });
      } catch (queueErr) {
        this.logger.warn(`Could not auto-enqueue context generation: ${this.errorMessage(queueErr)}`);
      }

      try {
        await this.analysisQueue.add(
          'run-regression',
          { analysisId: analysis.id },
          { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
        );
        await this.analyses.update({ id: analysis.id }, { regressionStatus: 'queued', regressionError: null });
      } catch (queueErr) {
        this.logger.warn(`Could not auto-enqueue regression tests: ${this.errorMessage(queueErr)}`);
      }
    } catch (error) {
      analysis.status = 'failed';
      analysis.errorMessage = this.errorMessage(error);
      await this.analyses.save(analysis);
      this.logger.error(
        `Repository analysis ${analysis.id} failed: ${analysis.errorMessage}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw error;
    }
  }

  async extractFeaturesWithLlm(
    analysisId: string,
    input: { provider?: unknown; llmConfigId?: unknown; allowWhileRunning?: boolean } | null = {},
  ) {
    const analysis = await this.findAnalysis(analysisId);
    const validStatus = analysis.status === 'completed'
      || (input?.allowWhileRunning && analysis.status === 'running');
    if (!validStatus || !analysis.summary || !analysis.report) {
      throw new BadRequestException('Repository analysis must be completed before extracting AI features.');
    }
    if (!this.vectorContext) {
      throw new ServiceUnavailableException('Vector context storage is not available.');
    }
    const requestedLlmConfigId = typeof input?.llmConfigId === 'string' && input.llmConfigId.trim()
      ? input.llmConfigId.trim()
      : undefined;
    const requestedProvider = input?.provider;
    let resolvedLlm: ResolvedLlmConfig | null = null;
    let provider: 'openrouter' | 'ollama' | 'antigravity';
    if (requestedLlmConfigId && this.llmConfigs) {
      resolvedLlm = await this.llmConfigs.resolveById(requestedLlmConfigId);
      provider = resolvedLlm.provider;
    } else if (requestedProvider === 'openrouter' || requestedProvider === 'ollama' || requestedProvider === 'antigravity') {
      provider = requestedProvider;
      if (this.llmConfigs) {
        resolvedLlm = this.llmConfigs.resolveFromEnv(provider);
      }
    } else if (requestedProvider !== undefined) {
      throw new BadRequestException('Provider must be openrouter, antigravity, or ollama.');
    } else if (this.llmConfigs) {
      resolvedLlm = await this.llmConfigs.getSelectedResolved();
      provider = resolvedLlm.provider;
    } else {
      const configuredProvider = this.config.get<string>('ANALYSIS_FEATURE_PROVIDER')?.trim();
      if (configuredProvider === 'ollama' || configuredProvider === 'antigravity') {
        provider = configuredProvider;
      } else if (!configuredProvider || configuredProvider === 'openrouter') {
        provider = 'openrouter';
      } else {
        throw new ServiceUnavailableException(
          'ANALYSIS_FEATURE_PROVIDER must be configured as openrouter, antigravity, or ollama.',
        );
      }
    }

    const repository = await this.repositories.findOneBy({ id: analysis.repositoryId });
    const overviewChunks = await this.vectorContext.retrieveSnapshotOverviewChunks(analysis.snapshotId, 140);
    const vectorChunks = overviewChunks.length
      ? overviewChunks
      : (await this.vectorContext.retrieveSemanticChunks({
        snapshotIds: [analysis.snapshotId],
        queryText: 'repository overview core features public API modules commands schemas serialization validation',
        limit: 80,
      }))[analysis.snapshotId] ?? [];
    if (!vectorChunks.length) {
      throw new BadRequestException(
        'No vector code chunks are stored for this snapshot yet. Re-run repository analysis first.',
      );
    }

    const reportSymbols = Array.isArray(analysis.report.symbols) ? analysis.report.symbols : [];
    const nonCorePattern = /(^|\/)(bench|benchmarks|typia-case|website|apps\/docs|examples|fixtures)(\/|$)|(\.test\.|\.spec\.|__tests__)/i;
    const publicApiSymbols = Array.from(new Set(
      reportSymbols
        .filter((sym): sym is Record<string, unknown> => (
          typeof sym === 'object' && sym !== null && typeof sym.file_path === 'string' && !nonCorePattern.test(sym.file_path)
        ))
        .sort((a, b) => Number(Boolean(b.exported)) - Number(Boolean(a.exported)))
        .map((sym) => String(sym.name ?? '').trim())
        .filter((name) => name.length > 1),
    )).slice(0, 250);
    const summaryWithApis = {
      ...analysis.summary,
      public_api_symbols: publicApiSymbols,
    };

    const serviceUrl = this.config.get<string>('AI_SERVICE_URL', 'http://localhost:8000')
      .replace(/\/+$/, '');
    const featureHeaders: Record<string, string> = { 'content-type': 'application/json' };
    const openRouterApiKey = this.config.get<string>('OPENROUTER_API_KEY')?.trim();
    const antigravityApiKey = (
      this.config.get<string>('ANTIGRAVITY_API_KEY')
      || this.config.get<string>('GEMINI_API_KEY')
    )?.trim();
    const effectiveApiKey = resolvedLlm?.apiKey
      ?? (provider === 'openrouter' ? openRouterApiKey : provider === 'antigravity' ? antigravityApiKey : undefined);
    if (provider !== 'ollama' && effectiveApiKey) {
      featureHeaders.authorization = `Bearer ${effectiveApiKey}`;
    }
    let response: Response;
    try {
      response = await fetch(`${serviceUrl}/api/v1/analysis/features`, {
        method: 'POST',
        headers: featureHeaders,
        body: JSON.stringify({
          repository_id: analysis.repositoryId,
          snapshot_id: analysis.snapshotId,
          commit_sha: analysis.commitSha,
          repository_name: repository?.fullName ?? analysis.repositoryId,
          provider,
          ...(resolvedLlm?.model ? { model: resolvedLlm.model } : {}),
          ...(resolvedLlm?.baseUrl ? { base_url: resolvedLlm.baseUrl } : {}),
          summary: summaryWithApis,
          vector_chunks: vectorChunks,
        }),
        signal: AbortSignal.timeout(AI_FEATURE_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (
        typeof error === 'object'
        && error !== null
        && 'name' in error
        && ['TimeoutError', 'AbortError'].includes(String(error.name))
      ) {
        throw new GatewayTimeoutException(
          'AI feature extraction timed out. The provider may be busy; retry the request.',
        );
      }
      throw new ServiceUnavailableException(
        'Could not reach the AI service for feature extraction. Check AI_SERVICE_URL and try again.',
      );
    }
    if (!response.ok) {
      const detail = await response.text();
      throw new BadGatewayException(
        `AI service returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 400)}` : ''}.`,
      );
    }
    const payload = await response.json() as {
      repository_overview?: string;
      features?: Array<Record<string, unknown>>;
      provider?: string;
      model?: string;
    };

    let featureInventory: Array<Record<string, unknown>> = [];
    try {
      const invResponse = await fetch(`${serviceUrl}/api/v1/analysis/inventory`, {
        method: 'POST',
        headers: featureHeaders,
        body: JSON.stringify({
          repository_id: analysis.repositoryId,
          snapshot_id: analysis.snapshotId,
          commit_sha: analysis.commitSha,
          repository_name: repository?.fullName ?? analysis.repositoryId,
          provider,
          ...(resolvedLlm?.model ? { model: resolvedLlm.model } : {}),
          ...(resolvedLlm?.baseUrl ? { base_url: resolvedLlm.baseUrl } : {}),
          summary: summaryWithApis,
          vector_chunks: vectorChunks,
        }),
        signal: AbortSignal.timeout(120_000),
      });
      if (invResponse.ok) {
        const invPayload = await invResponse.json() as { inventory?: Array<Record<string, unknown>> };
        featureInventory = Array.isArray(invPayload.inventory) ? invPayload.inventory : [];
      }
    } catch (invError) {
      this.logger.warn(
        `Could not extract feature inventory for analysis ${analysisId}: ${
          invError instanceof Error ? invError.message : String(invError)
        }`,
      );
    }

    const nextSummary = {
      ...analysis.summary,
      ai_repository_overview: payload.repository_overview,
      ai_existing_features: payload.features ?? [],
      ai_feature_inventory: featureInventory,
      ai_features_provider: payload.provider ?? provider,
      ai_features_model: payload.model ?? null,
      ai_features_llm_config_id: resolvedLlm?.id ?? null,
    };
    const nextReport = {
      ...analysis.report,
      ai_repository_overview: payload.repository_overview,
      ai_existing_features: payload.features ?? [],
      ai_feature_inventory: featureInventory,
    };
    analysis.summary = nextSummary;
    analysis.report = nextReport;
    return this.analyses.save(analysis);
  }

  private async findReadySnapshot(repositoryId: string, commitSha?: string) {
    const query = this.snapshots
      .createQueryBuilder('snapshot')
      .addSelect('snapshot.checkoutPath')
      .where('snapshot.repositoryId = :repositoryId', { repositoryId })
      .andWhere('snapshot.status = :status', { status: 'ready' });
    if (commitSha) {
      query.andWhere('LOWER(snapshot.commitSha) = LOWER(:commitSha)', { commitSha });
    }
    return query.orderBy('snapshot.capturedAt', 'DESC').getOne();
  }

  async startRegressionTests(analysisId: string) {
    const analysis = await this.findAnalysis(analysisId);
    if (analysis.status !== 'completed') {
      throw new BadRequestException('Complete repository analysis before running regression tests.');
    }
    if (analysis.regressionStatus === 'queued' || analysis.regressionStatus === 'running') {
      return this.toAnalysisSummary(analysis);
    }
    analysis.regressionStatus = 'queued';
    analysis.regressionError = null;
    await this.analyses.save(analysis);

    try {
      await this.analysisQueue.add(
        'run-regression',
        { analysisId: analysis.id },
        { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
      );
    } catch (error) {
      analysis.regressionStatus = 'failed';
      analysis.regressionError = this.errorMessage(error);
      await this.analyses.save(analysis);
      this.logger.error(
        `Could not enqueue regression tests for analysis ${analysis.id}.`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new ServiceUnavailableException('Regression test job could not be queued. Check Redis.');
    }

    return this.toAnalysisSummary(analysis);
  }

  async getRegressionLogs(analysisId: string) {
    const analysis = await this.findAnalysis(analysisId);
    const runnerUrl = this.config.get<string>('VALIDATION_RUNNER_URL');
    const runnerToken = this.config.get<string>('VALIDATION_RUNNER_TOKEN');
    if (!runnerUrl || !runnerToken) {
      return { analysisId, status: analysis.regressionStatus ?? 'pending', logs: '' };
    }
    try {
      const response = await undiciRequest(`${runnerUrl.replace(/\/+$/, '')}/execute/${analysisId}/logs`, {
        method: 'GET',
        headers: { authorization: `Bearer ${runnerToken}` },
        headersTimeout: 10_000,
        bodyTimeout: 10_000,
      });
      if (response.statusCode >= 200 && response.statusCode < 300) {
        const body = await response.body.json() as { logs?: string };
        return {
          analysisId,
          status: analysis.regressionStatus ?? 'pending',
          logs: typeof body.logs === 'string' ? body.logs : '',
        };
      }
    } catch {
      // Runner may be restarting or log not yet initialized.
    }
    return { analysisId, status: analysis.regressionStatus ?? 'pending', logs: '' };
  }

  async getTestCases(analysisId: string) {
    const analysis = await this.findAnalysis(analysisId);
    const report = (analysis.report ?? {}) as { tests?: { files?: unknown } };
    const testFiles = Array.isArray(report.tests?.files)
      ? report.tests.files.filter((item): item is string => typeof item === 'string')
      : [];

    const snapshot = await this.snapshots
      .createQueryBuilder('snapshot')
      .addSelect('snapshot.checkoutPath')
      .where('snapshot.id = :snapshotId', { snapshotId: analysis.snapshotId })
      .andWhere('snapshot.repositoryId = :repositoryId', { repositoryId: analysis.repositoryId })
      .getOne();

    if (!snapshot?.checkoutPath || !fs.existsSync(snapshot.checkoutPath)) {
      return { analysisId, regressionStatus: analysis.regressionStatus ?? 'pending', testCases: [] };
    }
    this.assertStoragePath(snapshot.checkoutPath);

    const parsedRunnerCases = Array.isArray((analysis.regressionResults as Record<string, unknown> | null)?.test_cases)
      ? ((analysis.regressionResults as Record<string, unknown>).test_cases as Array<{ name: string; status: 'passed' | 'failed' | 'skipped' }>)
      : [];

    const testCases = this.extractSnapshotTestCases(
      snapshot.checkoutPath,
      testFiles,
      parsedRunnerCases,
      analysis.regressionStatus ?? 'pending',
    );
    return {
      analysisId,
      regressionStatus: analysis.regressionStatus ?? 'pending',
      testCases,
    };
  }

  private extractSnapshotTestCases(
    checkoutPath: string,
    testFiles: string[],
    runnerCases: Array<{ name: string; status: 'passed' | 'failed' | 'skipped' }>,
    regressionStatus: string,
  ) {
    const byTitle = new Map<string, 'passed' | 'failed' | 'skipped'>();
    const byFile = new Map<string, 'passed' | 'failed' | 'skipped'>();
    for (const rc of runnerCases) {
      const normalized = rc.name
        .replace(/^(?:[^\s]+\s+)?TS\s+/, '')
        .replace(/\s+\(\d+\s+tests?\).*$/, '')
        .trim();
      byTitle.set(rc.name.toLowerCase(), rc.status);
      byTitle.set(normalized.toLowerCase(), rc.status);
      const filePart = normalized.split('::')[0].split(/\s+>\s+/)[0].trim();
      if (filePart.includes('/') || filePart.includes('.')) {
        byFile.set(filePart, rc.status);
      }
    }

    const resolveStatus = (filePath: string, title: string): 'passed' | 'failed' | 'skipped' | 'not_run' => {
      const exact = byTitle.get(title.toLowerCase()) ?? byTitle.get(`${filePath}::${title}`.toLowerCase());
      if (exact) return exact;
      for (const [fileKey, status] of byFile.entries()) {
        if (filePath === fileKey || filePath.endsWith(`/${fileKey}`) || filePath.endsWith(fileKey)) {
          return status;
        }
      }
      if (regressionStatus === 'passed') return 'passed';
      if (regressionStatus === 'failed') return 'failed';
      return 'not_run';
    };

    const extracted: Array<{
      id: string;
      title: string;
      description: string;
      filePath: string;
      line: number;
      code: string;
      result: 'passed' | 'failed' | 'skipped' | 'not_run';
    }> = [];

    const jsTestPattern = /^\s*(?:it|test)(?:\.(?:only|skip|todo|concurrent|each(?:\([^)]*\))?))?\s*\(\s*(['"`])((?:\\.|(?!\1).)+)\1/;
    const pyTestPattern = /^\s*(?:async\s+)?def\s+(test_[A-Za-z0-9_]+)\s*\(/;
    const goTestPattern = /^\s*func\s+(Test[A-Za-z0-9_]+)\s*\(/;

    for (const relPath of testFiles.slice(0, 400)) {
      const fullPath = path.resolve(checkoutPath, relPath);
      if (!fullPath.startsWith(path.resolve(checkoutPath)) || !fs.existsSync(fullPath)) {
        continue;
      }
      let lines: string[];
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile() || stat.size > 512_000) continue;
        lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
      } catch {
        continue;
      }

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let title: string | null = null;
        if (/\.(?:test|spec)\.[jt]sx?$|_test\.[jt]sx?$/.test(relPath) || /\.(?:[jt]sx?)$/.test(relPath)) {
          const m = line.match(jsTestPattern);
          if (m) title = m[2];
        } else if (relPath.endsWith('.py')) {
          const m = line.match(pyTestPattern);
          if (m) title = m[1];
        } else if (relPath.endsWith('.go')) {
          const m = line.match(goTestPattern);
          if (m) title = m[1];
        }
        if (!title) continue;

        const snippetEnd = Math.min(lines.length, i + 25);
        const codeLines: string[] = [lines[i]];
        let braceBalance = (lines[i].match(/\{/g)?.length ?? 0) - (lines[i].match(/\}/g)?.length ?? 0);
        for (let j = i + 1; j < snippetEnd; j++) {
          const next = lines[j];
          if (j > i + 1 && (jsTestPattern.test(next) || pyTestPattern.test(next) || goTestPattern.test(next))) {
            break;
          }
          codeLines.push(next);
          if (!relPath.endsWith('.py')) {
            braceBalance += (next.match(/\{/g)?.length ?? 0) - (next.match(/\}/g)?.length ?? 0);
            if (braceBalance <= 0 && j > i) {
              break;
            }
          }
        }

        extracted.push({
          id: `${relPath}:${i + 1}`,
          title,
          description: `${title} (${relPath}:${i + 1})`,
          filePath: relPath,
          line: i + 1,
          code: codeLines.join('\n'),
          result: resolveStatus(relPath, title),
        });
        if (extracted.length >= 2000) {
          return extracted;
        }
      }
    }
    return extracted;
  }

  async processRegressionTests(analysisId: string): Promise<void> {
    const analysis = await this.findAnalysis(analysisId);
    analysis.regressionStatus = 'running';
    analysis.regressionError = null;
    await this.analyses.save(analysis);

    const requestedAt = new Date().toISOString();
    try {
      const snapshot = await this.snapshots
        .createQueryBuilder('snapshot')
        .addSelect('snapshot.checkoutPath')
        .where('snapshot.id = :snapshotId', { snapshotId: analysis.snapshotId })
        .andWhere('snapshot.repositoryId = :repositoryId', { repositoryId: analysis.repositoryId })
        .andWhere('snapshot.status = :status', { status: 'ready' })
        .getOne();
      if (!snapshot?.checkoutPath || !fs.existsSync(snapshot.checkoutPath)) {
        throw new Error('The ready repository snapshot checkout is unavailable.');
      }
      this.assertStoragePath(snapshot.checkoutPath);

      const runnerUrl = this.config.get<string>('VALIDATION_RUNNER_URL');
      const runnerToken = this.config.get<string>('VALIDATION_RUNNER_TOKEN');
      if (!runnerUrl || !runnerToken) {
        throw new Error('Automatic validation is not configured. Set VALIDATION_RUNNER_URL and VALIDATION_RUNNER_TOKEN.');
      }

      const detected = suggestBuildAndTestCommands(snapshot.checkoutPath);
      if (detected.testArgs.length === 0) {
        analysis.regressionStatus = 'not_configured';
        analysis.regressionError = 'No test runner or test commands were detected in this repository snapshot.';
        analysis.regressionResults = {
          status: 'not_configured',
          requested_at: requestedAt,
          completed_at: new Date().toISOString(),
          repositories: [],
        };
        await this.analyses.save(analysis);
        return;
      }

      const response = await undiciRequest(`${runnerUrl.replace(/\/+$/, '')}/execute`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${runnerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          reference_id: analysis.id,
          allow_network: this.config.get<string>('REFERENCE_VALIDATION_ALLOW_NETWORK') === 'true',
          repositories: [
            {
              repository_id: analysis.repositoryId,
              source_path: snapshot.checkoutPath,
              setup_commands: detected.setup.map((args) => ({ args })),
              build_commands: detected.buildArgs.map((args) => ({ args })),
              test_commands: detected.testArgs.map((args) => ({ args: this.toVerboseTestArgs(args) })),
            },
          ],
        }),
        headersTimeout: 1_800_000,
        bodyTimeout: 1_800_000,
      });

      const result = await response.body.json() as Record<string, unknown>;
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error(typeof result.detail === 'string'
          ? result.detail
          : `Validation runner returned HTTP ${response.statusCode}.`);
      }

      const repositories = Array.isArray(result.repositories)
        ? result.repositories as Array<Record<string, unknown>>
        : [];
      const firstRepo = repositories[0];
      const passed = result.status === 'passed';
      const testCases = this.parseRegressionTestCases(repositories);
      analysis.regressionStatus = passed ? 'passed' : 'failed';
      analysis.regressionError = passed ? null : 'One or more regression test or build commands failed.';
      analysis.regressionResults = {
        run_id: result.run_id ?? null,
        status: result.status ?? (passed ? 'passed' : 'failed'),
        requested_at: requestedAt,
        completed_at: new Date().toISOString(),
        environment: firstRepo?.environment ?? null,
        network_policy: result.network_policy ?? null,
        test_cases: testCases,
        repositories,
      };
      await this.analyses.save(analysis);
    } catch (error) {
      analysis.regressionStatus = 'failed';
      analysis.regressionError = this.errorMessage(error);
      analysis.regressionResults = {
        status: 'failed',
        requested_at: requestedAt,
        completed_at: new Date().toISOString(),
        error: analysis.regressionError,
        repositories: [],
      };
      await this.analyses.save(analysis);
      this.logger.warn(`Regression tests for analysis ${analysis.id} failed: ${analysis.regressionError}`);
    }
  }

  private toVerboseTestArgs(args: string[]): string[] {
    const joined = args.join(' ');
    if (args[0] === 'nub' && args[1] === 'run' && args[2] === 'test' && !joined.includes('--reporter')) {
      return [...args, '--', '--reporter=verbose'];
    }
    if (args.includes('vitest') && !joined.includes('--reporter')) {
      return [...args, '--reporter=verbose'];
    }
    if (args.includes('jest') && !args.includes('--verbose')) {
      return [...args, '--verbose'];
    }
    if (args.includes('pytest') && !args.includes('-v') && !args.includes('--verbose')) {
      return [...args, '-v'];
    }
    if (args[0] === 'go' && args[1] === 'test' && !args.includes('-v')) {
      return [...args, '-v'];
    }
    return args;
  }

  private parseRegressionTestCases(
    repositories: Array<Record<string, unknown>>,
  ): Array<{ name: string; status: 'passed' | 'failed' | 'skipped' }> {
    const cases: Array<{ name: string; status: 'passed' | 'failed' | 'skipped' }> = [];
    const seen = new Set<string>();
    const stripAnsi = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');
    const pushCase = (name: string, status: 'passed' | 'failed' | 'skipped') => {
      const cleaned = name.trim();
      if (!cleaned || seen.has(`${status}:${cleaned}`)) return;
      seen.add(`${status}:${cleaned}`);
      cases.push({ name: cleaned, status });
    };

    for (const repo of repositories) {
      const tests = Array.isArray(repo.tests) ? repo.tests as Array<Record<string, unknown>> : [];
      for (const cmd of tests) {
        const raw = stripAnsi(`${typeof cmd.stdout === 'string' ? cmd.stdout : ''}\n${typeof cmd.stderr === 'string' ? cmd.stderr : ''}`);
        for (const rawLine of raw.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          // Vitest / Jest: ✓ test name (12ms) | × test name | ↓ skipped
          const vitestMatch = line.match(/^([✓✔×✕❯↓-])\s+(.+?)(?:\s+\(\d+\s*ms\))?$/);
          if (vitestMatch) {
            const symbol = vitestMatch[1];
            const status = symbol === '✓' || symbol === '✔'
              ? 'passed'
              : symbol === '×' || symbol === '✕'
                ? 'failed'
                : 'skipped';
            pushCase(vitestMatch[2], status);
            continue;
          }
          // Pytest -v: tests/test_foo.py::test_bar PASSED/FAILED/SKIPPED/XFAIL
          const pytestMatch = line.match(/^([^\s]+::[^\s]+)\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b/);
          if (pytestMatch) {
            const state = pytestMatch[2];
            pushCase(
              pytestMatch[1],
              state === 'PASSED' || state === 'XPASS' ? 'passed' : state === 'SKIPPED' || state === 'XFAIL' ? 'skipped' : 'failed',
            );
            continue;
          }
          // Go test -v: --- PASS: TestFoo (0.00s)
          const goMatch = line.match(/^---\s+(PASS|FAIL|SKIP):\s+([^\s]+)/);
          if (goMatch) {
            pushCase(goMatch[2], goMatch[1] === 'PASS' ? 'passed' : goMatch[1] === 'SKIP' ? 'skipped' : 'failed');
            continue;
          }
          // CTest: 1/2 Test #1: jsoncpp_test ... Passed
          const ctestMatch = line.match(/Test\s+#\d+:\s+([^\s.]+).*?\b(Passed|Failed|Skipped)\b/i);
          if (ctestMatch) {
            const state = ctestMatch[2].toLowerCase();
            pushCase(ctestMatch[1], state === 'passed' ? 'passed' : state === 'skipped' ? 'skipped' : 'failed');
          }
        }
      }
    }
    return cases.slice(0, 2000);
  }

  private async findAnalysis(analysisId: string) {
    const analysis = await this.analyses.findOneBy({ id: analysisId });
    if (!analysis) {
      throw new NotFoundException('Repository analysis was not found.');
    }
    return analysis;
  }

  async startContextGeneration(analysisId: string) {
    const analysis = await this.findAnalysis(analysisId);
    if (analysis.status !== 'completed' || !analysis.summary) {
      throw new BadRequestException('Complete repository analysis before generating context.');
    }
    analysis.contextStatus = 'running';
    analysis.contextError = null;
    await this.analyses.save(analysis);

    try {
      await this.analysisQueue.add(
        'generate-context',
        { analysisId: analysis.id },
        { attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
      );
    } catch (error) {
      analysis.contextStatus = 'failed';
      analysis.contextError = this.errorMessage(error);
      await this.analyses.save(analysis);
      this.logger.error(
        `Could not enqueue context generation for analysis ${analysis.id}.`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new ServiceUnavailableException('Context generation could not be queued. Check Redis.');
    }

    return this.toAnalysisSummary(analysis);
  }

  async processContextGeneration(analysisId: string): Promise<void> {
    const analysis = await this.findAnalysis(analysisId);
    analysis.contextStatus = 'running';
    analysis.contextError = null;
    await this.analyses.save(analysis);

    try {
      const snapshot = await this.snapshots
        .createQueryBuilder('snapshot')
        .addSelect('snapshot.checkoutPath')
        .where('snapshot.id = :snapshotId', { snapshotId: analysis.snapshotId })
        .andWhere('snapshot.repositoryId = :repositoryId', {
          repositoryId: analysis.repositoryId,
        })
        .andWhere('snapshot.status = :status', { status: 'ready' })
        .getOne();
      if (!snapshot?.checkoutPath || !fs.existsSync(snapshot.checkoutPath)) {
        throw new Error('The ready repository snapshot checkout is unavailable.');
      }
      this.assertStoragePath(snapshot.checkoutPath);

      const serviceUrl = this.config.get<string>('AI_SERVICE_URL', 'http://localhost:8000')
        .replace(/\/+$/, '');
      const selectedLlm = this.llmConfigs
        ? await this.llmConfigs.getSelectedResolved()
        : {
          provider: 'openrouter' as const,
          model: this.config.get<string>('OPENROUTER_MODEL')?.trim() || 'nvidia/nemotron-3.5-super-vl:free',
          baseUrl: this.config.get<string>('OPENROUTER_BASE_URL')?.trim() || 'https://openrouter.ai/api/v1',
          apiKey: this.config.get<string>('OPENROUTER_API_KEY')?.trim() || undefined,
        };
      const contextHeaders: Record<string, string> = { 'content-type': 'application/json' };
      if (selectedLlm.provider !== 'ollama' && selectedLlm.apiKey) {
        contextHeaders.authorization = `Bearer ${selectedLlm.apiKey}`;
      }
      const response = await fetch(`${serviceUrl}/api/v1/context/generate`, {
        method: 'POST',
        headers: contextHeaders,
        body: JSON.stringify({
          repository_path: snapshot.checkoutPath,
          repository_id: analysis.repositoryId,
          snapshot_id: snapshot.id,
          commit_sha: analysis.commitSha,
          summary: analysis.summary ?? {},
          report: analysis.report ?? {},
          model: selectedLlm.model,
          provider: selectedLlm.provider,
          base_url: selectedLlm.baseUrl,
        }),
        signal: AbortSignal.timeout(4 * 60 * 1000),
      });

      if (!response.ok) {
        const detail = await response.text();
        throw new Error(
          `AI service returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 500)}` : ''}.`,
        );
      }

      const result = await response.json() as {
        context_markdown: string;
        model: string;
        tokens_used?: number;
      };

      if (!result.context_markdown) {
        throw new Error('AI service returned an empty context markdown.');
      }

      analysis.contextMarkdown = result.context_markdown;
      analysis.contextStatus = 'completed';
      analysis.contextError = null;
      await this.analyses.save(analysis);

      try {
        const artifactDir = path.join(this.storagePath, 'analyses', analysis.id);
        fs.mkdirSync(artifactDir, { recursive: true });
        fs.writeFileSync(path.join(artifactDir, 'CONTEXT.md'), result.context_markdown, 'utf-8');
      } catch (err) {
        this.logger.warn(`Could not persist CONTEXT.md artifact: ${this.errorMessage(err)}`);
      }
    } catch (error) {
      analysis.contextStatus = 'failed';
      analysis.contextError = this.errorMessage(error);
      await this.analyses.save(analysis);
      this.logger.error(
        `Context generation for analysis ${analysis.id} failed: ${analysis.contextError}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  async getContextMarkdown(analysisId: string): Promise<string> {
    const analysis = await this.findAnalysis(analysisId);
    if (!analysis.contextMarkdown) {
      throw new NotFoundException('Context markdown has not been generated for this analysis yet.');
    }
    return analysis.contextMarkdown;
  }

  private async resolveSnapshotFile(analysisId: string, filePath?: string) {
    const normalizedInput = typeof filePath === 'string'
      ? filePath.trim().replace(/\\/g, '/').replace(/^\/+/, '')
      : '';
    if (!normalizedInput) {
      throw new BadRequestException('A file path query parameter is required.');
    }

    const analysis = await this.findAnalysis(analysisId);
    const snapshot = await this.snapshots
      .createQueryBuilder('snapshot')
      .addSelect('snapshot.checkoutPath')
      .where('snapshot.id = :snapshotId', { snapshotId: analysis.snapshotId })
      .andWhere('snapshot.repositoryId = :repositoryId', {
        repositoryId: analysis.repositoryId,
      })
      .andWhere('snapshot.status = :status', { status: 'ready' })
      .getOne();

    if (!snapshot?.checkoutPath || !fs.existsSync(snapshot.checkoutPath)) {
      throw new NotFoundException('The ready repository snapshot checkout is no longer available.');
    }
    this.assertStoragePath(snapshot.checkoutPath);

    const checkoutRoot = path.resolve(snapshot.checkoutPath);
    const targetPath = path.resolve(checkoutRoot, normalizedInput);
    const relative = path.relative(checkoutRoot, targetPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new BadRequestException('File path must stay within the snapshot directory.');
    }
    if (!fs.existsSync(targetPath)) {
      throw new NotFoundException('File was not found in this snapshot.');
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

  async getFileContent(analysisId: string, filePath?: string) {
    const { targetPath, relativePath, stat } = await this.resolveSnapshotFile(analysisId, filePath);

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
      path: relativePath,
      size: stat.size,
      truncated: stat.size > maxBytes,
      binary,
      content: binary ? null : buffer.toString('utf8'),
    };
  }

  async getRawFileStream(analysisId: string, filePath?: string) {
    const { targetPath } = await this.resolveSnapshotFile(analysisId, filePath);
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

  async getLiveBrowserState(analysisId: string) {
    const serviceUrl = this.config.get<string>('AI_SERVICE_URL') ?? 'http://127.0.0.1:8000';
    try {
      const response = await fetch(`${serviceUrl}/api/v1/analyze/live/${encodeURIComponent(analysisId)}`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) {
        return { operation_id: analysisId, available: false, status: 'idle' };
      }
      return await response.json();
    } catch {
      return { operation_id: analysisId, available: false, status: 'idle' };
    }
  }

  private toAnalysisSummary(analysis: RepositoryAnalysisEntity) {
    return {
      id: analysis.id,
      repositoryId: analysis.repositoryId,
      snapshotId: analysis.snapshotId,
      commitSha: analysis.commitSha,
      status: analysis.status,
      analyzerVersion: analysis.analyzerVersion,
      contextMarkdown: analysis.contextMarkdown,
      contextStatus: analysis.contextStatus ?? 'pending',
      contextError: analysis.contextError,
      regressionStatus: analysis.regressionStatus ?? 'pending',
      regressionError: analysis.regressionError ?? null,
      createdAt: analysis.createdAt,
      updatedAt: analysis.updatedAt,
    };
  }

  private assertStoragePath(checkoutPath: string) {
    const resolved = path.resolve(checkoutPath);
    const relative = path.relative(this.storagePath, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Snapshot checkout path is outside the configured artifact storage root.');
    }
  }

  private inferEcosystem(checkoutPath: string) {
    const hasNode = fs.existsSync(path.join(checkoutPath, 'package.json'));
    const hasPython = fs.existsSync(path.join(checkoutPath, 'pyproject.toml'))
      || fs.existsSync(path.join(checkoutPath, 'requirements.txt'))
      || fs.existsSync(path.join(checkoutPath, 'setup.py'));
    const hasCpp = fs.existsSync(path.join(checkoutPath, 'CMakeLists.txt'))
      || fs.existsSync(path.join(checkoutPath, 'meson.build'))
      || fs.existsSync(path.join(checkoutPath, 'Makefile'));
    if (hasNode && !hasPython && !hasCpp) {
      return 'node-typescript';
    }
    if (hasPython && !hasNode && !hasCpp) {
      return 'python';
    }
    if (hasCpp && !hasNode && !hasPython) {
      return 'cpp';
    }
    return 'mixed';
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}
