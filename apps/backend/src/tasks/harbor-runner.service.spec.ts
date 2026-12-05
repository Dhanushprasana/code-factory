import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HarborRunnerService } from './harbor-runner.service';
import { request as undiciRequest } from 'undici';

jest.mock('undici', () => ({
  request: jest.fn(),
}));
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    promises: {
      ...actual.promises,
      mkdir: jest.fn().mockResolvedValue(undefined),
      writeFile: jest.fn().mockResolvedValue(undefined),
    },
  };
});

describe('HarborRunnerService.startRun', () => {
  const mockedRequest = undiciRequest as jest.MockedFunction<typeof undiciRequest>;

  const makeService = (agentsList: any[], packagesList: any[]) => {
    const config = {
      get: jest.fn((_key: string, defaultVal?: string) => defaultVal ?? ''),
    } as unknown as ConfigService;
    const agentsRepo = {
      find: jest.fn().mockResolvedValue(agentsList),
    } as any;
    const harborPackages = {
      listPackages: jest.fn().mockResolvedValue(packagesList),
    } as any;
    return new HarborRunnerService(config, agentsRepo, harborPackages);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedRequest.mockResolvedValue({ statusCode: 200 } as any);
  });

  const sampleAgents = [
    { id: 'a1', name: 'Agent One', provider: 'openrouter', status: 'ready', modelName: 'model-1', settings: {} },
    { id: 'a2', name: 'Agent Two', provider: 'openrouter', status: 'ready', modelName: 'model-2', settings: {} },
    { id: 'a3', name: 'Agent Three', provider: 'openrouter', status: 'draft', modelName: 'model-3', settings: {} },
  ];

  const samplePackages = [
    { packageId: 'pkg-1', title: 'Task One' },
    { packageId: 'pkg-2', title: 'Task Two' },
    { packageId: 'pkg-3', title: 'Task Three' },
  ];

  it('starts runs for multiple selected agentIds and multiple selected packageIds', async () => {
    const service = makeService(sampleAgents, samplePackages);
    const result = await service.startRun({
      agentIds: ['a1', 'a3'],
      packageIds: ['pkg-1', 'pkg-2'],
    });

    expect(result).toHaveLength(2);
    expect(result.map((r) => r.agentId)).toEqual(['a1', 'a3']);
    expect(result[0].totalTasks).toBe(2);
    expect(result[0].taskTitle).toBe('2 selected packages');
    expect(result[0].packageId).toBeNull();
    expect(mockedRequest).toHaveBeenCalledTimes(2);
  });

  it('supports "all" inside agentIds and packageIds arrays', async () => {
    const service = makeService(sampleAgents, samplePackages);
    const result = await service.startRun({
      agentIds: ['all'],
      packageIds: ['all'],
    });

    // Only ready agents (a1, a2)
    expect(result.map((r) => r.agentId)).toEqual(['a1', 'a2']);
    expect(result[0].totalTasks).toBe(3);
    expect(result[0].taskTitle).toBe('All packages (3)');
  });

  it('rejects empty agentIds or packageIds arrays', async () => {
    const service = makeService(sampleAgents, samplePackages);

    await expect(
      service.startRun({ agentIds: [], packageIds: ['pkg-1'] }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.startRun({ agentIds: ['a1'], packageIds: [] }),
    ).rejects.toThrow(BadRequestException);
  });

  it('remains backwards-compatible with single agentId and packageId', async () => {
    const service = makeService(sampleAgents, samplePackages);
    const result = await service.startRun({
      agentId: 'a2',
      packageId: 'pkg-2',
    });

    expect(result).toHaveLength(1);
    expect(result[0].agentId).toBe('a2');
    expect(result[0].packageId).toBe('pkg-2');
    expect(result[0].taskTitle).toBe('Task Two');
  });
});

describe('HarborRunnerService.getRunArtifacts', () => {
  const mockedRequest = undiciRequest as jest.MockedFunction<typeof undiciRequest>;

  it('returns dedicated package spaces for multi-package runs', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-artifacts-'));
    const origStorage = process.env.ARTIFACT_STORAGE_PATH;
    process.env.ARTIFACT_STORAGE_PATH = tmpRoot;
    try {
      const jobId = 'run-aider-123-a1';
      const jobDir = path.join(tmpRoot, 'harbor-jobs', jobId);
      const trial1Dir = path.join(jobDir, 'runs', jobId, 'pkg-1__abc123');
      const trial2Dir = path.join(jobDir, 'runs', jobId, 'pkg-2__def456');
      fs.mkdirSync(path.join(trial1Dir, 'verifier'), { recursive: true });
      fs.mkdirSync(path.join(trial2Dir, 'verifier'), { recursive: true });

      fs.writeFileSync(
        path.join(jobDir, 'meta.json'),
        JSON.stringify({
          jobId,
          packages: [
            { packageId: 'pkg-1', title: 'Task One' },
            { packageId: 'pkg-2', title: 'Task Two' },
          ],
        }),
      );
      fs.writeFileSync(path.join(jobDir, 'runner.log'), 'runner started\n');
      fs.writeFileSync(path.join(trial1Dir, 'verifier', 'test-stdout.txt'), 'ok 1\n');
      fs.writeFileSync(
        path.join(trial1Dir, 'result.json'),
        JSON.stringify({ finished_at: '2026-01-01T00:01:00Z', verifier_result: { rewards: { reward: 1 } } }),
      );
      fs.writeFileSync(path.join(trial1Dir, 'agent_diff.patch'), 'diff --git a/a.ts b/a.ts\n+hello\n');

      fs.writeFileSync(path.join(trial2Dir, 'verifier', 'test-stdout.txt'), 'fail 2\n');
      fs.writeFileSync(
        path.join(trial2Dir, 'result.json'),
        JSON.stringify({ finished_at: '2026-01-01T00:02:00Z', verifier_result: { rewards: { reward: 0 } } }),
      );

      mockedRequest.mockRejectedValue(new Error('offline'));

      const config = {
        get: jest.fn((_key: string, defaultVal?: string) => defaultVal ?? ''),
      } as unknown as ConfigService;
      const service = new HarborRunnerService(
        config,
        { find: jest.fn().mockResolvedValue([]) } as any,
        { listPackages: jest.fn().mockResolvedValue([]) } as any,
      );

      const artifacts = await service.getRunArtifacts(jobId);
      expect(artifacts.packages).toHaveLength(2);
      expect(artifacts.packages[0].packageId).toBe('pkg-1');
      expect(artifacts.packages[0].title).toBe('Task One');
      expect(artifacts.packages[0].status).toBe('passed');
      expect(artifacts.packages[0].score).toBe(100);
      expect(artifacts.packages[0].changedFiles).toContain('a.ts');
      expect(artifacts.packages[0].files.some((f) => f.path.includes('pkg-1__abc123'))).toBe(true);
      expect(artifacts.packages[0].files.some((f) => f.path.includes('pkg-2__def456'))).toBe(false);

      expect(artifacts.packages[1].packageId).toBe('pkg-2');
      expect(artifacts.packages[1].status).toBe('failed');
      expect(artifacts.packages[1].score).toBe(0);
      expect(artifacts.packages[1].files.some((f) => f.path.includes('pkg-2__def456'))).toBe(true);
    } finally {
      if (origStorage === undefined) {
        delete process.env.ARTIFACT_STORAGE_PATH;
      } else {
        process.env.ARTIFACT_STORAGE_PATH = origStorage;
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
