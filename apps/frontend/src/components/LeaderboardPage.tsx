import { useEffect, useMemo, useState } from 'react';
import { RefreshCw, Trophy } from 'lucide-react';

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

export function LeaderboardPage({
  apiUrl,
}: {
  apiUrl: string;
}) {
  const [agents, setAgents] = useState<HarborAgentSummary[]>([]);
  const [packages, setPackages] = useState<HarborPackageItem[]>([]);
  const [runs, setRuns] = useState<HarborRunEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadData = async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const [agentsRes, packagesRes, runsRes] = await Promise.all([
        fetch(`${apiUrl}/agents`).then(r => (r.ok ? r.json() : [])),
        fetch(`${apiUrl}/harbor-packages`).then(r => (r.ok ? r.json() : [])),
        fetch(`${apiUrl}/harbor/runs`).then(r => (r.ok ? r.json() : [])),
      ]);
      setAgents(Array.isArray(agentsRes) ? (agentsRes as HarborAgentSummary[]) : []);
      setPackages(Array.isArray(packagesRes) ? (packagesRes as HarborPackageItem[]) : []);
      setRuns(Array.isArray(runsRes) ? (runsRes as HarborRunEntry[]) : []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load leaderboard data.');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, [apiUrl]);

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

  return (
    <div className="page leaderboard-page">
      <div className="page-header">
        <div>
          <span className="eyebrow">Standings</span>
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
            <span className="eyebrow">Performance Standings</span>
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
    </div>
  );
}
