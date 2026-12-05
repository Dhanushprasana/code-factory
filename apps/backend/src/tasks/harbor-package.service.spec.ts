import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HarborPackageService } from './harbor-package.service';

describe('HarborPackageService', () => {
  it('builds a Harbor package directory on finalizeTask and lists/reads its files', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-pkg-'));
    const repoDir = path.join(tmpRoot, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'jest' } }));
    fs.writeFileSync(path.join(repoDir, 'yarn.lock'), '');
    fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const ok = true;\n');

    const task: Record<string, any> = {
      id: 'task-123',
      projectId: 'proj-1',
      project: { id: 'proj-1', name: 'Demo Project' },
      currentVersion: 1,
      title: 'Add order validation',
      description: 'Validate order payloads cleanly.',
      category: 'feature',
      difficulty: 'medium',
      status: 'draft',
      requirements: ['Reject empty orders', 'Accept valid orders'],
      acceptanceCriteria: ['Empty throws', 'Valid succeeds'],
      constraints: ['Keep backwards compatible'],
      baselineManifest: [{ repositoryId: 'repo-1', snapshotId: 'snap-1', commitSha: 'abc123' }],
      updatedAt: new Date(),
    };

    const reference: Record<string, any> = {
      id: 'ref-1',
      taskId: 'task-123',
      version: 2,
      status: 'approved',
      solveScript: '#!/usr/bin/env bash\nset -euo pipefail\necho applied\n',
      patches: [{ repository_id: 'repo-1', patch_diff: '' }],
      tests: [{
        repository_id: 'repo-1',
        file_path: 'src/new.test.ts',
        content: 'test("works", () => expect(true).toBe(true));\n',
      }],
      validation: {
        workspace: {
          repositories: [{ test_commands: ['yarn --cwd . test --forceExit --runInBand'] }],
        },
      },
    };

    const service = new HarborPackageService(
      {
        findOneBy: jest.fn().mockResolvedValue(task),
        find: jest.fn().mockResolvedValue([task]),
        save: jest.fn(async (val) => val),
      } as any,
      {
        findOne: jest.fn().mockResolvedValue(reference),
        findOneBy: jest.fn().mockResolvedValue(reference),
      } as any,
      {
        createQueryBuilder: jest.fn(() => ({
          addSelect: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue({ checkoutPath: repoDir }),
        })),
      } as any,
    );
    (service as any).storagePath = tmpRoot;

    try {
      const details = await service.finalizeTask('task-123');
      expect(task.status).toBe('finalized');
      expect(details.packageId).toBe('task-123-v1');
      const filePaths = details.files.map((f) => f.path);
      expect(filePaths).toEqual(
        expect.arrayContaining([
          'instruction.md',
          'task.toml',
          'environment/Dockerfile',
          'solution/solve.sh',
          'tests/test.sh',
          'tests/files/src/new.test.ts',
        ]),
      );

      const taskToml = details.files.find((f) => f.path === 'task.toml')?.content ?? '';
      expect(taskToml).toContain('environment_mode = "shared"');

      const list = await service.listPackages();
      expect(list).toHaveLength(1);
      expect(list[0].packageId).toBe('task-123-v1');
      expect(list[0].projectId).toBe('proj-1');
      expect(list[0].projectName).toBe('Demo Project');

      const zip = await service.createPackageZip('task-123-v1');
      expect(zip.filename).toBe('task-123-v1.zip');
      expect(zip.buffer.readUInt32LE(0)).toBe(0x04034b50);

      const zipPath = path.join(tmpRoot, zip.filename);
      const extractDir = path.join(tmpRoot, 'extracted');
      fs.writeFileSync(zipPath, zip.buffer);
      if (process.platform === 'win32') {
        execFileSync('powershell', [
          '-NoProfile',
          '-Command',
          `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${extractDir}' -Force`,
        ]);
      } else {
        execFileSync('python3', [
          '-c',
          `import zipfile, sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])`,
          zipPath,
          extractDir,
        ]);
      }

      expect(fs.existsSync(path.join(extractDir, 'instruction.md'))).toBe(true);
      expect(fs.existsSync(path.join(extractDir, 'task.toml'))).toBe(true);
      expect(fs.existsSync(path.join(extractDir, 'environment', 'Dockerfile'))).toBe(true);
      expect(fs.readFileSync(path.join(extractDir, 'environment', 'Dockerfile'), 'utf8')).toContain('COPY repo/ /workspace/');
      expect(fs.existsSync(path.join(extractDir, 'environment', 'repo', 'package.json'))).toBe(true);
      expect(fs.existsSync(path.join(extractDir, 'environment', 'repo', 'src', 'index.ts'))).toBe(true);
      expect(fs.existsSync(path.join(extractDir, 'solution', 'solve.sh'))).toBe(true);
      expect(fs.existsSync(path.join(extractDir, 'tests', 'test.sh'))).toBe(true);
      expect(fs.existsSync(path.join(extractDir, 'tests', 'files', 'src', 'new.test.ts'))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('installs nub and runs nub install in Dockerfile when packageManager is nub', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-pkg-nub-'));
    const repoDir = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'demo-nub', packageManager: 'nub@0.8.3', scripts: { test: 'nub run test' } }),
    );
    fs.writeFileSync(path.join(repoDir, 'pnpm-lock.yaml'), '');

    const task: Record<string, any> = {
      id: 'task-nub',
      currentVersion: 1,
      title: 'Nub task',
      description: 'Test nub support.',
      category: 'feature',
      difficulty: 'medium',
      status: 'draft',
      requirements: [],
      acceptanceCriteria: [],
      constraints: [],
      baselineManifest: [{ repositoryId: 'repo-1', snapshotId: 'snap-1', commitSha: 'abc123' }],
      updatedAt: new Date(),
    };

    const reference: Record<string, any> = {
      id: 'ref-nub',
      taskId: 'task-nub',
      version: 1,
      status: 'approved',
      solveScript: '#!/usr/bin/env bash\nset -euo pipefail\n',
      patches: [{ repository_id: 'repo-1', patch_diff: '' }],
      tests: [],
      validation: {
        workspace: {
          repositories: [{ build_commands: ['nub run build'], test_commands: ['nub run test'] }],
        },
      },
    };

    const service = new HarborPackageService(
      { findOneBy: jest.fn().mockResolvedValue(task), find: jest.fn().mockResolvedValue([task]), save: jest.fn(async (v) => v) } as any,
      { findOne: jest.fn().mockResolvedValue(reference), findOneBy: jest.fn().mockResolvedValue(reference) } as any,
      {
        createQueryBuilder: jest.fn(() => ({
          addSelect: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue({ checkoutPath: repoDir }),
        })),
      } as any,
    );
    (service as any).storagePath = tmpRoot;

    try {
      const details = await service.finalizeTask('task-nub');
      const dockerfile = details.files.find((f) => f.path === 'environment/Dockerfile')?.content ?? '';
      expect(dockerfile).toContain('nub-linux-${nub_arch}.tar.gz');
      expect(dockerfile).toContain('RUN nub install');
      expect(dockerfile).not.toContain('pnpm install');

      const testSh = details.files.find((f) => f.path === 'tests/test.sh')?.content ?? '';
      expect(testSh).toContain('nub run build || STATUS=$?');
      expect(testSh).toContain('nub run test -- --reporter=verbose || STATUS=$?');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('installs Playwright Chromium in Dockerfile and runs playwright test in test.sh for .spec.ts tests', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-pkg-pw-'));
    const repoDir = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'demo-fe', dependencies: { react: '^19.0.0' } }),
    );

    const task: Record<string, any> = {
      id: 'task-pw',
      currentVersion: 1,
      title: 'Add FE smoke test',
      description: 'Verify FE button interaction.',
      category: 'ui_enhancement',
      difficulty: 'easy',
      status: 'draft',
      requirements: ['Render button'],
      acceptanceCriteria: ['Button click updates status'],
      constraints: [],
      baselineManifest: [{ repositoryId: 'repo-1', snapshotId: 'snap-1', commitSha: 'abc123' }],
      updatedAt: new Date(),
    };

    const reference: Record<string, any> = {
      id: 'ref-pw',
      taskId: 'task-pw',
      version: 1,
      status: 'approved',
      solveScript: '#!/usr/bin/env bash\nset -euo pipefail\n',
      patches: [{ repository_id: 'repo-1', patch_diff: '' }],
      tests: [{
        repository_id: 'repo-1',
        file_path: 'e2e/smoke.spec.ts',
        content: 'import { test, expect } from "@playwright/test";\ntest("ok", async () => { expect(1).toBe(1); });\n',
      }],
      validation: {
        workspace: {
          repositories: [{ test_commands: [] }],
        },
      },
    };

    const service = new HarborPackageService(
      { findOneBy: jest.fn().mockResolvedValue(task), find: jest.fn().mockResolvedValue([task]), save: jest.fn(async (v) => v) } as any,
      { findOne: jest.fn().mockResolvedValue(reference), findOneBy: jest.fn().mockResolvedValue(reference) } as any,
      {
        createQueryBuilder: jest.fn(() => ({
          addSelect: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue({ checkoutPath: repoDir }),
        })),
      } as any,
    );
    (service as any).storagePath = tmpRoot;

    try {
      const details = await service.finalizeTask('task-pw');
      const dockerfile = details.files.find((f) => f.path === 'environment/Dockerfile')?.content ?? '';
      expect(dockerfile).toContain('npm install --no-save @playwright/test && npx --yes playwright install --with-deps chromium');

      const testSh = details.files.find((f) => f.path === 'tests/test.sh')?.content ?? '';
      expect(testSh).toContain('npx --yes playwright test --reporter=list');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('does not treat Jest/Vitest .spec.ts files as Playwright tests', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-pkg-jest-'));
    const repoDir = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'demo-be', scripts: { test: 'jest' }, devDependencies: { jest: '^29.0.0' } }),
    );

    const task: Record<string, any> = {
      id: 'task-jest',
      currentVersion: 1,
      title: 'Add BE unit test',
      description: 'Verify service logic.',
      category: 'bug_fix',
      difficulty: 'easy',
      status: 'draft',
      requirements: ['Handle request'],
      acceptanceCriteria: ['Unit test passes'],
      constraints: [],
      baselineManifest: [{ repositoryId: 'repo-1', snapshotId: 'snap-1', commitSha: 'abc123' }],
      updatedAt: new Date(),
    };

    const reference: Record<string, any> = {
      id: 'ref-jest',
      taskId: 'task-jest',
      version: 1,
      status: 'approved',
      solveScript: '#!/usr/bin/env bash\nset -euo pipefail\n',
      patches: [{ repository_id: 'repo-1', patch_diff: '' }],
      tests: [{
        repository_id: 'repo-1',
        file_path: 'src/tasks/tasks.service.spec.ts',
        content: 'import { Test } from "@nestjs/testing";\ndescribe("TasksService", () => { it("works", () => {}); });\n',
      }],
      validation: {
        workspace: {
          repositories: [{ test_commands: ['npm test'] }],
        },
      },
    };

    const service = new HarborPackageService(
      { findOneBy: jest.fn().mockResolvedValue(task), find: jest.fn().mockResolvedValue([task]), save: jest.fn(async (v) => v) } as any,
      { findOne: jest.fn().mockResolvedValue(reference), findOneBy: jest.fn().mockResolvedValue(reference) } as any,
      {
        createQueryBuilder: jest.fn(() => ({
          addSelect: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          getOne: jest.fn().mockResolvedValue({ checkoutPath: repoDir }),
        })),
      } as any,
    );
    (service as any).storagePath = tmpRoot;

    try {
      const details = await service.finalizeTask('task-jest');
      const dockerfile = details.files.find((f) => f.path === 'environment/Dockerfile')?.content ?? '';
      expect(dockerfile).not.toContain('playwright install');

      const testSh = details.files.find((f) => f.path === 'tests/test.sh')?.content ?? '';
      expect(testSh).not.toContain('playwright test');
      expect(testSh).toContain('npm test');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
