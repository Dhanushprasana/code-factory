jest.mock('@nestjs/bullmq', () => ({
  InjectQueue: () => () => undefined,
}));

import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { Repository } from 'typeorm';
import type { RepositoryEntity } from '../repositories/entities/repository.entity';
import type { RepositorySnapshotEntity } from '../repositories/entities/repository-snapshot.entity';
import type { RepositoryAnalysisEntity } from './entities/repository-analysis.entity';
import { AnalysisService } from './analysis.service';
import { VectorContextService } from './vector-context.service';

describe('AnalysisService feature extraction', () => {
  let service: AnalysisService;
  let configValues: Record<string, string>;

  beforeEach(() => {
    configValues = {};
    const analysis = {
      id: 'analysis-id',
      repositoryId: 'repository-id',
      snapshotId: 'snapshot-id',
      commitSha: 'abc1234',
      status: 'completed',
      summary: {},
      report: { symbols: [] },
    } as RepositoryAnalysisEntity;
    const vectorContext = {
      retrieveSnapshotOverviewChunks: jest.fn().mockResolvedValue([
        { file_path: 'src/index.ts', content: 'export const feature = true;' },
      ]),
      retrieveSemanticChunks: jest.fn(),
    } as unknown as VectorContextService;

    service = new AnalysisService(
      {} as Queue,
      {
        get: jest.fn((key: string, defaultValue?: string) => configValues[key] ?? defaultValue),
      } as unknown as ConfigService,
      {
        findOneBy: jest.fn().mockResolvedValue(analysis),
        save: jest.fn(),
      } as unknown as Repository<RepositoryAnalysisEntity>,
      {
        findOneBy: jest.fn().mockResolvedValue({ fullName: 'owner/repository' }),
      } as unknown as Repository<RepositoryEntity>,
      {} as unknown as Repository<RepositorySnapshotEntity>,
      vectorContext,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns a gateway timeout when the AI request exceeds its deadline', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    );

    await expect(service.extractFeaturesWithLlm('analysis-id'))
      .rejects.toBeInstanceOf(GatewayTimeoutException);
  });

  it('reports an unavailable AI service instead of an internal server error', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new TypeError('fetch failed'));

    await expect(service.extractFeaturesWithLlm('analysis-id'))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('reports AI service failures as upstream gateway errors', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: false,
      status: 502,
      text: async () => 'OpenRouter is temporarily unavailable.',
    } as Response);

    await expect(service.extractFeaturesWithLlm('analysis-id'))
      .rejects.toBeInstanceOf(BadGatewayException);
  });

  it('forwards a configured OpenRouter key to both AI feature requests', async () => {
    configValues.OPENROUTER_API_KEY = 'test-openrouter-key';
    const fetchMock = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          repository_overview: 'A repository overview with enough detail to satisfy validation.',
          features: [],
        }),
      } as Response)
      .mockRejectedValueOnce(new Error('Inventory is optional.'));

    await service.extractFeaturesWithLlm('analysis-id', { provider: 'openrouter' });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://localhost:8000/api/v1/analysis/features',
      expect.objectContaining({
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer test-openrouter-key',
        },
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://localhost:8000/api/v1/analysis/inventory',
      expect.objectContaining({
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer test-openrouter-key',
        },
      }),
    );
  });

  it('uses OpenRouter by default when its API key is configured', async () => {
    configValues.OPENROUTER_API_KEY = 'test-openrouter-key';
    const fetchMock = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          repository_overview: 'A repository overview with enough detail to satisfy validation.',
          features: [],
        }),
      } as Response)
      .mockRejectedValueOnce(new Error('Inventory is optional.'));

    await service.extractFeaturesWithLlm('analysis-id');

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://localhost:8000/api/v1/analysis/features',
      expect.objectContaining({
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer test-openrouter-key',
        },
        body: expect.stringContaining('"provider":"openrouter"'),
      }),
    );
  });
});

describe('AnalysisService file content lookup', () => {
  let tempRoot: string;
  let snapshotDir: string;
  let service: AnalysisService;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-file-test-'));
    snapshotDir = path.join(tempRoot, 'snapshot-1');
    fs.mkdirSync(path.join(snapshotDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(snapshotDir, 'src', 'index.ts'), 'export const hello = "world";\n', 'utf8');

    const analysis = {
      id: 'analysis-id',
      repositoryId: 'repository-id',
      snapshotId: 'snapshot-id',
      commitSha: 'abc1234',
      status: 'completed',
    } as RepositoryAnalysisEntity;

    const queryBuilder = {
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue({ checkoutPath: snapshotDir }),
    };

    service = new AnalysisService(
      {} as Queue,
      { get: jest.fn() } as unknown as ConfigService,
      { findOneBy: jest.fn().mockResolvedValue(analysis) } as unknown as Repository<RepositoryAnalysisEntity>,
      {} as unknown as Repository<RepositoryEntity>,
      { createQueryBuilder: jest.fn().mockReturnValue(queryBuilder) } as unknown as Repository<RepositorySnapshotEntity>,
    );
    (service as unknown as { storagePath: string }).storagePath = tempRoot;
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('reads file contents from the pinned snapshot checkout', async () => {
    const result = await service.getFileContent('analysis-id', 'src/index.ts');

    expect(result).toEqual({
      path: 'src/index.ts',
      size: 30,
      truncated: false,
      binary: false,
      content: 'export const hello = "world";\n',
    });
  });

  it('rejects empty or traversing file paths', async () => {
    await expect(service.getFileContent('analysis-id', '')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.getFileContent('analysis-id', '../secret.txt')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns not found for missing files', async () => {
    await expect(service.getFileContent('analysis-id', 'src/missing.ts')).rejects.toBeInstanceOf(NotFoundException);
  });
});
