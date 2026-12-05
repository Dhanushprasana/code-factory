import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Code2, FlaskConical, RefreshCw, Terminal } from 'lucide-react';
import { useNavigate, useParams } from 'react-router-dom';

type CommandResult = {
  status?: string;
  command?: string[];
  exit_code?: number | null;
  duration_ms?: number;
  timed_out?: boolean;
  error?: string | null;
  stdout?: string | null;
  stdout_truncated?: boolean;
  stderr?: string | null;
  stderr_truncated?: boolean;
};

type RepositoryTestResult = {
  repository_id: string;
  status: string;
  environment?: {
    node_version?: string;
    python_version?: string;
  };
  setup_status?: string;
  build_status?: string;
  test_status?: string;
  public_test_status?: string;
  hidden_test_status?: string;
  setup?: CommandResult[];
  build?: CommandResult[];
  public_tests?: CommandResult[];
  hidden_tests?: CommandResult[];
  tests?: CommandResult[];
};

type ExecutionDetail = {
  id: string;
  status: string;
  adapterType: string;
  startedAt: string | null;
  completedAt: string | null;
  errorMessage: string | null;
  executionLog?: string | null;
  metadata?: Record<string, any>;
  assignment?: {
    id: string;
    taskId: string;
    taskVersion: number;
    referenceId: string;
    status: string;
    agent?: {
      id: string;
      name: string;
      provider: string;
      modelName: string;
      adapterType: string;
    };
  };
  submissions?: Array<{
    id: string;
    status: string;
    patchValid: boolean;
    patchDiff?: string | null;
    metadata?: Record<string, any>;
    evaluations?: Array<{
      id: string;
      status: string;
      totalScore: number | null;
      metrics?: Record<string, any>;
      testResults?: RepositoryTestResult[];
      errorMessage?: string | null;
    }>;
  }>;
};

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function statusTone(status?: string | null): 'green' | 'red' | 'amber' | 'gray' {
  if (status === 'passed' || status === 'completed' || status === 'submitted') return 'green';
  if (status === 'failed') return 'red';
  if (status === 'running' || status === 'queued') return 'amber';
  return 'gray';
}

export function BenchmarkExecutionDetailsPage({ apiUrl }: { apiUrl: string }) {
  const { executionId } = useParams<{ executionId: string }>();
  const navigate = useNavigate();

  const [execution, setExecution] = useState<ExecutionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<'logs' | 'tests'>('logs');
  const [autoScroll, setAutoScroll] = useState(true);
  const [phaseFilter, setPhaseFilter] = useState<'all' | 'passed' | 'failed'>('all');
  const [commandQuery, setCommandQuery] = useState('');
  const logPreRef = useRef<HTMLPreElement | null>(null);

  const loadExecution = async (silent = false) => {
    if (!executionId) return;
    if (!silent) setLoading(true);
    try {
      const response = await fetch(`${apiUrl}/executions/${encodeURIComponent(executionId)}`);
      const text = await response.text();
      if (!response.ok) {
        let message = `Request failed (${response.status}).`;
        try {
          const parsed = text ? JSON.parse(text) : null;
          if (parsed?.message) message = parsed.message;
        } catch {
          // ignore
        }
        throw new Error(message);
      }
      setExecution(JSON.parse(text) as ExecutionDetail);
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load execution details.');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    void loadExecution();
  }, [apiUrl, executionId]);

  const submission = execution?.submissions?.[0];
  const evaluation = submission?.evaluations?.[0];
  const isPolling = execution?.status === 'queued'
    || execution?.status === 'running'
    || evaluation?.status === 'queued'
    || evaluation?.status === 'running';

  useEffect(() => {
    if (!executionId || !isPolling) return;
    const timer = window.setInterval(() => {
      void loadExecution(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [apiUrl, executionId, isPolling]);

  useEffect(() => {
    if (activeTab === 'logs' && autoScroll && logPreRef.current) {
      logPreRef.current.scrollTop = logPreRef.current.scrollHeight;
    }
  }, [activeTab, autoScroll, execution?.executionLog]);

  const agent = execution?.assignment?.agent;
  const testResults = evaluation?.testResults ?? [];

  const testSummary = useMemo(() => {
    let totalCommands = 0;
    let passedCommands = 0;
    let failedCommands = 0;
    for (const repo of testResults) {
      const phases = ['setup', 'build', 'public_tests', 'hidden_tests', 'tests'] as const;
      for (const phase of phases) {
        const cmds = repo[phase] ?? [];
        for (const cmd of cmds) {
          totalCommands += 1;
          if (cmd.status === 'passed') passedCommands += 1;
          else if (cmd.status === 'failed') failedCommands += 1;
        }
      }
    }
    return { totalCommands, passedCommands, failedCommands };
  }, [testResults]);

  const overallStatus = execution?.status === 'submitted' && evaluation?.status === 'completed'
    ? 'green'
    : execution?.status === 'failed' || evaluation?.status === 'failed'
      ? 'red'
      : isPolling
        ? 'amber'
        : 'gray';

  const canOpenIde = Boolean(execution && execution.status !== 'queued' && execution.status !== 'running');

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <button
            type="button"
            className="secondary-button"
            onClick={() => navigate('/benchmarks')}
            style={{ marginBottom: 10 }}
          >
            <ArrowLeft size={14} /> Back to Benchmarks
          </button>
          <span className="eyebrow">
            {agent ? `${agent.provider} · ${agent.adapterType} · ${agent.modelName}` : 'Agent execution'}
          </span>
          <h1>{agent?.name ?? execution?.metadata?.agentName ?? 'Execution Details'}</h1>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          {execution && (
            <span className={`status ${overallStatus}`}>
              {execution.status}{evaluation ? ` · evaluation ${evaluation.status}` : ''}
            </span>
          )}
          <button
            type="button"
            className="secondary-button"
            onClick={() => void loadExecution(false)}
            disabled={loading}
          >
            <RefreshCw size={14} /> Refresh
          </button>
          {execution && (
            canOpenIde ? (
              <a
                className="secondary-button"
                href={`/ide/execution/${execution.id}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Code2 size={14} /> Open in IDE
              </a>
            ) : (
              <button
                type="button"
                className="secondary-button"
                disabled
                title="Available once agent execution completes"
              >
                <Code2 size={14} /> Open in IDE
              </button>
            )
          )}
        </div>
      </div>

      {error && <div className="inline-notice error" role="alert">{error}</div>}
      {execution?.errorMessage && <div className="inline-notice error" role="alert">{execution.errorMessage}</div>}
      {evaluation?.errorMessage && <div className="inline-notice error" role="alert">{evaluation.errorMessage}</div>}

      {loading && !execution ? (
        <div className="empty-state compact">Loading execution details…</div>
      ) : execution ? (
        <>
          <section className="panel" style={{ marginBottom: 14 }}>
            <div className="benchmark-score-grid">
              <div><span>Total score</span><strong>{evaluation?.totalScore ?? '—'}</strong><small>/ 100</small></div>
              <div><span>Patch validity</span><strong>{evaluation?.metrics?.patchValidity ?? '—'}</strong><small>/ 10</small></div>
              <div><span>Build</span><strong>{evaluation?.metrics?.buildTypeCheck ?? '—'}</strong><small>/ 10</small></div>
              <div><span>Public tests</span><strong>{evaluation?.metrics?.publicRegressionTests ?? '—'}</strong><small>/ 20</small></div>
              <div><span>Hidden tests</span><strong>{evaluation?.metrics?.hiddenTestCorrectness ?? '—'}</strong><small>/ 60</small></div>
            </div>
            {submission && (
              <p className="form-hint" style={{ marginTop: 10, marginBottom: 0 }}>
                Submission: {submission.status} · patch {submission.patchValid ? 'valid' : 'invalid'}
                {execution.startedAt ? ` · started ${new Date(execution.startedAt).toLocaleString()}` : ''}
                {execution.completedAt ? ` · completed ${new Date(execution.completedAt).toLocaleString()}` : ''}
              </p>
            )}
          </section>

          <div className="filter-bar" style={{ marginBottom: 12 }}>
            <div className="filter-pills" role="tablist" aria-label="Execution details view">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'logs'}
                className={`pill-button ${activeTab === 'logs' ? 'active' : ''}`}
                onClick={() => setActiveTab('logs')}
              >
                <Terminal size={14} style={{ verticalAlign: 'text-bottom', marginRight: 5 }} />
                Live Logs
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'tests'}
                className={`pill-button ${activeTab === 'tests' ? 'active' : ''}`}
                onClick={() => setActiveTab('tests')}
              >
                <FlaskConical size={14} style={{ verticalAlign: 'text-bottom', marginRight: 5 }} />
                Detailed Test Execution ({testSummary.totalCommands})
              </button>
            </div>
          </div>

          {activeTab === 'logs' ? (
            <section className="panel">
              <div className="panel-head">
                <div>
                  <span className="eyebrow">Agent runtime output</span>
                  <h2>Live execution logs · {execution.status}</h2>
                </div>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: '#475467', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={autoScroll}
                    onChange={event => setAutoScroll(event.target.checked)}
                  />
                  Auto-scroll
                </label>
              </div>
              <div className="reference-command-evidence" style={{ marginTop: 8 }}>
                <p style={{ color: '#667085', margin: '0 0 10px' }}>
                  {execution.status === 'queued' && 'Queued for isolated agent execution…'}
                  {execution.status === 'running' && 'Running agent inside isolated container…'}
                  {execution.status === 'submitted' && 'Agent completed and produced a patch.'}
                  {execution.status === 'failed' && 'Agent execution failed before producing a valid submission.'}
                </p>
                <pre
                  ref={logPreRef}
                  style={{
                    maxHeight: '560px',
                    overflowY: 'auto',
                    margin: 0,
                  }}
                >
                  {execution.executionLog || (isPolling ? 'Waiting for container output…' : 'No execution logs recorded.')}
                </pre>
              </div>
            </section>
          ) : (
            <section className="panel">
              <div className="panel-head">
                <div>
                  <span className="eyebrow">Regression & evaluation runner</span>
                  <h2>Detailed test execution · {evaluation?.status ?? 'pending'}</h2>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <span className="analysis-tag">{testSummary.totalCommands} commands</span>
                  {testSummary.passedCommands > 0 && <span className="status green">{testSummary.passedCommands} passed</span>}
                  {testSummary.failedCommands > 0 && <span className="status red">{testSummary.failedCommands} failed</span>}
                </div>
              </div>

              {evaluation && (evaluation.status === 'queued' || evaluation.status === 'running') && testResults.length === 0 && (
                <p className="form-hint" style={{ marginTop: 8 }}>
                  Evaluation is {evaluation.status} — running setup, build, and tests in isolated container…
                </p>
              )}

              {!evaluation && (
                <div className="empty-state compact" style={{ marginTop: 10 }}>
                  Evaluation has not started yet. It runs automatically once the agent produces a valid patch.
                </div>
              )}

              {testResults.length > 0 && (
                <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <input
                      type="search"
                      placeholder="Filter by command, repository, or output"
                      value={commandQuery}
                      onChange={event => setCommandQuery(event.target.value)}
                      style={{ flex: 1, minWidth: 220 }}
                    />
                    <select
                      value={phaseFilter}
                      onChange={event => setPhaseFilter(event.target.value as 'all' | 'passed' | 'failed')}
                    >
                      <option value="all">All results ({testSummary.totalCommands})</option>
                      <option value="passed">Passed ({testSummary.passedCommands})</option>
                      <option value="failed">Failed ({testSummary.failedCommands})</option>
                    </select>
                  </div>

                  <div className="reference-execution-evidence">
                    {testResults.map((repoResult, repoIndex) => {
                      const phases = [
                        { key: 'setup', label: 'setup', status: repoResult.setup_status, commands: repoResult.setup ?? [] },
                        { key: 'build', label: 'build', status: repoResult.build_status, commands: repoResult.build ?? [] },
                        { key: 'public_tests', label: 'public tests', status: repoResult.public_test_status, commands: repoResult.public_tests ?? [] },
                        { key: 'hidden_tests', label: 'hidden tests', status: repoResult.hidden_test_status, commands: repoResult.hidden_tests ?? [] },
                        ...(repoResult.tests?.length ? [{ key: 'tests', label: 'tests', status: repoResult.test_status, commands: repoResult.tests }] : []),
                      ];
                      const query = commandQuery.trim().toLowerCase();

                      return (
                        <details className="reference-repository-evidence" key={`${repoResult.repository_id}-${repoIndex}`} open>
                          <summary>
                            {repoResult.repository_id} · {repoResult.status} · {repoResult.environment?.node_version ?? ''} {repoResult.environment?.python_version ?? ''}
                          </summary>
                          {phases.map(phase => {
                            const filteredCommands = phase.commands.filter(cmd => {
                              if (phaseFilter !== 'all' && cmd.status !== phaseFilter) return false;
                              if (!query) return true;
                              const haystack = [
                                ...(cmd.command ?? []),
                                cmd.stdout ?? '',
                                cmd.stderr ?? '',
                                cmd.error ?? '',
                                repoResult.repository_id,
                              ].join(' ').toLowerCase();
                              return haystack.includes(query);
                            });

                            return (
                              <section className="reference-command-evidence" key={phase.key}>
                                <h4>{phase.label}{phase.status ? ` · ${phase.status}` : ''}</h4>
                                {filteredCommands.length === 0 && (
                                  <p style={{ color: '#667085' }}>
                                    {phase.commands.length === 0
                                      ? `No ${phase.label === 'setup' ? 'environment setup' : `${phase.label} command`} detected.`
                                      : 'No commands match the current filter.'}
                                  </p>
                                )}
                                {filteredCommands.map((command, commandIndex) => (
                                  <details key={`${phase.key}-${commandIndex}`} open={command.status === 'failed'}>
                                    <summary>
                                      <span className={`status ${statusTone(command.status)}`}>{command.status}</span>
                                      <code>{(command.command ?? []).join(' ')}</code>
                                      <span>
                                        exit {command.exit_code ?? '—'} · {formatDurationMs(command.duration_ms ?? 0)}
                                        {command.timed_out ? ' · timed out' : ''}
                                      </span>
                                    </summary>
                                    {command.error && <p>{command.error}</p>}
                                    {command.stdout && (
                                      <pre>{command.stdout}{command.stdout_truncated ? '\n… earlier output omitted' : ''}</pre>
                                    )}
                                    {command.stderr && (
                                      <pre>{command.stderr}{command.stderr_truncated ? '\n… earlier output omitted' : ''}</pre>
                                    )}
                                  </details>
                                ))}
                              </section>
                            );
                          })}
                        </details>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
          )}
        </>
      ) : null}
    </div>
  );
}
