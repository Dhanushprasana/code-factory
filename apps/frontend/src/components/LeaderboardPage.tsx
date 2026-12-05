import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Code2, RefreshCw, Trophy } from 'lucide-react';
import { useProject } from '../context/ProjectContext';

function formatDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export interface HarborAgentSummary {
  id: string;
  name: string;
  provider: string;
  adapterType: string;
  modelName: string | null;
  status: string;
  settings?: Record<string, any> | null;
}

export interface HarborPackageItem {
  packageId: string;
  taskId: string;
  taskVersion: number;
  projectId?: string | null;
  projectName?: string | null;
  title: string;
  category: string;
  difficulty: string;
  status: string;
  fileCount: number;
  createdAt: string;
}

export interface HarborRunEntry {
  id: string;
  jobId: string;
  agentId: string;
  agentName: string;
  provider: string;
  harborAgent: string;
  modelName: string;
  packageId: string | null;
  taskTitle: string;
  status: 'queued' | 'running' | 'passed' | 'failed';
  passedTasks: number;
  totalTasks: number;
  score: number;
  durationSeconds: number;
  startedAt: string;
  finishedAt?: string | null;
  error?: string | null;
}

type LeaderboardTask = {
  id: string;
  title: string;
  projectId?: string;
  projectName?: string | null;
};

type SplitTestCounts = {
  featurePassed: number;
  featureTotal: number;
  regressionPassed: number;
  regressionTotal: number;
};

export function LeaderboardPage({
  apiUrl,
}: {
  apiUrl: string;
}) {
  const navigate = useNavigate();
  const { projects, projectId } = useProject();
  const [agents, setAgents] = useState<HarborAgentSummary[]>([]);
  const [packages, setPackages] = useState<HarborPackageItem[]>([]);
  const [tasks, setTasks] = useState<LeaderboardTask[]>([]);
  const [runs, setRuns] = useState<HarborRunEntry[]>([]);
  const [harborTestCounts, setHarborTestCounts] = useState<Record<string, SplitTestCounts>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadData = async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const tasksUrl = projectId ? `${apiUrl}/tasks?projectId=${encodeURIComponent(projectId)}` : `${apiUrl}/tasks`;
      const [agentsRes, packagesRes, runsRes, tasksRes] = await Promise.all([
        fetch(`${apiUrl}/agents`).then(r => (r.ok ? r.json() : [])),
        fetch(`${apiUrl}/harbor-packages`).then(r => (r.ok ? r.json() : [])),
        fetch(`${apiUrl}/harbor/runs`).then(r => (r.ok ? r.json() : [])),
        fetch(tasksUrl).then(r => (r.ok ? r.json() : [])),
      ]);
      setAgents(Array.isArray(agentsRes) ? (agentsRes as HarborAgentSummary[]) : []);
      setPackages(Array.isArray(packagesRes) ? (packagesRes as HarborPackageItem[]) : []);
      setRuns(Array.isArray(runsRes) ? (runsRes as HarborRunEntry[]) : []);
      setTasks(Array.isArray(tasksRes) ? (tasksRes as LeaderboardTask[]) : []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load leaderboard data.');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, [apiUrl, projectId]);

  useEffect(() => {
    const completedRuns = runs.filter(r => r.status === 'passed' || r.status === 'failed');
    if (completedRuns.length === 0) return;
    let cancelled = false;
    Promise.all(
      completedRuns.map(async run => {
        try {
          const res = await fetch(`${apiUrl}/harbor/runs/${encodeURIComponent(run.jobId)}/test-cases`);
          if (!res.ok) return null;
          const details = await res.json();
          const feat = Array.isArray(details?.newFeatureTestCases) ? details.newFeatureTestCases : [];
          const reg = Array.isArray(details?.regressionTestCases) ? details.regressionTestCases : [];
          return [
            run.jobId,
            {
              featurePassed: feat.filter((item: { result?: string }) => item.result === 'passed').length,
              featureTotal: feat.length,
              regressionPassed: reg.filter((item: { result?: string }) => item.result === 'passed').length,
              regressionTotal: reg.length,
            },
          ] as const;
        } catch {
          return null;
        }
      }),
    ).then(entries => {
      if (cancelled) return;
      const next: Record<string, SplitTestCounts> = {};
      for (const entry of entries) {
        if (entry) next[entry[0]] = entry[1];
      }
      setHarborTestCounts(next);
    });
    return () => {
      cancelled = true;
    };
  }, [runs, apiUrl]);

  useEffect(() => {
    if (!runs.some(r => r.status === 'running' || r.status === 'queued')) {
      return;
    }
    const timer = window.setInterval(() => {
      void loadData(true);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [runs, apiUrl]);

  const leaderboardRows = useMemo(() => {
    const byAgent = new Map<string, {
      agent: HarborAgentSummary;
      totalRuns: number;
      passedRuns: number;
      failedRuns: number;
      passRate: number;
      avgScore: number;
      bestScore: number;
      avgDuration: number;
      lastStatus: string;
      lastRunAt: string | null;
    }>();

    for (const agent of agents) {
      const agentRuns = runs.filter(r => r.agentId === agent.id);
      const completed = agentRuns.filter(r => r.status === 'passed' || r.status === 'failed');
      const passed = agentRuns.filter(r => r.status === 'passed');
      const failed = agentRuns.filter(r => r.status === 'failed');
      const avgScore = completed.length
        ? Math.round(completed.reduce((acc, r) => acc + r.score, 0) / completed.length)
        : 0;
      const bestScore = completed.length
        ? Math.max(...completed.map(r => r.score))
        : 0;
      const passRate = completed.length
        ? Math.round((passed.length / completed.length) * 100)
        : 0;
      const avgDuration = completed.length
        ? Math.round(completed.reduce((acc, r) => acc + r.durationSeconds, 0) / completed.length)
        : 0;
      byAgent.set(agent.id, {
        agent,
        totalRuns: agentRuns.length,
        passedRuns: passed.length,
        failedRuns: failed.length,
        passRate,
        avgScore,
        bestScore,
        avgDuration,
        lastStatus: agentRuns[0]?.status ?? 'not_run',
        lastRunAt: agentRuns[0]?.startedAt ?? null,
      });
    }

    return [...byAgent.values()].sort((a, b) => {
      if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
      if (b.passedRuns !== a.passedRuns) return b.passedRuns - a.passedRuns;
      if (a.avgDuration !== b.avgDuration) return (a.avgDuration || Infinity) - (b.avgDuration || Infinity);
      return a.agent.name.localeCompare(b.agent.name);
    });
  }, [agents, runs]);

  const readyCount = useMemo(
    () => agents.filter(a => a.status === 'ready').length,
    [agents],
  );
  const topScore = leaderboardRows[0]?.avgScore ?? 0;

  const projectTaskIds = useMemo(() => new Set(tasks.map(t => t.id)), [tasks]);
  const packageById = useMemo(
    () => new Map(packages.map(pkg => [pkg.packageId, pkg])),
    [packages],
  );
  const scopedPackages = useMemo(() => {
    if (!projectId) return packages;
    return packages.filter(pkg => pkg.projectId === projectId || projectTaskIds.has(pkg.taskId));
  }, [packages, projectId, projectTaskIds]);
  const scopedRuns = useMemo(() => {
    if (!projectId) return runs;
    return runs.filter(run => {
      if (!run.packageId) return false;
      const pkg = packageById.get(run.packageId);
      if (pkg) return pkg.projectId === projectId || projectTaskIds.has(pkg.taskId);
      const inferredTaskId = run.packageId.replace(/-v\d+$/, '');
      return projectTaskIds.has(inferredTaskId);
    });
  }, [runs, projectId, packageById, projectTaskIds]);

  const projectGroups = useMemo(() => {
    const groups = new Map<string, {
      projectId: string;
      projectName: string;
      tasks: Map<string, { packageId: string; title: string; runs: HarborRunEntry[] }>;
    }>();
    const ensureGroup = (pId: string, pName: string) => {
      if (!groups.has(pId)) {
        groups.set(pId, { projectId: pId, projectName: pName, tasks: new Map() });
      }
      return groups.get(pId)!;
    };
    const resolveProj = (pkgId: string | null, fallbackTitle?: string) => {
      const pkg = pkgId ? packageById.get(pkgId) : undefined;
      if (pkg) {
        const name = pkg.projectName?.trim()
          || (pkg.projectId ? projects.find(p => p.id === pkg.projectId)?.name : undefined)
          || 'Unassigned';
        return { pId: pkg.projectId || 'unassigned', pName: name, title: pkg.title };
      }
      const inferredTaskId = pkgId ? pkgId.replace(/-v\d+$/, '') : '';
      const matchedTask = tasks.find(t => t.id === inferredTaskId);
      if (matchedTask) {
        const name = matchedTask.projectName
          || projects.find(p => p.id === matchedTask.projectId)?.name
          || 'Unassigned';
        return { pId: matchedTask.projectId || 'unassigned', pName: name, title: matchedTask.title };
      }
      return { pId: 'unassigned', pName: 'Other / Multi-package', title: fallbackTitle || pkgId || 'All packages' };
    };

    for (const pkg of scopedPackages) {
      const { pId, pName, title } = resolveProj(pkg.packageId, pkg.title);
      const grp = ensureGroup(pId, pName);
      if (!grp.tasks.has(pkg.packageId)) {
        grp.tasks.set(pkg.packageId, { packageId: pkg.packageId, title, runs: [] });
      }
    }
    for (const run of scopedRuns) {
      const key = run.packageId || `job:${run.jobId}`;
      const { pId, pName, title } = resolveProj(run.packageId, run.taskTitle);
      const grp = ensureGroup(pId, pName);
      if (!grp.tasks.has(key)) {
        grp.tasks.set(key, { packageId: run.packageId || 'multi-package', title, runs: [] });
      }
      grp.tasks.get(key)!.runs.push(run);
    }

    return Array.from(groups.values()).map(g => ({
      projectId: g.projectId,
      projectName: g.projectName,
      tasks: Array.from(g.tasks.values()),
    }));
  }, [scopedPackages, scopedRuns, packageById, projects, tasks]);

  return (
    <div className="page leaderboard-page">
      <div className="page-header">
        <div>
          <h1>Agent Leaderboard</h1>
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <button type="button" className="secondary-button" onClick={() => void loadData()} disabled={loading}>
            <RefreshCw size={15} /> Refresh
          </button>
        </div>
      </div>

      {error && <div className="inline-notice error" role="alert">{error}</div>}

      <div className="metric-grid" style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}>
        <div className="metric-card">
          <span>Registered Agents</span>
          <strong>{agents.length}</strong>
          <small>{readyCount} ready</small>
        </div>
        <div className="metric-card">
          <span>Total Runs</span>
          <strong>{runs.length}</strong>
          <small>Persisted in Harbor volume</small>
        </div>
        <div className="metric-card">
          <span>Top Avg Score</span>
          <strong style={{ color: '#247044' }}>{topScore}%</strong>
          <small>Highest average score</small>
        </div>
        <div className="metric-card">
          <span>Finalized Packages</span>
          <strong>{packages.length}</strong>
          <small>Evaluated Harbor packages</small>
        </div>
      </div>

      <section className="panel leaderboard-table-panel">
        <div className="panel-head">
          <div>
            <h2><Trophy size={16} style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />Agent Rankings</h2>
          </div>
        </div>

        {loading ? (
          <div className="empty-state compact">Loading leaderboard…</div>
        ) : leaderboardRows.length === 0 ? (
          <div className="empty-state compact">
            No agents registered yet. Register agents in Settings and run evaluations from Benchmarks to populate rankings.
          </div>
        ) : (
          <div className="leaderboard-table-wrap">
            <table className="leaderboard-table">
              <thead>
                <tr>
                  <th>Rank</th>
                  <th>Agent</th>
                  <th>Model</th>
                  <th>Adapter</th>
                  <th>Passed / Total</th>
                  <th>Pass Rate</th>
                  <th>Avg Score</th>
                  <th>Best Score</th>
                  <th>Avg Duration</th>
                  <th>Last Run</th>
                </tr>
              </thead>
              <tbody>
                {leaderboardRows.map((row, idx) => (
                  <tr key={row.agent.id}>
                    <td><strong>#{idx + 1}</strong></td>
                    <td>
                      <div className="leaderboard-agent-cell">
                        <strong>{row.agent.name}</strong>
                        <small>{row.agent.provider}</small>
                      </div>
                    </td>
                    <td><code>{row.agent.modelName || 'unassigned'}</code></td>
                    <td><span className="tag-badge adapter">{row.agent.settings?.harborAgent || row.agent.adapterType}</span></td>
                    <td>{row.passedRuns} / {row.totalRuns}</td>
                    <td>{row.totalRuns > 0 ? `${row.passRate}%` : '—'}</td>
                    <td>
                      <div className="leaderboard-score-cell">
                        <div className="leaderboard-score-bar">
                          <div style={{ width: `${row.avgScore}%` }} />
                        </div>
                        <span>{row.avgScore}%</span>
                      </div>
                    </td>
                    <td><strong>{row.totalRuns > 0 ? `${row.bestScore}%` : '—'}</strong></td>
                    <td>{formatDurationSeconds(row.avgDuration)}</td>
                    <td>
                      <span className={`status ${row.lastStatus === 'passed' ? 'green' : row.lastStatus === 'failed' ? 'red' : row.lastStatus === 'running' || row.lastStatus === 'queued' ? 'amber' : 'gray'}`}>
                        {row.lastStatus.replaceAll('_', ' ')}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {projectGroups.map(projectGroup => (
        <section className="panel" key={projectGroup.projectId} style={{ marginTop: 16 }}>
          <div className="panel-head">
            <div>
              <span className="eyebrow">Project</span>
              <h2>{projectGroup.projectName}</h2>
            </div>
            <span className="form-hint" style={{ margin: 0 }}>
              {projectGroup.tasks.length} {projectGroup.tasks.length === 1 ? 'task' : 'tasks'}
            </span>
          </div>
          <div style={{ padding: '12px 16px', display: 'grid', gap: 12 }}>
            {projectGroup.tasks.map(taskItem => (
              <details className="benchmark-evidence" style={{ margin: 0 }} key={taskItem.packageId} open>
                <summary style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <span>
                    <strong>{taskItem.title}</strong>
                    <code style={{ marginLeft: 8, fontSize: 11, color: '#667085' }}>{taskItem.packageId}</code>
                  </span>
                  <span className="analysis-tag">
                    {taskItem.runs.length} model {taskItem.runs.length === 1 ? 'run' : 'runs'}
                  </span>
                </summary>
                {taskItem.runs.length === 0 ? (
                  <div className="empty-state compact">No model runs yet for this task.</div>
                ) : (
                  <div style={{ overflowX: 'auto', borderTop: '1px solid #edf0f4', background: '#fff' }}>
                    <table className="agent-results-table">
                      <thead>
                        <tr>
                          <th>MODEL / AGENT</th>
                          <th>FEATURE TESTS</th>
                          <th>REGRESSION</th>
                          <th>SCORE</th>
                          <th>DURATION</th>
                          <th>STATUS</th>
                          <th style={{ textAlign: 'right' }}>IDE</th>
                        </tr>
                      </thead>
                      <tbody>
                        {taskItem.runs.map(run => {
                          const canOpenIde = run.status !== 'queued' && run.status !== 'running';
                          const counts = harborTestCounts[run.jobId];
                          const statusClass = run.status === 'passed'
                            ? 'green'
                            : run.status === 'failed'
                              ? 'red'
                              : run.status === 'running' || run.status === 'queued'
                                ? 'amber'
                                : 'gray';
                          return (
                            <tr
                              key={run.id}
                              onClick={() => navigate(`/benchmarks/harbor-runs/${encodeURIComponent(run.jobId)}`)}
                              style={{ cursor: 'pointer' }}
                            >
                              <td>
                                <strong>{run.agentName}</strong>
                                <div style={{ fontSize: 11, color: '#667085' }}>{run.modelName || '—'}</div>
                              </td>
                              <td>
                                {counts && counts.featureTotal > 0
                                  ? `${counts.featurePassed}/${counts.featureTotal}`
                                  : run.status === 'running' || run.status === 'queued'
                                    ? 'Running…'
                                    : '—'}
                              </td>
                              <td>
                                {counts && counts.regressionTotal > 0
                                  ? `${counts.regressionPassed}/${counts.regressionTotal}`
                                  : run.status === 'running' || run.status === 'queued'
                                    ? 'Running…'
                                    : '—'}
                              </td>
                              <td><strong>{run.score}%</strong></td>
                              <td>{run.durationSeconds ? `${Math.round(run.durationSeconds)}s` : '—'}</td>
                              <td><span className={`status ${statusClass}`}>{run.status}</span></td>
                              <td style={{ textAlign: 'right' }} onClick={event => event.stopPropagation()}>
                                {canOpenIde ? (
                                  <a
                                    className="secondary-button"
                                    href={`/ide/harbor/${encodeURIComponent(run.jobId)}`}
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
                                    title="Available once Harbor run completes"
                                  >
                                    <Code2 size={14} /> Open in IDE
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </details>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
