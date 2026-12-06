import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Code2, FlaskConical, RefreshCw, Terminal } from 'lucide-react';
import { useNavigate, useParams } from 'react-router-dom';
import type { HarborRunEntry } from './LeaderboardPage';
import { RemoteTestCasesByFeature } from './TestCasesByFeatureAccordion';

interface HarborPackageRunArtifacts {
  packageId: string;
  title: string;
  status: 'queued' | 'running' | 'passed' | 'failed';
  score: number | null;
  error: string | null;
  containerName: string | null;
  gitDiff: string;
  changedFiles: string[];
  files: Array<{ path: string; size: number; content: string }>;
}

interface HarborRunArtifactsResponse {
  jobId: string;
  containerName?: string | null;
  gitDiff: string;
  changedFiles?: string[];
  files: Array<{ path: string; size: number; content: string }>;
  packages?: HarborPackageRunArtifacts[];
}

const JOB_RUNNER_TAB_ID = '__runner__';

function isEssentialHarborFile(filePath: string): boolean {
  const normalized = filePath.replace(/^runs\/[^/]+\/[^/]+\//, '');
  if (normalized.startsWith('runs/')) return false;
  return (
    normalized === 'verifier/test-stdout.txt'
    || normalized === 'live/logs/verifier/test-stdout.txt'
    || normalized === 'verifier/reward.txt'
    || normalized === 'agent/antigravity-stream.jsonl'
    || normalized === 'live/logs/agent/antigravity-stream.jsonl'
    || normalized.endsWith('.err')
    || normalized.endsWith('exception.txt')
    || normalized === 'agent_diff.patch'
    || normalized === 'runner.log'
    || normalized === 'trial.log'
  );
}

function stripAnsiCodes(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\[(?:\d{1,3}(?:;\d{1,3})*)m/g, '');
}

function formatHarborJsonlLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return '';
  try {
    const payload = JSON.parse(trimmed) as Record<string, any>;
    if (payload?.event === 'init' && payload.init && typeof payload.init === 'object') {
      const model = payload.init.model ?? 'agent';
      const cwd = payload.init.cwd ?? '/workspace';
      return `[init] model=${model} cwd=${cwd}`;
    }
    const step = payload?.step_update;
    if (step && typeof step === 'object') {
      const idx = step.step_index ?? '?';
      const state = step.state ?? '';
      const stepType = step.step_type ?? '';
      if (stepType === 'tool') {
        const toolName = step.tool_name ?? 'tool';
        const params = step.tool_info?.parameters ?? {};
        const targetRaw = params.Path ?? params.CommandLine ?? '';
        const target = typeof targetRaw === 'string' && targetRaw.length > 120
          ? `${targetRaw.slice(0, 117)}...`
          : targetRaw;
        const dur = typeof step.duration_seconds === 'number' ? ` (${step.duration_seconds.toFixed(2)}s)` : '';
        return `[step ${idx}] ${toolName}${target ? ` ${target}` : ''} [${state}]${dur}`;
      }
      if (stepType === 'agent_response') {
        const dur = typeof step.duration_seconds === 'number' ? ` (${step.duration_seconds.toFixed(1)}s)` : '';
        return `[step ${idx}] agent_response [${state}]${dur}`;
      }
      return `[step ${idx}] ${stepType} [${state}]`;
    }
    return trimmed;
  } catch {
    return line;
  }
}

function formatHarborLogContent(filePath: string, content: string): string {
  if (!content) return '';
  if (filePath.endsWith('.jsonl')) {
    const formatted = content
      .split(/\r?\n/)
      .map(formatHarborJsonlLine)
      .filter(Boolean)
      .join('\n');
    return formatted || content;
  }
  return stripAnsiCodes(content);
}

type HarborVerifierSection = {
  phase: 'build' | 'tests';
  command: string;
  output: string;
  status: 'passed' | 'failed' | 'running';
};

function parseHarborVerifierSections(
  stdout: string,
  rewardText: string | null,
  isRunning: boolean,
): HarborVerifierSection[] {
  const clean = stripAnsiCodes(stdout);
  const markerRegex = /^=== \[Harbor Verifier\] (Build|Test): (.+?) ===$/gm;
  const matches = Array.from(clean.matchAll(markerRegex));
  if (!matches.length) return [];

  const rewardPassed = rewardText?.trim() === '1';
  const rewardFailed = rewardText?.trim() === '0';
  const sections: HarborVerifierSection[] = [];

  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const phase = match[1] === 'Build' ? 'build' : 'tests';
    const command = match[2].trim();
    const start = (match.index ?? 0) + match[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? clean.length) : clean.length;
    const output = clean.slice(start, end).trim();
    const hasNext = i + 1 < matches.length;

    let status: 'passed' | 'failed' | 'running' = 'running';
    if (isRunning && !hasNext) {
      status = 'running';
    } else if (rewardPassed) {
      status = 'passed';
    } else if (phase === 'build' && matches.some((m, idx) => idx > i && m[1] === 'Test')) {
      status = 'passed';
    } else if (rewardFailed || !isRunning) {
      status = hasNext ? 'passed' : 'failed';
    }
    sections.push({ phase, command, output, status });
  }
  return sections;
}

function pickPreferredFilePath(files: Array<{ path: string }>, current?: string): string {
  const livePreferred =
    files.find(f => f.path.endsWith('verifier/test-stdout.txt'))
    ?? files.find(f => f.path === 'live/logs/verifier/test-stdout.txt')
    ?? files.find(f => f.path === 'live/logs/agent/antigravity-stream.jsonl')
    ?? files.find(f => f.path.startsWith('live/logs/agent/'))
    ?? files.find(f => f.path.endsWith('exception.txt'))
    ?? files.find(f => f.path === 'trial.log' || f.path.endsWith('/trial.log'));

  if (current && current !== 'runner.log' && files.some(f => f.path === current)) {
    return current;
  }
  const preferred = livePreferred ?? files.find(f => f.path === 'runner.log') ?? files[0];
  return preferred?.path ?? '';
}

export function HarborRunDetailsPage({ apiUrl }: { apiUrl: string }) {
  const { jobId } = useParams<{ jobId: string }>();
  const navigate = useNavigate();

  const [run, setRun] = useState<HarborRunEntry | null>(null);
  const [artifacts, setArtifacts] = useState<HarborRunArtifactsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<'logs' | 'diff'>('logs');
  const [activePackageId, setActivePackageId] = useState<string>('');
  const [selectedFilePath, setSelectedFilePath] = useState<string>('');
  const logViewerRef = useRef<HTMLDivElement | null>(null);
  const pollingInFlightRef = useRef(false);

  const loadDetails = async (silent = false) => {
    if (!jobId) return;
    if (silent && pollingInFlightRef.current) return;
    pollingInFlightRef.current = true;
    if (!silent) setLoading(true);
    setError('');
    try {
      const runsPromise = fetch(`${apiUrl}/harbor/runs`)
        .then(r => (r.ok ? r.json() : []))
        .then(runsRes => {
          const foundRun = Array.isArray(runsRes)
            ? (runsRes as HarborRunEntry[]).find(item => item.jobId === jobId) ?? null
            : null;
          setRun(foundRun);
          return foundRun;
        });

      const artifactsPromise = fetch(`${apiUrl}/harbor/runs/${encodeURIComponent(jobId)}/artifacts`)
        .then(async r => {
          if (!r.ok) {
            const body = await r.json().catch(() => null);
            throw new Error(body?.message ?? `Failed to load Harbor artifacts (${r.status}).`);
          }
          return r.json() as Promise<HarborRunArtifactsResponse>;
        });

      await runsPromise;
      if (!silent) setLoading(false);

      const artifactsRes = await artifactsPromise;
      setArtifacts(artifactsRes);

      const packageSpaces = artifactsRes.packages ?? [];
      if (packageSpaces.length > 1) {
        setActivePackageId(current => {
          if (current === JOB_RUNNER_TAB_ID) return current;
          if (current && packageSpaces.some(p => p.packageId === current)) return current;
          return packageSpaces[0].packageId;
        });
      }

      const files = artifactsRes.files ?? [];
      setSelectedFilePath(current => pickPreferredFilePath(files, current));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load Harbor run details.');
    } finally {
      pollingInFlightRef.current = false;
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    void loadDetails();
  }, [jobId, apiUrl]);

  const isRunning = run?.status === 'running' || run?.status === 'queued';

  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => {
      void loadDetails(true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [isRunning, jobId, apiUrl]);

  const packageSpaces = artifacts?.packages ?? [];
  const hasMultiplePackages = packageSpaces.length > 1;

  const activePackageSpace = useMemo(() => {
    if (!hasMultiplePackages) return null;
    if (activePackageId === JOB_RUNNER_TAB_ID) return null;
    return packageSpaces.find(p => p.packageId === activePackageId) ?? packageSpaces[0] ?? null;
  }, [hasMultiplePackages, packageSpaces, activePackageId]);

  const jobLevelFiles = useMemo(() => {
    const allFiles = artifacts?.files ?? [];
    if (!hasMultiplePackages) return allFiles;
    const packageFilePaths = new Set(packageSpaces.flatMap(pkg => pkg.files.map(f => f.path)));
    return allFiles.filter(f => !packageFilePaths.has(f.path));
  }, [artifacts?.files, hasMultiplePackages, packageSpaces]);

  const scopedFiles = useMemo(() => {
    if (!hasMultiplePackages) return artifacts?.files ?? [];
    if (activePackageId === JOB_RUNNER_TAB_ID) return jobLevelFiles;
    return activePackageSpace?.files ?? [];
  }, [hasMultiplePackages, artifacts?.files, activePackageId, jobLevelFiles, activePackageSpace]);

  const essentialFiles = useMemo(() => {
    const filtered = scopedFiles.filter(f => isEssentialHarborFile(f.path));
    return filtered.length > 0 ? filtered : scopedFiles;
  }, [scopedFiles]);

  const visibleFiles = essentialFiles;

  const scopedGitDiff = hasMultiplePackages
    ? (activePackageId === JOB_RUNNER_TAB_ID ? '' : (activePackageSpace?.gitDiff ?? ''))
    : (artifacts?.gitDiff ?? '');

  const scopedChangedFiles = hasMultiplePackages
    ? (activePackageId === JOB_RUNNER_TAB_ID ? [] : (activePackageSpace?.changedFiles ?? []))
    : (artifacts?.changedFiles ?? []);

  useEffect(() => {
    setSelectedFilePath(current => pickPreferredFilePath(visibleFiles, current));
  }, [activePackageId, visibleFiles]);

  const activeFile = useMemo(() => {
    return visibleFiles.find(f => f.path === selectedFilePath) ?? visibleFiles[0] ?? null;
  }, [visibleFiles, selectedFilePath]);

  useEffect(() => {
    if (activeTab === 'logs' && logViewerRef.current) {
      logViewerRef.current.scrollTop = logViewerRef.current.scrollHeight;
    }
  }, [activeFile?.content, activeTab]);

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>{run ? `${run.agentName} · ${run.modelName}` : 'Harbor Run Details'}</h1>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="button" className="secondary-button" onClick={() => navigate('/benchmarks?tab=harbor')}>
            <ArrowLeft size={15} /> Back to Benchmarks
          </button>
          <button type="button" className="secondary-button" onClick={() => void loadDetails()} disabled={loading}>
            <RefreshCw size={15} /> Refresh
          </button>
          {jobId && (
            !isRunning ? (
              <a
                className="secondary-button"
                href={`/ide/harbor/${encodeURIComponent(jobId)}${activePackageSpace?.packageId ? `?packageId=${encodeURIComponent(activePackageSpace.packageId)}` : ''}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Code2 size={15} /> Open in IDE
              </a>
            ) : (
              <button
                type="button"
                className="secondary-button"
                disabled
                title="Available once Harbor run completes"
              >
                <Code2 size={15} /> Open in IDE
              </button>
            )
          )}
        </div>
      </div>

      {error && <div className="inline-notice error" role="alert">{error}</div>}

      {run && (
        <div className="harbor-metric-grid">
          <div className="metric-card">
            <span>Status</span>
            <strong style={{
              color: run.status === 'passed' ? '#247044' : run.status === 'failed' ? '#b42318' : '#986d12',
              textTransform: 'capitalize',
            }}>
              {run.status}
            </strong>
            <small>{isRunning ? 'Live polling every 2s' : 'Completed'}</small>
          </div>
          <div className="metric-card">
            <span>Score</span>
            <strong style={{ color: run.score > 0 ? '#247044' : undefined }}>{run.score}%</strong>
            <small>{run.passedTasks} / {run.totalTasks} tasks</small>
          </div>
          <div className="metric-card">
            <span>Duration</span>
            <strong>{run.durationSeconds ? `${run.durationSeconds}s` : '—'}</strong>
            <small>{new Date(run.startedAt).toLocaleString()}</small>
          </div>
          <div className="metric-card">
            <span>Harbor Agent</span>
            <strong className="harbor-metric-text" title={run.harborAgent}>{run.harborAgent}</strong>
            <small>{run.provider}</small>
          </div>
          <div className="metric-card">
            <span>Container</span>
            <strong className="harbor-metric-text" title={artifacts?.containerName || (!artifacts ? 'Checking…' : 'Not active')}>
              {artifacts?.containerName || (!artifacts ? 'Checking…' : 'Not active')}
            </strong>
            <small className="harbor-metric-sub" title={run.packageId || 'Adhoc'}>{run.packageId || 'Adhoc'}</small>
          </div>
        </div>
      )}

      {hasMultiplePackages && (
        <nav
          className="filter-pills"
          role="tablist"
          aria-label="Selected packages"
          style={{ flexWrap: 'wrap', gap: '8px' }}
        >
          {packageSpaces.map((pkg, index) => {
            const isSelected = activePackageSpace?.packageId === pkg.packageId && activePackageId !== JOB_RUNNER_TAB_ID;
            const statusColor =
              pkg.status === 'passed'
                ? '#12b76a'
                : pkg.status === 'failed'
                  ? '#f04438'
                  : pkg.status === 'running'
                    ? '#1570ef'
                    : '#98a2b3';
            return (
              <button
                key={pkg.packageId}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`pill-button ${isSelected ? 'active' : ''}`}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}
                onClick={() => setActivePackageId(pkg.packageId)}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    backgroundColor: statusColor,
                    flexShrink: 0,
                  }}
                />
                <span>{pkg.title || `Package ${index + 1}`}</span>
                <span style={{ fontSize: '0.75rem', opacity: 0.78 }}>
                  {pkg.score !== null ? `${pkg.score}%` : pkg.status}
                </span>
              </button>
            );
          })}
          {jobLevelFiles.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={activePackageId === JOB_RUNNER_TAB_ID}
              className={`pill-button ${activePackageId === JOB_RUNNER_TAB_ID ? 'active' : ''}`}
              style={{ cursor: 'pointer' }}
              onClick={() => setActivePackageId(JOB_RUNNER_TAB_ID)}
            >
              Job Runner ({jobLevelFiles.length})
            </button>
          )}
        </nav>
      )}

      <section className="panel" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {hasMultiplePackages && activePackageSpace && activePackageId !== JOB_RUNNER_TAB_ID && (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '10px',
              padding: '10px 12px',
              borderRadius: '8px',
              background: '#f8fafc',
              border: '1px solid #eaecf0',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
              <strong style={{ fontSize: '0.95rem', color: '#101828' }}>{activePackageSpace.title}</strong>
              <code style={{ fontSize: '0.75rem', color: '#667085' }}>{activePackageSpace.packageId}</code>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', fontSize: '0.82rem', color: '#475467' }}>
              <span>
                Status: <strong>{activePackageSpace.status}</strong>
              </span>
              {activePackageSpace.score !== null && (
                <span>
                  Score: <strong style={{ color: activePackageSpace.score > 0 ? '#247044' : undefined }}>{activePackageSpace.score}%</strong>
                </span>
              )}
              {activePackageSpace.containerName && (
                <span>
                  Container: <code>{activePackageSpace.containerName}</code>
                </span>
              )}
            </div>
          </div>
        )}

        {hasMultiplePackages && activePackageSpace?.error && activePackageId !== JOB_RUNNER_TAB_ID && (
          <div className="inline-notice error" role="alert">
            {activePackageSpace.error}
          </div>
        )}

        <div className="panel-head" style={{ alignItems: 'center' }}>
          <div className="filter-pills" role="tablist" aria-label="Run inspection view">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'logs'}
              className={`pill-button ${activeTab === 'logs' ? 'active' : ''}`}
              onClick={() => setActiveTab('logs')}
            >
              <Terminal size={14} style={{ marginRight: 6, verticalAlign: 'text-bottom' }} />
              Live Logs ({visibleFiles.length})
            </button>
            {(!hasMultiplePackages || activePackageId !== JOB_RUNNER_TAB_ID) && (
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'diff'}
                className={`pill-button ${activeTab === 'diff' ? 'active' : ''}`}
                onClick={() => setActiveTab('diff')}
              >
                <FlaskConical size={14} style={{ marginRight: 6, verticalAlign: 'text-bottom' }} />
                Detailed Test Execution &amp; Diff ({scopedChangedFiles.length} files)
              </button>
            )}
          </div>
        </div>

        {!artifacts ? (
          <div className="empty-state compact">
            {error ? 'Could not load artifacts for this run.' : 'Loading live logs, test results, and diff…'}
          </div>
        ) : activeTab === 'logs' || (hasMultiplePackages && activePackageId === JOB_RUNNER_TAB_ID) ? (
          <>
            <div className="diff-file-tabs" style={{ overflowX: 'auto', flexWrap: 'wrap' }}>
              {visibleFiles.map(file => {
                const label = file.path.replace(/^runs\/[^/]+\/[^/]+\//, '');
                return (
                  <button
                    key={file.path}
                    type="button"
                    className={`diff-file-tab ${activeFile?.path === file.path ? 'selected' : ''}`}
                    onClick={() => setSelectedFilePath(file.path)}
                  >
                    <code>{label}</code>
                  </button>
                );
              })}
            </div>
            <div
              ref={logViewerRef}
              className="solve-script-viewer"
              style={{ maxHeight: '65vh', minHeight: '360px', padding: '14px', overflowY: 'auto' }}
            >
              {activeFile ? (
                <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: '#eaecf0', fontSize: '0.8rem', lineHeight: 1.5 }}>
                  {formatHarborLogContent(activeFile.path, activeFile.content) || '(empty file)'}
                </pre>
              ) : (
                <div className="empty-state compact" style={{ color: '#98a2b3' }}>
                  {hasMultiplePackages && activePackageSpace
                    ? `No log or test output files captured yet for ${activePackageSpace.title}.`
                    : 'No log or test output files captured yet.'}
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            {jobId && (
              <div style={{ marginBottom: 4 }}>
                <RemoteTestCasesByFeature
                  endpoint={`${apiUrl}/harbor/runs/${encodeURIComponent(jobId)}/test-cases${activePackageSpace?.packageId ? `?packageId=${encodeURIComponent(activePackageSpace.packageId)}` : ''}`}
                  refreshKey={`${jobId}:${activePackageSpace?.packageId ?? ''}:${activePackageSpace?.status ?? run?.status ?? ''}`}
                  defaultOpen
                />
              </div>
            )}
            {(() => {
              const verifierStdout = scopedFiles.find(f => f.path.endsWith('verifier/test-stdout.txt'))?.content ?? '';
              const verifierStderr = scopedFiles.find(f => f.path.endsWith('verifier/test-stderr.txt'))?.content ?? '';
              const rewardText = scopedFiles.find(f => f.path.endsWith('verifier/reward.txt'))?.content ?? null;
              const exceptionFile = scopedFiles.find(f => f.path.endsWith('exception.txt'));
              const sections = parseHarborVerifierSections(verifierStdout, rewardText, Boolean(isRunning));

              if (!verifierStdout && !verifierStderr && !exceptionFile && !sections.length) {
                return null;
              }

              const buildSections = sections.filter(s => s.phase === 'build');
              const testSections = sections.filter(s => s.phase === 'tests');
              const buildStatus = buildSections.length === 0
                ? null
                : buildSections.some(s => s.status === 'failed')
                  ? 'failed'
                  : buildSections.some(s => s.status === 'running')
                    ? 'running'
                    : 'passed';
              const testStatus = testSections.length === 0
                ? (buildStatus === 'failed' ? 'blocked' : null)
                : testSections.some(s => s.status === 'failed')
                  ? 'failed'
                  : testSections.some(s => s.status === 'running')
                    ? 'running'
                    : 'passed';
              const overallLabel = rewardText?.trim() === '1'
                ? 'passed'
                : rewardText?.trim() === '0'
                  ? 'failed'
                  : run?.status ?? 'running';

              return (
                <div className="reference-execution-evidence" style={{ marginBottom: 12 }}>
                  <details className="reference-repository-evidence" open>
                    <summary>
                      {activePackageSpace?.title ?? run?.taskTitle ?? 'Harbor verification'} · {overallLabel}
                    </summary>
                    {sections.length > 0 ? (
                      <>
                        <section className="reference-command-evidence">
                          <h4>build{buildStatus ? ` · ${buildStatus}` : ''}</h4>
                          {buildSections.length === 0 && <p>No build command detected.</p>}
                          {buildSections.map((cmd, idx) => (
                            <details key={`build-${idx}`}>
                              <summary>
                                <span className={`status ${cmd.status === 'passed' ? 'green' : cmd.status === 'failed' ? 'amber' : 'gray'}`}>
                                  {cmd.status}
                                </span>
                                <code>{cmd.command}</code>
                              </summary>
                              {cmd.output && <pre>{stripAnsiCodes(cmd.output)}</pre>}
                            </details>
                          ))}
                        </section>
                        <section className="reference-command-evidence">
                          <h4>tests{testStatus ? ` · ${testStatus}` : ''}</h4>
                          {testSections.length === 0 && (
                            <p>{buildStatus === 'failed' ? 'Skipped because build failed.' : 'No test output captured yet.'}</p>
                          )}
                          {testSections.map((cmd, idx) => (
                            <details key={`test-${idx}`}>
                              <summary>
                                <span className={`status ${cmd.status === 'passed' ? 'green' : cmd.status === 'failed' ? 'amber' : 'gray'}`}>
                                  {cmd.status}
                                </span>
                                <code>{cmd.command}</code>
                              </summary>
                              {cmd.output && <pre>{stripAnsiCodes(cmd.output)}</pre>}
                            </details>
                          ))}
                        </section>
                      </>
                    ) : (
                      verifierStdout && (
                        <section className="reference-command-evidence">
                          <h4>verifier output</h4>
                          <pre>{stripAnsiCodes(verifierStdout)}</pre>
                        </section>
                      )
                    )}
                    {verifierStderr.trim() && (
                      <section className="reference-command-evidence">
                        <h4>verifier stderr</h4>
                        <pre>{stripAnsiCodes(verifierStderr)}</pre>
                      </section>
                    )}
                    {exceptionFile?.content && (
                      <section className="reference-command-evidence">
                        <h4>exception</h4>
                        <pre>{stripAnsiCodes(exceptionFile.content)}</pre>
                      </section>
                    )}
                  </details>
                </div>
              );
            })()}
            <div className="diff-file-tabs">
              <span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#475467', alignSelf: 'center', marginRight: '6px' }}>
                Changed files:
              </span>
              {scopedChangedFiles.length ? (
                scopedChangedFiles.map(filePath => (
                  <span key={filePath} className="diff-file-tab selected" style={{ cursor: 'default' }}>
                    <code>{filePath}</code>
                  </span>
                ))
              ) : (
                <span style={{ fontSize: '0.82rem', color: '#667085', alignSelf: 'center' }}>None detected</span>
              )}
            </div>
            <div className="solve-script-viewer" style={{ maxHeight: '65vh', minHeight: '360px', overflowY: 'auto' }}>
              {scopedGitDiff ? (
                scopedGitDiff.split('\n').map((line, idx) => (
                  <div
                    className={`diff-line ${line.startsWith('+') && !line.startsWith('+++') ? 'diff-line-add' : line.startsWith('-') && !line.startsWith('---') ? 'diff-line-delete' : ''}`}
                    style={{
                      background: line.startsWith('+') && !line.startsWith('+++')
                        ? 'rgba(18, 183, 106, 0.16)'
                        : line.startsWith('-') && !line.startsWith('---')
                          ? 'rgba(240, 68, 56, 0.16)'
                          : undefined,
                      color: '#eaecf0',
                      gridTemplateColumns: '40px minmax(0, 1fr)',
                    }}
                    key={idx}
                  >
                    <span className="solve-line-number">{idx + 1}</span>
                    <code>{line || ' '}</code>
                  </div>
                ))
              ) : (
                <div className="empty-state compact" style={{ color: '#98a2b3' }}>
                  {scopedChangedFiles.length
                    ? 'Diff patch unavailable, but changed files are listed above.'
                    : 'No workspace changes captured for this package.'}
                </div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
