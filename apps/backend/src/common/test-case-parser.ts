import * as fs from 'fs';
import * as path from 'path';

export type TestCaseResultStatus = 'passed' | 'failed' | 'skipped' | 'not_run';

export interface RunnerTestCase {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
}

export interface ExtractedTestCase {
  id: string;
  title: string;
  description: string;
  filePath: string;
  line: number;
  code: string;
  result: TestCaseResultStatus;
}

export function parseRunnerTestCases(
  repositories: Array<Record<string, unknown>>,
  scope: 'all' | 'public' | 'hidden' = 'all',
): RunnerTestCase[] {
  const cases: RunnerTestCase[] = [];
  const seen = new Set<string>();
  const stripAnsi = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');
  const pushCase = (name: string, status: 'passed' | 'failed' | 'skipped') => {
    const cleaned = name.trim();
    if (!cleaned || seen.has(`${status}:${cleaned}`)) return;
    seen.add(`${status}:${cleaned}`);
    cases.push({ name: cleaned, status });
  };

  for (const repo of repositories) {
    const commandBuckets = [
      ...(scope !== 'hidden' && Array.isArray(repo.tests) ? (repo.tests as Array<Record<string, unknown>>) : []),
      ...(scope !== 'hidden' && Array.isArray(repo.public_tests) ? (repo.public_tests as Array<Record<string, unknown>>) : []),
      ...(scope !== 'public' && Array.isArray(repo.hidden_tests) ? (repo.hidden_tests as Array<Record<string, unknown>>) : []),
    ];
    for (const cmd of commandBuckets) {
      const raw = stripAnsi(
        `${typeof cmd.stdout === 'string' ? cmd.stdout : ''}\n${typeof cmd.stderr === 'string' ? cmd.stderr : ''}`,
      );
      for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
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
        const pytestMatch = line.match(/^([^\s]+::[^\s]+)\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b/);
        if (pytestMatch) {
          const state = pytestMatch[2];
          pushCase(
            pytestMatch[1],
            state === 'PASSED' || state === 'XPASS'
              ? 'passed'
              : state === 'SKIPPED' || state === 'XFAIL'
                ? 'skipped'
                : 'failed',
          );
          continue;
        }
        const goMatch = line.match(/^---\s+(PASS|FAIL|SKIP):\s+([^\s]+)/);
        if (goMatch) {
          pushCase(
            goMatch[2],
            goMatch[1] === 'PASS' ? 'passed' : goMatch[1] === 'SKIP' ? 'skipped' : 'failed',
          );
          continue;
        }
        const ctestMatch = line.match(/Test\s+#\d+:\s+([^\s.]+).*?\b(Passed|Failed|Skipped)\b/i);
        if (ctestMatch) {
          const state = ctestMatch[2].toLowerCase();
          pushCase(
            ctestMatch[1],
            state === 'passed' ? 'passed' : state === 'skipped' ? 'skipped' : 'failed',
          );
        }
      }
    }
  }
  return cases;
}

export function extractWorkspaceTestCases(options: {
  checkoutPath: string;
  testFiles: string[];
  runnerCases: RunnerTestCase[];
  overallStatus: string;
}): ExtractedTestCase[] {
  const { checkoutPath, testFiles, runnerCases, overallStatus } = options;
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

  const resolveStatus = (filePath: string, title: string): TestCaseResultStatus => {
    const exact = byTitle.get(title.toLowerCase()) ?? byTitle.get(`${filePath}::${title}`.toLowerCase());
    if (exact) return exact;
    for (const [fileKey, status] of byFile.entries()) {
      if (filePath === fileKey || filePath.endsWith(`/${fileKey}`) || filePath.endsWith(fileKey)) {
        return status;
      }
    }
    if (overallStatus === 'passed' || overallStatus === 'completed') return 'passed';
    if (overallStatus === 'failed') return 'failed';
    return 'not_run';
  };

  const extracted: ExtractedTestCase[] = [];
  const jsTestPattern = /^\s*(?:it|test)(?:\.(?:only|skip|todo|concurrent|each(?:\([^)]*\))?))?\s*\(\s*(['"`])((?:\\.|(?!\1).)+)\1/;
  const pyTestPattern = /^\s*(?:async\s+)?def\s+(test_[A-Za-z0-9_]+)\s*\(/;
  const goTestPattern = /^\s*func\s+(Test[A-Za-z0-9_]+)\s*\(/;

  const uniqueFiles = Array.from(new Set(testFiles));
  for (const relPath of uniqueFiles) {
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
    }
  }
  return extracted;
}

export function extractExistingFeaturesFromAnalysis(
  analysis: { summary?: Record<string, unknown> | null; report?: Record<string, unknown> | null } | null | undefined,
): Array<Record<string, unknown>> {
  if (!analysis) return [];
  const summary = analysis.summary ?? {};
  const report = analysis.report ?? {};
  if (Array.isArray(summary.ai_existing_features) && summary.ai_existing_features.length > 0) {
    return summary.ai_existing_features as Array<Record<string, unknown>>;
  }
  if (Array.isArray(report.ai_existing_features) && report.ai_existing_features.length > 0) {
    return report.ai_existing_features as Array<Record<string, unknown>>;
  }
  if (Array.isArray(summary.existing_features) && summary.existing_features.length > 0) {
    return summary.existing_features as Array<Record<string, unknown>>;
  }
  if (Array.isArray(report.existing_features) && report.existing_features.length > 0) {
    return report.existing_features as Array<Record<string, unknown>>;
  }
  return [];
}
