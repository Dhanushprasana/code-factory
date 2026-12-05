import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { Repository } from 'typeorm';
import { RepositorySnapshotEntity } from '../repositories/entities/repository-snapshot.entity';
import { ReferenceSolutionEntity } from './entities/reference-solution.entity';
import { TaskEntity } from './entities/task.entity';

export interface HarborPackageFile {
  path: string;
  size: number;
  content: string;
}

export interface HarborPackageSummary {
  packageId: string;
  taskId: string;
  taskVersion: number;
  projectId: string | null;
  projectName: string | null;
  title: string;
  category: string;
  difficulty: string;
  status: string;
  fileCount: number;
  createdAt: string;
}

@Injectable()
export class HarborPackageService {
  private readonly storagePath = process.env.ARTIFACT_STORAGE_PATH
    ? path.resolve(__dirname, '../../../../', process.env.ARTIFACT_STORAGE_PATH)
    : path.resolve(__dirname, '../../../../storage');

  constructor(
    @InjectRepository(TaskEntity)
    private readonly tasks: Repository<TaskEntity>,
    @InjectRepository(ReferenceSolutionEntity)
    private readonly references: Repository<ReferenceSolutionEntity>,
    @InjectRepository(RepositorySnapshotEntity)
    private readonly snapshots: Repository<RepositorySnapshotEntity>,
  ) {}

  private packagesRoot(): string {
    return path.join(this.storagePath, 'harbor-packages');
  }

  private assertSafePackageId(packageId: string): void {
    if (!/^[a-zA-Z0-9_-]+$/.test(packageId)) {
      throw new BadRequestException('Invalid Harbor package identifier.');
    }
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

  async finalizeTask(taskId: string, referenceId?: string) {
    const task = await this.tasks.findOneBy({ id: taskId });
    if (!task) {
      throw new NotFoundException('Task was not found.');
    }

    const reference = referenceId
      ? await this.references.findOneBy({ id: referenceId, taskId })
      : await this.references.findOne({
        where: { taskId, status: 'approved' },
        order: { version: 'DESC' },
      });

    if (!reference || reference.status !== 'approved') {
      throw new BadRequestException(
        'An approved reference solution is required before finalizing the task into a Harbor package.',
      );
    }

    const packageId = `${task.id}-v${task.currentVersion}`;
    this.assertSafePackageId(packageId);
    const packageDir = path.join(this.packagesRoot(), packageId);
    const stagingDir = path.join(this.packagesRoot(), `.tmp-${packageId}-${Date.now()}`);
    await fs.promises.mkdir(stagingDir, { recursive: true });

    try {
      const envDir = path.join(stagingDir, 'environment');
      const solutionDir = path.join(stagingDir, 'solution');
      const testsDir = path.join(stagingDir, 'tests');
      await Promise.all([
        fs.promises.mkdir(envDir, { recursive: true }),
        fs.promises.mkdir(solutionDir, { recursive: true }),
        fs.promises.mkdir(testsDir, { recursive: true }),
      ]);

      // Resolve primary repository checkout to copy into environment/repo and detect Dockerfile
      const firstBaseline = Array.isArray(task.baselineManifest) ? task.baselineManifest[0] : undefined;
      let repoCheckoutPath: string | null = null;
      if (firstBaseline && typeof firstBaseline.snapshotId === 'string') {
        const snapshot = await this.snapshots
          .createQueryBuilder('snapshot')
          .addSelect('snapshot.checkoutPath')
          .where('snapshot.id = :snapshotId', { snapshotId: firstBaseline.snapshotId })
          .getOne();
        if (snapshot?.checkoutPath && fs.existsSync(snapshot.checkoutPath)) {
          repoCheckoutPath = snapshot.checkoutPath;
        }
      }

      if (repoCheckoutPath) {
        const envRepoDir = path.join(envDir, 'repo');
        await fs.promises.cp(repoCheckoutPath, envRepoDir, {
          recursive: true,
          filter: (src) => this.shouldCopyRepoEntry(src),
        });
      }

      const hasPlaywrightTests = (reference.tests ?? []).some(
        (test) => typeof test.file_path === 'string' && this.isPlaywrightTestFile(test.file_path, test.content),
      );
      const instructionMd = this.renderInstructionMarkdown(task);
      const taskToml = this.renderTaskToml(task, reference);
      const dockerfile = this.renderDockerfile(repoCheckoutPath, hasPlaywrightTests);
      const solveSh = (reference.solveScript || this.fallbackSolveScript(reference)).replace(/\r\n/g, '\n');

      const workspaceRepos = (
        reference.validation?.workspace as {
          repositories?: Array<{ build_commands?: string[]; test_commands?: string[] }>;
        } | undefined
      )?.repositories ?? [];
      const detectedBuildCommands = workspaceRepos.flatMap((repo) => repo.build_commands ?? []);
      const detectedTestCommands = workspaceRepos.flatMap((repo) => repo.test_commands ?? []);

      const writtenTestFiles: string[] = [];
      const playwrightExtraFiles: string[] = [];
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
        if (this.isPlaywrightTestFile(filePath, content)) {
          playwrightExtraFiles.push(filePath);
        }
      }

      const testSh = this.renderTestScript(
        detectedTestCommands,
        writtenTestFiles,
        detectedBuildCommands,
        playwrightExtraFiles,
      );

      await Promise.all([
        fs.promises.writeFile(path.join(stagingDir, 'instruction.md'), instructionMd, 'utf8'),
        fs.promises.writeFile(path.join(stagingDir, 'task.toml'), taskToml, 'utf8'),
        fs.promises.writeFile(path.join(envDir, 'Dockerfile'), dockerfile, 'utf8'),
        fs.promises.writeFile(path.join(solutionDir, 'solve.sh'), solveSh, { encoding: 'utf8', mode: 0o755 }),
        fs.promises.writeFile(path.join(testsDir, 'test.sh'), testSh, { encoding: 'utf8', mode: 0o755 }),
      ]);

      await fs.promises.rm(packageDir, { recursive: true, force: true });
      await fs.promises.rename(stagingDir, packageDir);

      task.status = 'finalized';
      await this.tasks.save(task);

      return this.getPackageDetails(packageId);
    } catch (error) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true });
      throw error;
    }
  }

  async listPackages(): Promise<HarborPackageSummary[]> {
    const root = this.packagesRoot();
    if (!fs.existsSync(root)) {
      return [];
    }
    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    const finalizedTasks = await this.tasks.find({
      where: { status: 'finalized' },
      relations: ['project'],
      order: { updatedAt: 'DESC' },
    });
    const taskById = new Map(finalizedTasks.map((t) => [t.id, t]));

    const summaries: HarborPackageSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.tmp-')) {
        continue;
      }
      const match = /^(.+)-v(\d+)$/.exec(entry.name);
      if (!match) {
        continue;
      }
      const taskId = match[1];
      const taskVersion = Number(match[2]);
      const pkgDir = path.join(root, entry.name);
      const stat = await fs.promises.stat(pkgDir);
      const files = await this.collectPackageFiles(pkgDir, false);
      const task = taskById.get(taskId);
      summaries.push({
        packageId: entry.name,
        taskId,
        taskVersion,
        projectId: task?.projectId ?? null,
        projectName: task?.project?.name ?? null,
        title: task?.title ?? entry.name,
        category: task?.category ?? 'feature',
        difficulty: task?.difficulty ?? 'medium',
        status: task?.status ?? 'finalized',
        fileCount: files.length,
        createdAt: (task?.updatedAt ?? stat.mtime).toISOString(),
      });
    }
    return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getPackageDetails(packageId: string) {
    this.assertSafePackageId(packageId);
    const pkgDir = path.join(this.packagesRoot(), packageId);
    if (!fs.existsSync(pkgDir)) {
      throw new NotFoundException('Harbor package was not found.');
    }
    const match = /^(.+)-v(\d+)$/.exec(packageId);
    const taskId = match ? match[1] : packageId;
    const taskVersion = match ? Number(match[2]) : 1;
    const task = await this.tasks.findOneBy({ id: taskId });
    const files = await this.collectPackageFiles(pkgDir, true);
    return {
      packageId,
      taskId,
      taskVersion,
      title: task?.title ?? packageId,
      category: task?.category ?? 'feature',
      difficulty: task?.difficulty ?? 'medium',
      status: task?.status ?? 'finalized',
      files,
    };
  }

  /**
   * Builds a downloadable ZIP archive for a finalized Harbor package with
   * `instruction.md`, `task.toml`, `environment/Dockerfile`, `environment/repo/`,
   * `solution/solve.sh`, and `tests/` at the archive root so extracting it into
   * a directory produces a runnable Harbor task folder.
   */
  async createPackageZip(packageId: string): Promise<{ filename: string; buffer: Buffer }> {
    this.assertSafePackageId(packageId);
    const pkgDir = path.join(this.packagesRoot(), packageId);
    if (!fs.existsSync(pkgDir)) {
      throw new NotFoundException('Harbor package was not found.');
    }

    const entries: Array<{ path: string; data: Buffer; mode: number; mtime: Date }> = [];
    const seenPaths = new Set<string>();

    const walkDirectory = async (
      rootDir: string,
      prefix: string,
      filterEntry?: (fullPath: string) => boolean,
    ) => {
      const dirEntries = await fs.promises.readdir(rootDir, { withFileTypes: true });
      for (const entry of dirEntries.sort((a, b) => a.name.localeCompare(b.name))) {
        const fullPath = path.join(rootDir, entry.name);
        if (entry.isSymbolicLink() || entry.name === '.git') {
          continue;
        }
        if (filterEntry && !filterEntry(fullPath)) {
          continue;
        }
        const rel = prefix
          ? `${prefix}/${entry.name}`
          : path.relative(pkgDir, fullPath).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          await walkDirectory(fullPath, rel, filterEntry);
        } else if (entry.isFile() && !seenPaths.has(rel)) {
          seenPaths.add(rel);
          const [data, stat] = await Promise.all([
            fs.promises.readFile(fullPath),
            fs.promises.stat(fullPath),
          ]);
          const isExecutable = rel.endsWith('.sh') || (stat.mode & 0o111) !== 0;
          entries.push({
            path: rel,
            data,
            mode: isExecutable ? 0o755 : 0o644,
            mtime: stat.mtime,
          });
        }
      }
    };

    await walkDirectory(pkgDir, '');

    // Ensure environment/repo/ is populated if the package was finalized without it
    const hasRepoEntries = entries.some((entry) => entry.path.startsWith('environment/repo/'));
    if (!hasRepoEntries) {
      const match = /^(.+)-v(\d+)$/.exec(packageId);
      const taskId = match ? match[1] : packageId;
      const task = await this.tasks.findOneBy({ id: taskId });
      const firstBaseline = Array.isArray(task?.baselineManifest) ? task.baselineManifest[0] : undefined;
      if (firstBaseline && typeof firstBaseline.snapshotId === 'string') {
        const snapshot = await this.snapshots
          .createQueryBuilder('snapshot')
          .addSelect('snapshot.checkoutPath')
          .where('snapshot.id = :snapshotId', { snapshotId: firstBaseline.snapshotId })
          .getOne();
        if (snapshot?.checkoutPath && fs.existsSync(snapshot.checkoutPath)) {
          await walkDirectory(
            snapshot.checkoutPath,
            'environment/repo',
            (src) => this.shouldCopyRepoEntry(src),
          );
        }
      }
    }

    return {
      filename: `${packageId}.zip`,
      buffer: this.buildZipArchive(entries),
    };
  }

  private toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
    const year = Math.max(1980, date.getFullYear());
    const month = date.getMonth() + 1;
    const day = date.getDate();
    const hours = date.getHours();
    const minutes = date.getMinutes();
    const seconds = Math.floor(date.getSeconds() / 2);
    return {
      dosTime: (hours << 11) | (minutes << 5) | seconds,
      dosDate: ((year - 1980) << 9) | (month << 5) | day,
    };
  }

  private computeCrc32(data: Buffer): number {
    if (typeof (zlib as { crc32?: (buf: Buffer) => number }).crc32 === 'function') {
      return (zlib as { crc32: (buf: Buffer) => number }).crc32(data) >>> 0;
    }
    let crc = 0xffffffff;
    for (let i = 0; i < data.length; i += 1) {
      crc ^= data[i];
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  private buildZipArchive(
    entries: Array<{ path: string; data: Buffer; mode: number; mtime: Date }>,
  ): Buffer {
    const localChunks: Buffer[] = [];
    const centralChunks: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBytes = Buffer.from(entry.path, 'utf8');
      const crc = this.computeCrc32(entry.data);
      const deflated = zlib.deflateRawSync(entry.data);
      const useDeflate = deflated.length < entry.data.length;
      const payload = useDeflate ? deflated : entry.data;
      const method = useDeflate ? 8 : 0;
      const { dosTime, dosDate } = this.toDosDateTime(entry.mtime);

      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4);
      localHeader.writeUInt16LE(0x0800, 6);
      localHeader.writeUInt16LE(method, 8);
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(payload.length, 18);
      localHeader.writeUInt32LE(entry.data.length, 22);
      localHeader.writeUInt16LE(nameBytes.length, 26);
      localHeader.writeUInt16LE(0, 28);

      localChunks.push(localHeader, nameBytes, payload);

      const centralHeader = Buffer.alloc(46);
      centralHeader.writeUInt32LE(0x02014b50, 0);
      centralHeader.writeUInt16LE(0x031e, 4);
      centralHeader.writeUInt16LE(20, 6);
      centralHeader.writeUInt16LE(0x0800, 8);
      centralHeader.writeUInt16LE(method, 10);
      centralHeader.writeUInt16LE(dosTime, 12);
      centralHeader.writeUInt16LE(dosDate, 14);
      centralHeader.writeUInt32LE(crc, 16);
      centralHeader.writeUInt32LE(payload.length, 20);
      centralHeader.writeUInt32LE(entry.data.length, 24);
      centralHeader.writeUInt16LE(nameBytes.length, 28);
      centralHeader.writeUInt16LE(0, 30);
      centralHeader.writeUInt16LE(0, 32);
      centralHeader.writeUInt16LE(0, 34);
      centralHeader.writeUInt16LE(0, 36);
      centralHeader.writeUInt32LE((((0o100000 | (entry.mode & 0o777)) << 16) >>> 0), 38);
      centralHeader.writeUInt32LE(offset, 42);

      centralChunks.push(centralHeader, nameBytes);
      offset += localHeader.length + nameBytes.length + payload.length;
    }

    const centralDir = Buffer.concat(centralChunks);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localChunks, centralDir, eocd]);
  }

  private async collectPackageFiles(pkgDir: string, includeContent: boolean): Promise<HarborPackageFile[]> {
    const results: HarborPackageFile[] = [];
    const walk = async (dir: string) => {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const fullPath = path.join(dir, entry.name);
        const rel = path.relative(pkgDir, fullPath).replace(/\\/g, '/');
        if (rel === 'environment/repo' || rel.startsWith('environment/repo/')) {
          continue;
        }
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile()) {
          const stat = await fs.promises.stat(fullPath);
          const content = includeContent && stat.size <= 512_000
            ? await fs.promises.readFile(fullPath, 'utf8')
            : '';
          results.push({ path: rel, size: stat.size, content });
        }
      }
    };
    await walk(pkgDir);
    return results;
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

  private renderDockerfile(repoPath: string | null, hasPlaywrightTests = false): string {
    const pkgJsonPath = repoPath ? path.join(repoPath, 'package.json') : null;
    const hasPkgJson = pkgJsonPath ? fs.existsSync(pkgJsonPath) : false;
    const hasYarn = repoPath ? fs.existsSync(path.join(repoPath, 'yarn.lock')) : false;
    const hasPnpm = repoPath ? fs.existsSync(path.join(repoPath, 'pnpm-lock.yaml')) : false;
    const hasPy = repoPath
      ? fs.existsSync(path.join(repoPath, 'pyproject.toml')) || fs.existsSync(path.join(repoPath, 'requirements.txt'))
      : false;
    const hasGo = repoPath ? fs.existsSync(path.join(repoPath, 'go.mod')) : false;
    const hasCpp = repoPath
      ? fs.existsSync(path.join(repoPath, 'CMakeLists.txt'))
        || fs.existsSync(path.join(repoPath, 'meson.build'))
        || fs.existsSync(path.join(repoPath, 'Makefile'))
      : false;

    if (hasPkgJson && pkgJsonPath) {
      let declaredManager = '';
      let nubVersion = '0.8.3';
      let hasPlaywrightPackage = false;
      try {
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
          packageManager?: unknown;
          dependencies?: Record<string, unknown>;
          devDependencies?: Record<string, unknown>;
        };
        hasPlaywrightPackage = Boolean(
          pkgJson.dependencies?.['@playwright/test'] || pkgJson.devDependencies?.['@playwright/test'],
        );
        if (typeof pkgJson.packageManager === 'string') {
          const [name, rawVersion] = pkgJson.packageManager.split('@');
          declaredManager = name.trim();
          if (declaredManager === 'nub' && rawVersion && /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.]+)?$/.test(rawVersion.trim())) {
            nubVersion = rawVersion.trim();
          }
        }
      } catch {
        // Fall back to lockfile detection if package.json cannot be parsed.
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
        ...(hasPlaywrightTests
          ? [
              hasPlaywrightPackage
                ? 'RUN npx --yes playwright install --with-deps chromium'
                : 'RUN npm install --no-save @playwright/test && npx --yes playwright install --with-deps chromium',
            ]
          : []),
        'RUN git init -q && git config user.email "harbor@local" && git config user.name "Harbor" && git add -A && git commit -q -m "baseline"',
        '',
      ].join('\n');
    }

    if (hasPy) {
      const installCmd = repoPath && fs.existsSync(path.join(repoPath, 'requirements.txt'))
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
    if (/\bplaywright\s+test\b/.test(trimmed) && !trimmed.includes('--reporter')) {
      return `${trimmed} --reporter=list`;
    }
    return trimmed;
  }

  private isPlaywrightTestFile(filePath: string, content?: unknown): boolean {
    if (!/\.(spec|test)\.(ts|js|tsx|jsx|mts|mjs|cts|cjs)$/i.test(filePath)) {
      return false;
    }
    if (typeof content === 'string' && content.trim().length > 0) {
      return /['"]@playwright\/test['"]|['"]playwright['"]|\.\/playwright-cursor\b/.test(content);
    }
    return /(^|\/)(e2e|playwright)\//i.test(filePath);
  }

  private renderTestScript(
    testCommands: string[],
    extraTestFiles: string[],
    buildCommands: string[] = [],
    playwrightExtraFiles: string[] = [],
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
    const hasPlaywrightExtraFiles = playwrightExtraFiles.length > 0;
    const baseCommands = testCommands.length ? [...testCommands] : [];
    if (hasPlaywrightExtraFiles && !baseCommands.some((cmd) => /\bplaywright\b/.test(cmd))) {
      baseCommands.push('npx --yes playwright test --reporter=list');
    }
    const commands = (baseCommands.length ? baseCommands : ['echo "No test command configured"'])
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

  private fallbackSolveScript(reference: ReferenceSolutionEntity): string {
    return [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `# Reference solution v${reference.version}`,
      'echo "No solve_script recorded for this reference." >&2',
      'exit 1',
      '',
    ].join('\n');
  }
}
