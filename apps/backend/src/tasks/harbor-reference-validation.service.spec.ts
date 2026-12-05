import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HarborReferenceValidationService } from './harbor-reference-validation.service';

jest.mock('undici', () => ({
  request: jest.fn(),
}));

import { request as undiciRequest } from 'undici';

describe('HarborReferenceValidationService', () => {
  const mockedUndici = undiciRequest as jest.Mock;

  beforeEach(() => {
    mockedUndici.mockReset();
  });

  function createHarness() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-refval-'));
    const repoDir = path.join(tmpRoot, 'baseline-repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({
        name: 'nub-demo',
        packageManager: 'nub@0.8.3',
        scripts: { build: 'tsc', test: 'vitest run' },
      }),
    );
    fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const v = 1;\n');

    const task: Record<string, any> = {
      id: 'task-1111',
      currentVersion: 1,
      title: 'Add discount helper',
      description: 'Implement discount helper.',
      category: 'feature',
      difficulty: 'medium',
      requirements: ['Calculate discount'],
      acceptanceCriteria: ['Tests pass'],
      constraints: [],
      baselineManifest: [{ repositoryId: 'repo-1', snapshotId: 'snap-1', commitSha: 'abc' }],
    };

    const reference: Record<string, any> = {
      id: 'ref-2222-3333',
      taskId: 'task-1111',
      version: 1,
      status: 'pending_review',
      solveScript: '#!/usr/bin/env bash\nset -euo pipefail\necho "solved"\n',
      patches: [{ repository_id: 'repo-1', patch_diff: '' }],
      tests: [{
        repository_id: 'repo-1',
        file_path: 'src/discount.test.ts',
        content: 'test("discount", () => expect(true).toBe(true));\n',
      }],
      validation: {
        build: 'blocked',
        tests: 'blocked',
        execution_mode: 'automatic_container',
        execution_runs: [{ run_id: 'old-run', status: 'failed' }],
      },
    };

    const config = {
      get: jest.fn((_key: string, fallback?: string) => fallback ?? 'http://harbor:8020'),
    };
    const referencesRepo = {
      findOneBy: jest.fn().mockResolvedValue(reference),
      save: jest.fn(async (entity) => entity),
    };
    const tasksRepo = {
      findOneBy: jest.fn().mockResolvedValue(task),
    };
    const snapshotsRepo = {
      createQueryBuilder: jest.fn(() => ({
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue({ checkoutPath: repoDir }),
      })),
    };

    const service = new HarborReferenceValidationService(
      config as any,
      referencesRepo as any,
      tasksRepo as any,
      snapshotsRepo as any,
    );
    (service as any).storagePath = tmpRoot;

    return { tmpRoot, service, reference, referencesRepo };
  }

  it('stages a Harbor oracle package, starts a Harbor job, and preserves existing validation fields', async () => {
    const { tmpRoot, service, reference } = createHarness();
    mockedUndici.mockResolvedValue({ statusCode: 200, body: { json: jest.fn() } });

    try {
      const updated = await service.startValidation(reference.id);
      expect(mockedUndici).toHaveBeenCalledTimes(1);
      const [url, options] = mockedUndici.mock.calls[0];
      expect(url).toBe('http://harbor:8020/run');
      const payload = JSON.parse(options.body);
      expect(payload.job_id).toMatch(/^refval-ref-2222-/);
      expect(payload.job_yaml).toContain('  - name: oracle');
      expect(payload.job_yaml).toContain(`/workspace/storage/harbor-ref-validations/${payload.job_id}/package`);

      const pkgDir = path.join(tmpRoot, 'harbor-ref-validations', payload.job_id, 'package');
      expect(fs.existsSync(path.join(pkgDir, 'solution', 'solve.sh'))).toBe(true);
      expect(fs.existsSync(path.join(pkgDir, 'tests', 'test.sh'))).toBe(true);
      expect(fs.existsSync(path.join(pkgDir, 'tests', 'files', 'src', 'discount.test.ts'))).toBe(true);
      expect(fs.readFileSync(path.join(pkgDir, 'environment', 'Dockerfile'), 'utf8')).toContain('RUN nub install');

      // Existing validation fields must remain completely untouched
      expect(updated.validation.build).toBe('blocked');
      expect(updated.validation.tests).toBe('blocked');
      expect(updated.validation.execution_mode).toBe('automatic_container');
      expect(updated.validation.execution_runs).toEqual([{ run_id: 'old-run', status: 'failed' }]);

      const harborVal = updated.validation.harbor_validation as any;
      expect(harborVal.latest_status).toBe('running');
      expect(harborVal.runs).toHaveLength(1);
      expect(harborVal.runs[0].agent).toBe('oracle');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('syncs Harbor oracle run completion (passed) and cleans up staged package', async () => {
    const { tmpRoot, service, reference } = createHarness();
    mockedUndici.mockResolvedValue({ statusCode: 200, body: { json: jest.fn() } });

    try {
      await service.startValidation(reference.id);
      const harborVal = reference.validation.harbor_validation as any;
      const jobId = harborVal.current_run_id;

      const jobDir = path.join(tmpRoot, 'harbor-jobs', jobId);
      const trialDir = path.join(jobDir, 'runs', 'run-1', 'trial-1');
      fs.mkdirSync(path.join(trialDir, 'agent'), { recursive: true });
      fs.mkdirSync(path.join(trialDir, 'verifier'), { recursive: true });

      fs.writeFileSync(
        path.join(jobDir, 'status.json'),
        JSON.stringify({ status: 'completed', finished_at: '2026-12-03T12:05:00Z' }),
      );
      fs.writeFileSync(
        path.join(jobDir, 'runs', 'run-1', 'result.json'),
        JSON.stringify({
          finished_at: '2026-12-03T12:05:00Z',
          stats: { n_errored_trials: 0, evals: { oracle: { metrics: [{ mean: 1.0 }] } } },
        }),
      );
      fs.writeFileSync(path.join(trialDir, 'verifier', 'reward.txt'), '1\n');
      fs.writeFileSync(path.join(trialDir, 'verifier', 'test-stdout.txt'), 'All tests passed!\n');
      fs.writeFileSync(path.join(trialDir, 'agent', 'oracle.txt'), 'Applied solve.sh\n');

      const synced = await service.getValidationStatus(reference.id);
      const nextHarborVal = synced.validation.harbor_validation as any;
      expect(nextHarborVal.latest_status).toBe('passed');
      expect(nextHarborVal.runs[0].status).toBe('passed');
      expect(nextHarborVal.runs[0].reward).toBe(1);
      expect(nextHarborVal.runs[0].verifier_stdout).toContain('All tests passed!');
      expect(nextHarborVal.runs[0].oracle_log).toContain('Applied solve.sh');
      expect(fs.existsSync(path.join(tmpRoot, 'harbor-ref-validations', jobId))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
