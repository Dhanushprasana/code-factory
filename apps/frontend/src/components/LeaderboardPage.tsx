import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Code2, RefreshCw } from 'lucide-react';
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
      const [packagesRes, runsRes, tasksRes] = await Promise.all([
        fetch(`${apiUrl}/harbor-packages`).then(r => (r.ok ? r.json() : [])),
        fetch(`${apiUrl}/harbor/runs`).then(r => (r.ok ? r.json() : [])),
        fetch(tasksUrl).then(r => (r.ok ? r.json() : [])),
      ]);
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

  const activeProjectName = projectId
    ? (projects.find(p => p.id === projectId)?.name ?? 'Selected project')
    : 'All projects';

  const executionSummary = useMemo(() => {
    const completed = scopedRuns.filter(r => r.status === 'passed' || r.status === 'failed');
    const passed = scopedRuns.filter(r => r.status === 'passed');
    const failed = scopedRuns.filter(r => r.status === 'failed');
    const running = scopedRuns.filter(r => r.status === 'running' || r.status === 'queued');
    const passRate = completed.length ? Math.round((passed.length / completed.length) * 100) : 0;
    const avgDuration = completed.length
      ? Math.round(completed.reduce((acc, r) => acc + (r.durationSeconds || 0), 0) / completed.length)
      : 0;
    const evaluatedTasks = projectGroups.reduce(
      (count, group) => count + group.tasks.filter(t => t.runs.length > 0).length,
      0,
    );

    const byModel = new Map<string, {
      key: string;
      agentName: string;
      modelName: string;
      scores: number[];
      passedCount: number;
    }>();
    for (const run of completed) {
      const key = `${run.agentId}::${run.modelName || ''}`;
      const existing = byModel.get(key) ?? {
        key,
        agentName: run.agentName,
        modelName: run.modelName || '—',
        scores: [],
        passedCount: 0,
      };
      existing.scores.push(run.score);
      if (run.status === 'passed') existing.passedCount += 1;
      byModel.set(key, existing);
    }
    const topPerformer = [...byModel.values()]
      .map(entry => ({
        ...entry,
        avgScore: Math.round(entry.scores.reduce((sum, s) => sum + s, 0) / entry.scores.length),
      }))
      .sort((a, b) => b.avgScore - a.avgScore || b.passedCount - a.passedCount)[0] ?? null;

    return {
      completedCount: completed.length,
      passedCount: passed.length,
      failedCount: failed.length,
      runningCount: running.length,
      passRate,
      avgDuration,
      evaluatedTasks,
      topPerformer,
    };
  }, [scopedRuns, projectGroups]);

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
          <span>Project Tasks</span>
          <strong>{scopedPackages.length}</strong>
          <small>
            {projectId
              ? `${activeProjectName} · ${executionSummary.evaluatedTasks} evaluated`
              : `${projectGroups.length} ${projectGroups.length === 1 ? 'project' : 'projects'} · ${executionSummary.evaluatedTasks} evaluated`}
          </small>
        </div>
        <div className="metric-card">
          <span>Model Executions</span>
          <strong>{scopedRuns.length}</strong>
          <small>
            {executionSummary.passedCount} passed · {executionSummary.failedCount} failed
            {executionSummary.runningCount > 0 ? ` · ${executionSummary.runningCount} running` : ''}
          </small>
        </div>
        <div className="metric-card">
          <span>Execution Pass Rate</span>
          <strong style={{ color: executionSummary.completedCount > 0 ? '#247044' : undefined }}>
            {executionSummary.completedCount > 0 ? `${executionSummary.passRate}%` : '—'}
          </strong>
          <small>
            {executionSummary.completedCount > 0
              ? `Avg duration ${formatDurationSeconds(executionSummary.avgDuration)}`
              : 'No completed runs'}
          </small>
        </div>
        <div className="metric-card">
          <span>Top Performing Model</span>
          <strong style={{ color: executionSummary.topPerformer ? '#247044' : undefined }}>
            {executionSummary.topPerformer ? `${executionSummary.topPerformer.avgScore}%` : '—'}
          </strong>
          <small>
            {executionSummary.topPerformer
              ? `${executionSummary.topPerformer.agentName} · ${executionSummary.topPerformer.modelName}`
              : 'No completed runs'}
          </small>
        </div>
      </div>

      {loading && projectGroups.length === 0 ? (
        <div className="empty-state compact" style={{ marginTop: 16 }}>Loading leaderboard…</div>
      ) : projectGroups.length === 0 ? (
        <div className="empty-state compact" style={{ marginTop: 16 }}>
          No finalized packages or Harbor runs yet.
        </div>
      ) : null}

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
