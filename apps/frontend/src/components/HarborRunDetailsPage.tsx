import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, FileCode2, RefreshCw, Terminal } from 'lucide-react';
import { useNavigate, useParams } from 'react-router-dom';
import type { HarborRunEntry } from './LeaderboardPage';

interface HarborRunArtifactsResponse {
  jobId: string;
  containerName?: string | null;
  gitDiff: string;
  changedFiles?: string[];
  files: Array<{ path: string; size: number; content: string }>;
}

export function HarborRunDetailsPage({ apiUrl }: { apiUrl: string }) {
  const { jobId } = useParams<{ jobId: string }>();
  const navigate = useNavigate();

  const [run, setRun] = useState<HarborRunEntry | null>(null);
  const [artifacts, setArtifacts] = useState<HarborRunArtifactsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<'logs' | 'diff'>('logs');
  const [selectedFilePath, setSelectedFilePath] = useState<string>('');
  const [autoScroll, setAutoScroll] = useState(true);
  const logViewerRef = useRef<HTMLDivElement | null>(null);

  const loadDetails = async (silent = false) => {
    if (!jobId) return;
    if (!silent) setLoading(true);
    setError('');
    try {
      const [runsRes, artifactsRes] = await Promise.all([
        fetch(`${apiUrl}/harbor/runs`).then(r => (r.ok ? r.json() : [])),
        fetch(`${apiUrl}/harbor/runs/${encodeURIComponent(jobId)}/artifacts`).then(async r => {
          if (!r.ok) {
            const body = await r.json().catch(() => null);
            throw new Error(body?.message ?? `Failed to load Harbor artifacts (${r.status}).`);
          }
          return r.json() as Promise<HarborRunArtifactsResponse>;
        }),
      ]);

      const foundRun = Array.isArray(runsRes)
        ? (runsRes as HarborRunEntry[]).find(item => item.jobId === jobId) ?? null
        : null;
      setRun(foundRun);
      setArtifacts(artifactsRes);

      const files = artifactsRes.files ?? [];
      setSelectedFilePath(current => {
        if (current && files.some(f => f.path === current)) return current;
        const preferred =
          files.find(f => f.path.endsWith('verifier/test-stdout.txt'))
          ?? files.find(f => f.path === 'live/logs/verifier/test-stdout.txt')
          ?? files.find(f => f.path === 'live/logs/agent/antigravity-stream.jsonl')
          ?? files.find(f => f.path.endsWith('exception.txt'))
          ?? files.find(f => f.path === 'runner.log')
          ?? files[0];
        return preferred?.path ?? '';
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load Harbor run details.');
    } finally {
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

  const activeFile = useMemo(() => {
    const files = artifacts?.files ?? [];
    return files.find(f => f.path === selectedFilePath) ?? files[0] ?? null;
  }, [artifacts?.files, selectedFilePath]);

  useEffect(() => {
    if (autoScroll && activeTab === 'logs' && logViewerRef.current) {
      logViewerRef.current.scrollTop = logViewerRef.current.scrollHeight;
    }
  }, [activeFile?.content, autoScroll, activeTab]);

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <span className="eyebrow">{jobId}</span>
          <h1>{run ? `${run.agentName} · ${run.modelName}` : 'Harbor Run Details'}</h1>
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <button type="button" className="secondary-button" onClick={() => navigate('/leaderboard')}>
            <ArrowLeft size={15} /> Back to Leaderboard
          </button>
          <button type="button" className="secondary-button" onClick={() => void loadDetails()} disabled={loading}>
            <RefreshCw size={15} /> Refresh
          </button>
        </div>
      </div>

      {error && <div className="inline-notice error" role="alert">{error}</div>}

      {run && (
        <div className="metric-grid" style={{ gridTemplateColumns: 'repeat(5, minmax(0, 1fr))' }}>
          <div className="metric-card">
            <span>Status</span>
            <strong>{run.status}</strong>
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
            <strong>{run.harborAgent}</strong>
            <small>{run.provider}</small>
          </div>
          <div className="metric-card">
            <span>Container</span>
            <strong style={{ fontSize: '0.85rem', wordBreak: 'break-all' }}>
              {artifacts?.containerName || 'Not active'}
            </strong>
            <small>{run.packageId || 'Adhoc'}</small>
          </div>
        </div>
      )}

      <section className="panel" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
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
              Live Logs &amp; Test Results ({artifacts?.files?.length ?? 0})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'diff'}
              className={`pill-button ${activeTab === 'diff' ? 'active' : ''}`}
              onClick={() => setActiveTab('diff')}
            >
              <FileCode2 size={14} style={{ marginRight: 6, verticalAlign: 'text-bottom' }} />
              Diff ({artifacts?.changedFiles?.length ?? 0} files)
            </button>
          </div>

          {activeTab === 'logs' && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.82rem', color: '#475467', cursor: 'pointer' }}>
              <input type="checkbox" checked={autoScroll} onChange={e => setAutoScroll(e.target.checked)} />
              Auto-scroll to latest
            </label>
          )}
        </div>

        {loading && !artifacts ? (
          <div className="empty-state compact">Loading live logs, test results, and diff…</div>
        ) : !artifacts ? (
          <div className="empty-state compact">No artifacts available for this run yet.</div>
        ) : activeTab === 'logs' ? (
          <>
            <div className="diff-file-tabs" style={{ overflowX: 'auto', flexWrap: 'wrap' }}>
              {(artifacts.files ?? []).map(file => {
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
                  {activeFile.content || '(empty file)'}
                </pre>
              ) : (
                <div className="empty-state compact" style={{ color: '#98a2b3' }}>
                  No log or test output files captured yet.
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="diff-file-tabs">
              <span style={{ fontSize: '0.8rem', fontWeight: 600, color: '#475467', alignSelf: 'center', marginRight: '6px' }}>
                Changed files:
              </span>
              {artifacts.changedFiles?.length ? (
                artifacts.changedFiles.map(filePath => (
                  <span key={filePath} className="diff-file-tab selected" style={{ cursor: 'default' }}>
                    <code>{filePath}</code>
                  </span>
                ))
              ) : (
                <span style={{ fontSize: '0.82rem', color: '#667085', alignSelf: 'center' }}>None detected</span>
              )}
            </div>
            <div className="solve-script-viewer" style={{ maxHeight: '65vh', minHeight: '360px', overflowY: 'auto' }}>
              {artifacts.gitDiff ? (
                artifacts.gitDiff.split('\n').map((line, idx) => (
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
                  {artifacts.changedFiles?.length
                    ? 'Diff patch unavailable, but changed files are listed above.'
                    : 'No workspace changes captured for this run.'}
                </div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
