import * as fs from 'fs';
import * as path from 'path';

export interface DetectedBuildAndTestCommands {
  build: string[];
  tests: string[];
  setup: string[][];
  buildArgs: string[][];
  testArgs: string[][];
}

export function dedupeCommandArgs(commands: string[][]): string[][] {
  const seen = new Set<string>();
  return commands.filter((args) => {
    const key = JSON.stringify(args);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function findProjectManifests(repositoryPath: string): string[] {
  const manifests = new Set([
    'package.json',
    'pyproject.toml',
    'requirements.txt',
    'pom.xml',
    'build.gradle',
    'build.gradle.kts',
    'go.mod',
    'Cargo.toml',
    'Makefile',
    'CMakeLists.txt',
    'meson.build',
  ]);
  const excludedDirectories = new Set([
    '.git',
    'node_modules',
    '.venv',
    'venv',
    '__pycache__',
    'dist',
    'build',
    'target',
    '.gradle',
    '.next',
    '.turbo',
    'examples',
    'example',
    'samples',
    'fixtures',
  ]);
  const found: string[] = [];
  const visit = (directory: string, depth: number) => {
    if (depth > 4) {
      return;
    }
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!excludedDirectories.has(entry.name)) {
          visit(entryPath, depth + 1);
        }
      } else if (entry.isFile() && manifests.has(entry.name)) {
        found.push(entryPath);
      }
    }
  };
  visit(repositoryPath, 0);
  return found.sort();
}

export function suggestBuildAndTestCommands(repositoryPath: string): DetectedBuildAndTestCommands {
  const build: string[] = [];
  const tests: string[] = [];
  const setup: string[][] = [];
  const buildArgs: string[][] = [];
  const testArgs: string[][] = [];
  const manifestFiles = findProjectManifests(repositoryPath);

  for (const manifest of manifestFiles) {
    if (path.basename(manifest) === 'package.json') {
      const packageDirectory = path.dirname(manifest);
      const prefix = path.relative(repositoryPath, packageDirectory).replace(/\\/g, '/');
      const packageJson = JSON.parse(fs.readFileSync(manifest, 'utf8')) as {
        packageManager?: string;
        scripts?: Record<string, unknown>;
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      const scripts = packageJson.scripts ?? {};
      const dependencies = { ...packageJson.dependencies, ...packageJson.devDependencies };
      const declaredPackageManager = typeof packageJson.packageManager === 'string'
        ? packageJson.packageManager.split('@')[0]
        : '';
      const packageManager = ['npm', 'pnpm', 'yarn', 'nub'].includes(declaredPackageManager)
        ? declaredPackageManager
        : fs.existsSync(path.join(packageDirectory, 'package-lock.json'))
          ? 'npm'
          : fs.existsSync(path.join(packageDirectory, 'pnpm-lock.yaml'))
            ? 'pnpm'
            : fs.existsSync(path.join(packageDirectory, 'yarn.lock'))
              ? 'yarn'
              : 'npm';
      const isRootManifest = !prefix || prefix === '.';
      if (!isRootManifest && setup.some((cmd) => cmd[0] === 'nub')) {
        continue;
      }
      const prefixArgs = prefix && prefix !== '.'
        ? ['--prefix', prefix]
        : [];
      if (packageManager === 'nub') {
        setup.push(['nub', 'install']);
      } else if (packageManager === 'npm') {
        setup.push(['npm', ...prefixArgs, 'install']);
      } else if (packageManager === 'pnpm') {
        setup.push([
          'pnpm',
          '--dir',
          prefix || '.',
          'install',
          fs.existsSync(path.join(packageDirectory, 'pnpm-lock.yaml')) ? '--frozen-lockfile' : '--no-frozen-lockfile',
        ]);
      } else {
        setup.push([
          'yarn',
          '--cwd',
          prefix || '.',
          'install',
          fs.existsSync(path.join(packageDirectory, '.yarnrc.yml')) ? '--immutable' : '--frozen-lockfile',
        ]);
      }
      if (typeof scripts.build === 'string') {
        build.push(packageManager === 'nub'
          ? 'nub run build'
          : `${packageManager}${prefix ? ` --prefix ${prefix}` : ''} run build`);
        buildArgs.push(packageManager === 'nub'
          ? ['nub', 'run', 'build']
          : packageManager === 'npm'
            ? ['npm', ...prefixArgs, 'run', 'build']
            : [packageManager, ...(packageManager === 'pnpm'
              ? ['--dir', prefix || '.', 'run', 'build']
              : ['--cwd', prefix || '.', 'run', 'build'])]);
      }
      if (typeof scripts.test === 'string') {
        const isJest = /\bjest\b/i.test(scripts.test);
        const jestFlags = isJest
          ? (packageManager === 'yarn' ? ['--forceExit', '--runInBand'] : ['--', '--forceExit', '--runInBand'])
          : [];
        const testCommand = packageManager === 'nub'
          ? 'nub run test'
          : `${packageManager}${prefix ? ` --prefix ${prefix}` : ''} test${jestFlags.length ? ` ${jestFlags.join(' ')}` : ''}`;
        tests.push(testCommand);
        testArgs.push(packageManager === 'nub'
          ? ['nub', 'run', 'test']
          : packageManager === 'npm'
            ? ['npm', ...prefixArgs, 'test', ...jestFlags]
            : [packageManager, ...(packageManager === 'pnpm'
              ? ['--dir', prefix || '.', 'test', ...jestFlags]
              : ['--cwd', prefix || '.', 'test', ...jestFlags])]);
      } else if (dependencies.vitest
        || ['vitest.config.js', 'vitest.config.ts', 'vitest.config.mjs', 'vitest.config.mts']
          .some((configFile) => fs.existsSync(path.join(packageDirectory, configFile)))) {
        tests.push(packageManager === 'nub'
          ? 'nub exec --node vitest run'
          : `${packageManager}${prefix ? ` --prefix ${prefix}` : ''} exec vitest${packageManager === 'npm' ? ' --' : ''} run`);
        testArgs.push(packageManager === 'nub'
          ? ['nub', 'exec', '--node', 'vitest', 'run']
          : packageManager === 'npm'
            ? ['npm', ...prefixArgs, 'exec', 'vitest', '--', 'run']
            : packageManager === 'pnpm'
              ? ['pnpm', '--dir', prefix || '.', 'exec', 'vitest', 'run']
              : ['yarn', '--cwd', prefix || '.', 'vitest', 'run']);
      } else if (dependencies['@playwright/test']
        || ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs']
          .some((configFile) => fs.existsSync(path.join(packageDirectory, configFile)))) {
        const hasE2eScript = typeof scripts['test:e2e'] === 'string';
        if (hasE2eScript) {
          tests.push(packageManager === 'nub'
            ? 'nub run test:e2e'
            : `${packageManager}${prefix ? ` --prefix ${prefix}` : ''} run test:e2e`);
          testArgs.push(packageManager === 'nub'
            ? ['nub', 'run', 'test:e2e']
            : packageManager === 'npm'
              ? ['npm', ...prefixArgs, 'run', 'test:e2e']
              : [packageManager, ...(packageManager === 'pnpm'
                ? ['--dir', prefix || '.', 'run', 'test:e2e']
                : ['--cwd', prefix || '.', 'run', 'test:e2e'])]);
        } else {
          tests.push(packageManager === 'nub'
            ? 'nub exec --node playwright test'
            : `${packageManager}${prefix ? ` --prefix ${prefix}` : ''} exec playwright${packageManager === 'npm' ? ' --' : ''} test`);
          testArgs.push(packageManager === 'nub'
            ? ['nub', 'exec', '--node', 'playwright', 'test']
            : packageManager === 'npm'
              ? ['npm', ...prefixArgs, 'exec', 'playwright', '--', 'test']
              : packageManager === 'pnpm'
                ? ['pnpm', '--dir', prefix || '.', 'exec', 'playwright', 'test']
                : ['yarn', '--cwd', prefix || '.', 'playwright', 'test']);
        }
      }
      continue;
    }

    const projectDirectory = path.dirname(manifest);
    const prefix = path.relative(repositoryPath, projectDirectory).replace(/\\/g, '/');
    if (path.basename(manifest) === 'pyproject.toml'
      || path.basename(manifest) === 'requirements.txt') {
      const virtualEnv = prefix && prefix !== '.'
        ? path.posix.join(prefix, '.venv')
        : '.venv';
      setup.push(['python3', '-m', 'venv', '--system-site-packages', virtualEnv]);
      if (path.basename(manifest) === 'requirements.txt') {
        setup.push(['python3', '-m', 'pip', 'install', '-r', path.posix.join(prefix || '.', 'requirements.txt')]);
      } else {
        setup.push(['python3', '-m', 'pip', 'install', '-e', prefix || '.']);
      }
      build.push(`python -m compileall -q ${prefix || '.'}`);
      buildArgs.push(['python', '-m', 'compileall', '-q', prefix || '.']);
      if (fs.existsSync(path.join(projectDirectory, 'tests'))
        || fs.existsSync(path.join(projectDirectory, 'test'))) {
        tests.push(`python -m pytest ${prefix || '.'}`);
        testArgs.push(['python', '-m', 'pytest', prefix || '.']);
      }
    } else if (path.basename(manifest) === 'go.mod') {
      build.push(`go build ${prefix || '.'}`);
      buildArgs.push(['go', 'build', prefix || '.']);
      tests.push(`go test ${prefix || './...'}`);
      testArgs.push(['go', 'test', prefix ? `${prefix}/...` : './...']);
    } else if (path.basename(manifest) === 'Cargo.toml') {
      build.push(`cargo build --manifest-path ${path.posix.join(prefix || '.', 'Cargo.toml')}`);
      buildArgs.push(['cargo', 'build', '--manifest-path', path.posix.join(prefix || '.', 'Cargo.toml')]);
      tests.push(`cargo test --manifest-path ${path.posix.join(prefix || '.', 'Cargo.toml')}`);
      testArgs.push(['cargo', 'test', '--manifest-path', path.posix.join(prefix || '.', 'Cargo.toml')]);
    } else if (path.basename(manifest) === 'pom.xml') {
      build.push(`mvn -f ${path.posix.join(prefix || '.', 'pom.xml')} package`);
      buildArgs.push(['mvn', '-f', path.posix.join(prefix || '.', 'pom.xml'), 'package']);
      tests.push(`mvn -f ${path.posix.join(prefix || '.', 'pom.xml')} test`);
      testArgs.push(['mvn', '-f', path.posix.join(prefix || '.', 'pom.xml'), 'test']);
    } else if (path.basename(manifest) === 'build.gradle'
      || path.basename(manifest) === 'build.gradle.kts') {
      const gradlePrefix = prefix && prefix !== '.' ? ['-p', prefix] : [];
      build.push(`gradle${gradlePrefix.length ? ` ${gradlePrefix.join(' ')}` : ''} build`);
      buildArgs.push(['gradle', ...gradlePrefix, 'build']);
      tests.push(`gradle${gradlePrefix.length ? ` ${gradlePrefix.join(' ')}` : ''} test`);
      testArgs.push(['gradle', ...gradlePrefix, 'test']);
    } else if (path.basename(manifest) === 'Makefile') {
      const makePrefix = prefix && prefix !== '.' ? ['-C', prefix] : [];
      build.push(`make${makePrefix.length ? ` ${makePrefix.join(' ')}` : ''} build`);
      buildArgs.push(['make', ...makePrefix, 'build']);
      tests.push(`make${makePrefix.length ? ` ${makePrefix.join(' ')}` : ''} test`);
      testArgs.push(['make', ...makePrefix, 'test']);
    } else if (path.basename(manifest) === 'CMakeLists.txt') {
      const isRootManifest = !prefix || prefix === '.';
      if (!isRootManifest && manifestFiles.some((m) => path.basename(m) === 'CMakeLists.txt' && path.dirname(m) === repositoryPath)) {
        continue;
      }
      const srcDir = prefix || '.';
      const buildDir = prefix && prefix !== '.' ? path.posix.join(prefix, 'build-cmake') : 'build-cmake';
      build.push(`cmake -S ${srcDir} -B ${buildDir} -G Ninja`);
      buildArgs.push(['cmake', '-S', srcDir, '-B', buildDir, '-G', 'Ninja']);
      build.push(`cmake --build ${buildDir}`);
      buildArgs.push(['cmake', '--build', buildDir]);
      tests.push(`ctest --test-dir ${buildDir} --output-on-failure`);
      testArgs.push(['ctest', '--test-dir', buildDir, '--output-on-failure']);
    } else if (path.basename(manifest) === 'meson.build') {
      if (fs.existsSync(path.join(projectDirectory, 'CMakeLists.txt'))) {
        continue;
      }
      const srcDir = prefix || '.';
      const buildDir = prefix && prefix !== '.' ? path.posix.join(prefix, 'build-meson') : 'build-meson';
      build.push(`meson setup ${buildDir} ${srcDir}`);
      buildArgs.push(['meson', 'setup', buildDir, srcDir]);
      build.push(`meson compile -C ${buildDir}`);
      buildArgs.push(['meson', 'compile', '-C', buildDir]);
      tests.push(`meson test -C ${buildDir}`);
      testArgs.push(['meson', 'test', '-C', buildDir]);
    }
  }
  return { build, tests, setup, buildArgs, testArgs };
}
