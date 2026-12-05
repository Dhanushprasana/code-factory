import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  BarChart3,
  Boxes,
  CheckCircle2,
  ClipboardList,
  ChevronRight,
  CircleGauge,
  Code2,
  Download,
  Edit2,
  ExternalLink,
  FolderKanban,
  GitBranch,
  History,
  Plus,
  Power,
  Search,
  Settings,
  Sparkles,
  Trash2,
  Trophy,
  X,
} from 'lucide-react';
import { LeaderboardPage, type HarborPackageItem, type HarborRunEntry } from './components/LeaderboardPage';
import { HarborRunDetailsPage } from './components/HarborRunDetailsPage';
import { BenchmarkExecutionDetailsPage } from './components/BenchmarkExecutionDetailsPage';
import { AgentOverviewCharts, type AgentChartStat } from './components/AgentOverviewCharts';
import { MultiSelectDropdown } from './components/MultiSelectDropdown';
import { HARBOR_INSTALLED_AGENTS } from './components/harborAgents';
import {
  type ReferenceArtifactsData,
  type ReferenceFileChange,
  type ReferenceModification,
  ReferenceSolutionViewer,
} from './components/ReferenceSolutionViewer';
import {
  buildFileTree,
  countTreeFiles,
  FileTreeRows,
  filterFileTree,
  findFileTreeNode,
  getFilePreviewKind,
} from './components/FileTreeHelpers';
import { IdePage } from './components/IdePage';
import { FileDetailPath } from './components/CopyPathButton';
import { ProjectProvider, useProject } from './context/ProjectContext';

const nav = [
  { to: '/', label: 'Overview', icon: CircleGauge },
  { to: '/projects', label: 'Projects', icon: FolderKanban },
  { to: '/analysis', label: 'Repository Analysis', icon: GitBranch },
  { to: '/tasks/new', label: 'Task Generator', icon: Sparkles },
  { to: '/tasks', label: 'Task Library', icon: ClipboardList },
  { to: '/benchmarks', label: 'Benchmarks', icon: BarChart3 },
  { to: '/leaderboard', label: 'Leaderboard', icon: Trophy },
  { to: '/settings', label: 'Settings', icon: Settings },
];

const apiUrl = 'http://127.0.0.1:4000/api/v1';

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function renderInlineMarkdown(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return <code key={idx}>{part.slice(1, -1)}</code>;
    }
    return part;
  });
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const text = await response.text();
  if (!response.ok) {
    let body: { message?: string } | null = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    throw new Error(body?.message ?? `Request failed (${response.status}).`);
  }
  if (!text) {
    return undefined as T;
  }
  return JSON.parse(text) as T;
}

type ProjectRepository = {
  id: string;
  repositoryId: string;
  repoRole: string;
  selectedBranch: string | null;
  selectedCommitSha: string | null;
  repository: { fullName: string; defaultBranch: string };
};
type AnalysisRecord = {
  id: string;
  repositoryId: string;
  snapshotId: string;
  commitSha: string;
  status: string;
  analyzerVersion: string;
  repository?: { fullName: string; cloneUrl: string; provider: string };
  createdAt: string;
  updatedAt?: string;
  errorMessage?: string | null;
  regressionStatus?: string | null;
  regressionResults?: Record<string, any> | null;
  regressionError?: string | null;
  warnings?: string[];
  summary?: Record<string, any> | null;
  report?: Record<string, any> | null;
  contextMarkdown?: string | null;
  contextStatus?: 'pending' | 'queued' | 'running' | 'completed' | 'failed' | null;
  contextError?: string | null;
};

type FeatureArea = {
  id: string;
  name: string;
  path: string;
  fileCount: number;
  routeCount: number;
  entityCount: number;
  testFileCount: number;
  testFiles: string[];
  documented: boolean;
};

type ModuleConnection = {
  source: string;
  target: string;
  calls: number;
};

function ModuleMapSvg({
  areas,
  connections,
  selectedAreaId,
  onSelect,
}: {
  areas: FeatureArea[];
  connections: ModuleConnection[];
  selectedAreaId: string;
  onSelect: (id: string) => void;
}) {
  const degreeMap = new Map<string, number>();
  for (const edge of connections) {
    degreeMap.set(edge.source, (degreeMap.get(edge.source) ?? 0) + edge.calls);
    degreeMap.set(edge.target, (degreeMap.get(edge.target) ?? 0) + edge.calls);
  }
  const ranked = [...areas]
    .filter(area => area.fileCount > 1 || (degreeMap.get(area.id) ?? 0) > 0 || area.routeCount > 0 || area.entityCount > 0)
    .sort((a, b) => {
      const degDiff = (degreeMap.get(b.id) ?? 0) - (degreeMap.get(a.id) ?? 0);
      if (degDiff !== 0) return degDiff;
      return b.fileCount - a.fileCount;
    });
  const nodes = (ranked.length > 0 ? ranked : areas).slice(0, 18);
  const positions = new Map(nodes.map((area, index) => [area.id, {
    x: 28 + (index % 3) * 302,
    y: 24 + Math.floor(index / 3) * 116,
  }]));
  const visibleConnections = connections.filter(edge => positions.has(edge.source) && positions.has(edge.target) && edge.source !== edge.target);
  const connectedIds = new Set<string>();
  if (selectedAreaId) {
    connectedIds.add(selectedAreaId);
    for (const edge of visibleConnections) {
      if (edge.source === selectedAreaId) connectedIds.add(edge.target);
      if (edge.target === selectedAreaId) connectedIds.add(edge.source);
    }
  }
  const height = Math.max(180, Math.ceil(nodes.length / 3) * 116 + 36);
  const shortenPath = (fullPath: string) => {
    if (fullPath.length <= 36) return fullPath;
    const parts = fullPath.split('/');
    if (parts.length <= 2) return `…${fullPath.slice(-33)}`;
    return `${parts[0]}/…/${parts.slice(-2).join('/')}`.slice(0, 36);
  };
  return <svg className="module-map-svg" viewBox={`0 0 940 ${height}`} role="img" aria-label="Repository module dependency map">
    <defs>
      <marker id="module-map-arrow" markerWidth="8" markerHeight="7" refX="7" refY="3.5" orient="auto"><path d="M0,0 L8,3.5 L0,7 z" fill="#9aa4b5" /></marker>
      <marker id="module-map-arrow-out" markerWidth="8" markerHeight="7" refX="7" refY="3.5" orient="auto"><path d="M0,0 L8,3.5 L0,7 z" fill="#4f46e5" /></marker>
      <marker id="module-map-arrow-in" markerWidth="8" markerHeight="7" refX="7" refY="3.5" orient="auto"><path d="M0,0 L8,3.5 L0,7 z" fill="#0d9488" /></marker>
    </defs>
    {visibleConnections.map(edge => {
      const source = positions.get(edge.source)!;
      const target = positions.get(edge.target)!;
      const isOutgoing = Boolean(selectedAreaId) && edge.source === selectedAreaId;
      const isIncoming = Boolean(selectedAreaId) && edge.target === selectedAreaId;
      const isDimmed = Boolean(selectedAreaId) && !isOutgoing && !isIncoming;
      const startX = source.x <= target.x ? source.x + 242 : source.x;
      const endX = source.x <= target.x ? target.x - 6 : target.x + 248;
      const startY = source.y + 38;
      const endY = target.y + 38;
      const midX = (startX + endX) / 2;
      const midY = (startY + endY) / 2;
      const ctrlOffset = source.y === target.y && Math.abs(source.x - target.x) > 350 ? -42 : 0;
      const stroke = isOutgoing ? '#4f46e5' : isIncoming ? '#0d9488' : '#8692a7';
      const marker = isOutgoing ? 'url(#module-map-arrow-out)' : isIncoming ? 'url(#module-map-arrow-in)' : 'url(#module-map-arrow)';
      return <g key={`${edge.source}-${edge.target}`} style={{ opacity: isDimmed ? 0.14 : isOutgoing || isIncoming ? 1 : 0.6 }}>
        <path
          className="module-map-edge"
          style={{ stroke, strokeWidth: isOutgoing || isIncoming ? 2.4 : 1.5 }}
          d={`M ${startX} ${startY} Q ${midX} ${midY + ctrlOffset}, ${endX} ${endY}`}
          markerEnd={marker}
        />
        {(isOutgoing || isIncoming || edge.calls > 1) && <g transform={`translate(${midX}, ${midY + ctrlOffset * 0.5})`}>
          <rect x="-18" y="-9" width="36" height="18" rx="9" fill="#fff" stroke={stroke} strokeWidth="1" />
          <text className="module-map-edge-label" x="0" y="3.5" style={{ fill: stroke, fontWeight: 600 }}>{edge.calls}</text>
        </g>}
      </g>;
    })}
    {nodes.map(area => {
      const position = positions.get(area.id)!;
      const isSelected = selectedAreaId === area.id;
      const isRelated = !selectedAreaId || connectedIds.has(area.id);
      const linkCount = degreeMap.get(area.id) ?? 0;
      const metricsParts = [
        `${area.fileCount} files`,
        area.testFileCount > 0 ? `${area.testFileCount} tests` : null,
        area.routeCount > 0 ? `${area.routeCount} routes` : null,
        area.entityCount > 0 ? `${area.entityCount} entities` : null,
        linkCount > 0 ? `${linkCount} links` : null,
      ].filter(Boolean).join(' · ');
      return <g
        key={area.id}
        className={`module-map-node ${isSelected ? 'selected' : ''}`}
        style={{ opacity: isRelated ? 1 : 0.45 }}
        transform={`translate(${position.x},${position.y})`}
        role="button"
        tabIndex={0}
        aria-label={`${area.path} module, ${area.fileCount} files`}
        onClick={() => onSelect(area.id)}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelect(area.id);
          }
        }}
      >
        <rect width="242" height="76" rx="8" />
        <text className="module-map-title" x="13" y="23">{area.name.length > 26 ? `${area.name.slice(0, 23)}…` : area.name}</text>
        <text className="module-map-meta" x="13" y="40" style={{ fill: '#475467' }}>{shortenPath(area.path)}</text>
        <text className="module-map-meta" x="13" y="58">{metricsParts}</text>
      </g>;
    })}
  </svg>;
}

type ExtractedTestCaseItem = {
  id: string;
  title: string;
  description: string;
  filePath: string;
  line: number;
  code: string;
  result: string;
};

function TestCasesByFeatureAccordion({
  testCases,
  existingFeatures,
}: {
  testCases: ExtractedTestCaseItem[];
  existingFeatures: Array<Record<string, any>>;
}) {
  const [filterText, setFilterText] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'passed' | 'failed' | 'skipped' | 'not_run'>('all');

  if (!testCases.length) return null;

  const query = filterText.trim().toLowerCase();
  const matchFeature = (tc: { title: string; filePath: string }) => {
    if (!existingFeatures.length) return 'General / Repository tests';
    const tcLower = `${tc.filePath} ${tc.title}`.toLowerCase();
    let bestName = 'General / Unmapped tests';
    let bestScore = 0;
    for (const feat of existingFeatures) {
      const featName = String(feat.name ?? 'Feature');
      let score = 0;
      const modPath = typeof feat.module_path === 'string' ? feat.module_path.trim().toLowerCase() : '';
      if (modPath && (tc.filePath.toLowerCase() === modPath || tc.filePath.toLowerCase().startsWith(`${modPath}/`))) {
        score += 10 + Math.min(10, modPath.split('/').length);
      }
      const evFiles = Array.isArray(feat.evidence_files) ? feat.evidence_files : [];
      for (const ev of evFiles) {
        if (typeof ev !== 'string') continue;
        const evLower = ev.toLowerCase();
        const evDir = evLower.includes('/') ? evLower.slice(0, evLower.lastIndexOf('/')) : '';
        const evStem = (evLower.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
        if (evDir && tc.filePath.toLowerCase().startsWith(`${evDir}/`)) score += 6;
        if (evStem.length >= 3 && tc.filePath.toLowerCase().includes(evStem)) score += 8;
      }
      const nameTokens = featName.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 3);
      for (const tok of nameTokens) {
        if (tcLower.includes(tok)) score += 4;
      }
      const keySyms = Array.isArray(feat.key_symbols) ? feat.key_symbols : [];
      for (const sym of keySyms) {
        const symName = (typeof sym === 'string' ? sym : String(sym?.name ?? '')).toLowerCase();
        if (symName.length >= 3 && tcLower.includes(symName)) score += 3;
      }
      if (score > bestScore) {
        bestScore = score;
        bestName = featName;
      }
    }
    return bestName;
  };

  const filtered = testCases.filter(tc =>
    (statusFilter === 'all' || tc.result === statusFilter)
    && (!query || tc.title.toLowerCase().includes(query) || tc.filePath.toLowerCase().includes(query) || matchFeature(tc).toLowerCase().includes(query)),
  );
  const grouped = new Map<string, typeof filtered>();
  for (const tc of filtered) {
    const featureName = matchFeature(tc);
    const list = grouped.get(featureName) ?? [];
    list.push(tc);
    grouped.set(featureName, list);
  }
  const groups = Array.from(grouped.entries()).sort((a, b) => {
    if (a[0] === 'General / Unmapped tests') return 1;
    if (b[0] === 'General / Unmapped tests') return -1;
    return b[1].length - a[1].length;
  });

  const passedCount = testCases.filter(c => c.result === 'passed').length;
  const failedCount = testCases.filter(c => c.result === 'failed').length;
  const skippedCount = testCases.filter(c => c.result === 'skipped').length;

  return <details className="benchmark-evidence" style={{ margin: '10px 0 0' }}>
    <summary>Test cases by existing feature ({testCases.length} across {groups.length} features) · {passedCount} passed · {failedCount} failed · {skippedCount} skipped</summary>
    <div style={{ padding: '10px 12px', display: 'grid', gap: '8px' }}>
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
        <input
          type="search"
          placeholder="Filter by feature, test title, or file"
          value={filterText}
          onChange={event => setFilterText(event.target.value)}
          style={{ flex: 1, minWidth: '220px' }}
        />
        <select
          value={statusFilter}
          onChange={event => setStatusFilter(event.target.value as any)}
        >
          <option value="all">All results ({testCases.length})</option>
          <option value="passed">Passed ({passedCount})</option>
          <option value="failed">Failed ({failedCount})</option>
          <option value="skipped">Skipped ({skippedCount})</option>
          <option value="not_run">Not run</option>
        </select>
      </div>
      <div style={{ maxHeight: '520px', overflowY: 'auto', display: 'grid', gap: '8px' }}>
        {groups.map(([featureName, cases]) => {
          const fPassed = cases.filter(c => c.result === 'passed').length;
          const fFailed = cases.filter(c => c.result === 'failed').length;
          const fSkipped = cases.filter(c => c.result === 'skipped').length;
          return <details key={featureName} className="reference-repository-evidence" open={groups.length <= 4}>
            <summary style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span>{featureName}</span>
              <span className="analysis-tag">{cases.length} test cases</span>
              {fPassed > 0 && <span className="status green">{fPassed} passed</span>}
              {fFailed > 0 && <span className="status amber">{fFailed} failed</span>}
              {fSkipped > 0 && <span className="status gray">{fSkipped} skipped</span>}
            </summary>
            <div style={{ padding: '8px', display: 'grid', gap: '6px' }}>
              {cases.slice(0, 120).map(tc => (
                <details key={tc.id} style={{ border: '1px solid #e5e9f0', borderRadius: '6px', padding: '6px 10px', background: '#fff' }}>
                  <summary style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '12px' }}>
                    <span className={`status ${tc.result === 'passed' ? 'green' : tc.result === 'failed' ? 'amber' : 'gray'}`}>{tc.result}</span>
                    <strong style={{ color: '#344054' }}>{tc.title}</strong>
                    <code style={{ marginLeft: 'auto', color: '#667085', fontSize: '11px' }}>{tc.filePath}:{tc.line}</code>
                  </summary>
                  <div className="reference-command-evidence" style={{ marginTop: '8px', padding: '8px 0 0', borderTop: '1px solid #edf0f4' }}>
                    <p style={{ color: '#475467', margin: '0 0 6px' }}>
                      <strong>Feature:</strong> {featureName} · <strong>Description:</strong> {tc.description} · <strong>Result:</strong> {tc.result}
                    </p>
                    <pre>{tc.code}</pre>
                  </div>
                </details>
              ))}
              {cases.length > 120 && <p className="analysis-hint" style={{ margin: '4px 0 0' }}>Showing first 120 of {cases.length} test cases in this feature. Use the filter above to narrow down.</p>}
            </div>
          </details>;
        })}
        {groups.length === 0 && <p className="analysis-hint" style={{ margin: '4px 0 0' }}>No test cases match this filter.</p>}
      </div>
    </div>
  </details>;
}

function RemoteTestCasesByFeature({ endpoint, refreshKey }: { endpoint: string; refreshKey: string }) {
  const [data, setData] = useState<{
    testCases: ExtractedTestCaseItem[];
    existingFeatures: Array<Record<string, any>>;
  }>({ testCases: [], existingFeatures: [] });

  useEffect(() => {
    let active = true;
    request<{ testCases?: ExtractedTestCaseItem[]; existingFeatures?: Array<Record<string, any>> }>(endpoint)
      .then(res => {
        if (active) {
          setData({
            testCases: Array.isArray(res.testCases) ? res.testCases : [],
            existingFeatures: Array.isArray(res.existingFeatures) ? res.existingFeatures : [],
          });
        }
      })
      .catch(() => {
        if (active) setData({ testCases: [], existingFeatures: [] });
      });
    return () => { active = false; };
  }, [endpoint, refreshKey]);

  return <TestCasesByFeatureAccordion testCases={data.testCases} existingFeatures={data.existingFeatures} />;
}

function Shell() {
  const { pathname } = useLocation();
  const [modal, setModal] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('forgebench.sidebarCollapsed') === 'true';
    } catch {
      return false;
    }
  });
  const { projects, projectId, setProjectId, loadingProjects } = useProject();

  const toggleSidebar = () => {
    setSidebarCollapsed(prev => {
      const next = !prev;
      try {
        localStorage.setItem('forgebench.sidebarCollapsed', String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  return (
    <div className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <aside className="sidebar">
        <div className="sidebar-top">
          <button
            type="button"
            className={`sidebar-hamburger ${!sidebarCollapsed ? 'open' : ''}`}
            onClick={toggleSidebar}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!sidebarCollapsed}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            <span className="hamburger-icon" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
          </button>
        </div>
        <nav aria-label="Primary navigation">
          {nav.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              title={sidebarCollapsed ? label : undefined}
              className={({ isActive }) => {
                const active = to === '/tasks' ? isActive && pathname !== '/tasks/new' : isActive;
                return `nav-item ${active ? 'active' : ''}`;
              }}
            >
              <Icon size={18} /><span>{label}</span>
            </NavLink>
          ))}
        </nav>
      </aside>
      <main>
        <header className="topbar">
          <div className="topbar-left">
            <div className="brand">
              <div className="brand-mark">F</div>
              <div className="brand-text"><strong>ForgeBench</strong><span>Benchmark Studio</span></div>
            </div>
          </div>
          <div className="topbar-right">
            <div className="global-project-filter">
              <label htmlFor="global-project-select">Project</label>
              <select
                id="global-project-select"
                value={projectId}
                onChange={event => setProjectId(event.target.value)}
                disabled={loadingProjects}
              >
                <option value="">All projects</option>
                {projects.map(project => (
                  <option key={project.id} value={project.id}>{project.name}</option>
                ))}
              </select>
            </div>
            <button className="primary-button" onClick={() => setModal(true)}><Plus size={17} /> New project</button>
          </div>
        </header>
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/projects" element={<Projects onNewProject={() => setModal(true)} />} />
          <Route path="/tasks/new" element={<TaskGeneratorPage />} />
          <Route path="/tasks/:taskId" element={<TaskLibraryPage />} />
          <Route path="/tasks" element={<TaskLibraryPage />} />
          <Route path="/benchmarks" element={<BenchmarksPage />} />
          <Route path="/benchmarks/executions/:executionId" element={<BenchmarkExecutionDetailsPage apiUrl={apiUrl} />} />
          <Route path="/benchmarks/harbor-runs/:jobId" element={<HarborRunDetailsPage apiUrl={apiUrl} />} />
          <Route path="/leaderboard" element={<LeaderboardPage apiUrl={apiUrl} />} />
          <Route path="/leaderboard/runs/:jobId" element={<HarborRunDetailsPage apiUrl={apiUrl} />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/analysis" element={<AnalysisPage />} />
          <Route path="/analysis/:analysisId" element={<AnalysisPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      {modal && <NewProjectModal onClose={() => setModal(false)} onCreated={() => window.dispatchEvent(new Event('forgebench-projects-updated'))} />}
    </div>
  );
}

function PageHeader({ eyebrow, title, action }: { eyebrow: string; title: string; action?: React.ReactNode }) {
  return <div className="page-header"><div><span className="eyebrow">{eyebrow}</span><h1>{title}</h1></div>{action}</div>;
}

function Overview() {
  const navigate = useNavigate();
  const { setProjectId } = useProject();
  const [dashboard, setDashboard] = useState<{ totalProjects: number; repositoriesConnected: number } | null>(null);
  const [projects, setProjects] = useState<any[]>([]);
  const [agentsCount, setAgentsCount] = useState<number | null>(null);
  const [agentStats, setAgentStats] = useState<AgentChartStat[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    const load = async () => {
      try {
        const [summary, projectItems, repositoryItems, agentItems, harborRuns] = await Promise.all([
          request<{ totalProjects: number; repositoriesConnected: number }>(`${apiUrl}/dashboard`),
          request<any[]>(`${apiUrl}/projects`),
          request<any[]>(`${apiUrl}/repositories`),
          request<any[]>(`${apiUrl}/agents`).catch(() => []),
          request<HarborRunEntry[]>(`${apiUrl}/harbor/runs`).catch(() => []),
        ]);
        setDashboard(summary);
        setAgentsCount(agentItems.length);
        setAgentStats(
          agentItems.map((agent: any) => {
            const runs = harborRuns.filter(r => r.agentId === agent.id);
            const completed = runs.filter(r => r.status === 'passed' || r.status === 'failed');
            const passed = runs.filter(r => r.status === 'passed');
            const avgScore = completed.length
              ? Math.round(completed.reduce((acc, r) => acc + r.score, 0) / completed.length)
              : 0;
            const avgDuration = completed.length
              ? Math.round(completed.reduce((acc, r) => acc + r.durationSeconds, 0) / completed.length)
              : 0;
            return {
              agentId: agent.id,
              agentName: agent.name,
              provider: agent.provider,
              avgScore,
              avgDuration,
              totalRuns: runs.length,
              passedRuns: passed.length,
            };
          }),
        );
        setProjects(projectItems.map(project => ({
          ...project,
          repositoryCount: repositoryItems.filter(item => item.projectId === project.id).length,
        })));
        setError('');
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : 'Could not load workspace data.');
      }
    };
    void load();
    window.addEventListener('forgebench-projects-updated', load);
    return () => window.removeEventListener('forgebench-projects-updated', load);
  }, []);
  return (
    <div className="page">
      <PageHeader eyebrow="Workspace" title="Overview" />
      {error && <div className="inline-notice error" role="alert">{error}</div>}
      <div className="metric-grid" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', maxWidth: '920px' }}>
        <div className="metric-card"><span>Projects</span><strong>{dashboard?.totalProjects ?? '—'}</strong><small>{dashboard ? 'Saved in this workspace' : 'Loading workspace data'}</small></div>
        <div className="metric-card"><span>Connected repositories</span><strong>{dashboard?.repositoriesConnected ?? '—'}</strong><small>{dashboard ? 'Unique GitHub repositories' : 'Loading workspace data'}</small></div>
        <div className="metric-card"><span>Coding agents</span><strong>{agentsCount ?? '—'}</strong><small>{agentsCount !== null ? 'Registered benchmark agents' : 'Loading agents'}</small></div>
      </div>
      <AgentOverviewCharts stats={agentStats} />
      <section className="panel">
        <div className="panel-head"><div><span className="eyebrow">Workspace data</span><h2>Projects</h2></div></div>
        {projects.length ? projects.slice(0, 5).map(project => (
          <ProjectRow
            key={project.id}
            name={project.name}
            repos={`${project.repositoryCount} connected ${project.repositoryCount === 1 ? 'repository' : 'repositories'}`}
            status={project.status === 'active' ? 'Active' : project.status}
            onClick={() => {
              setProjectId(project.id);
              navigate('/projects');
            }}
          />
        )) : !error && <div className="empty-state compact">{dashboard ? 'No projects yet. Create a project to connect repositories.' : 'Loading projects…'}</div>}
      </section>
    </div>
  );
}

function ProjectRow({ name, repos, status, onClick }: { name: string; repos: string; status: string; onClick: () => void }) {
  return <button type="button" className="project-row" onClick={onClick}><div className="project-icon"><Boxes size={18} /></div><div className="row-main"><strong>{name}</strong><span>{repos}</span></div><span className={`status ${status === 'Active' ? 'green' : 'gray'}`}>{status}</span><ChevronRight size={16} /></button>;
}

function Projects({ onNewProject }: { onNewProject: () => void }) {
  const navigate = useNavigate();
  const { projects, projectId, setProjectId, projectsError, refreshProjects } = useProject();
  const [components, setComponents] = useState<any[]>([]);
  const [repoModal, setRepoModal] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (projectsError) {
      setError(projectsError);
    }
  }, [projectsError]);
  useEffect(() => {
    if (!projectId) {
      setComponents([]);
      return;
    }
    request<any[]>(`${apiUrl}/projects/${projectId}/repositories`)
      .then(setComponents)
      .catch(reason => setError(reason instanceof Error ? reason.message : 'Could not load repositories.'));
  }, [projectId]);
  const selectedProject = projects.find(project => project.id === projectId);
  const clone = async (association: any) => {
    setError('');
    setNotice('');
    try {
      await request(`${apiUrl}/projects/${projectId}/repositories/${association.repositoryId}/snapshots`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ branch: association.selectedBranch, commitSha: association.selectedCommitSha }),
      });
      setNotice(`Pinned snapshot ${association.selectedCommitSha.slice(0, 12)} cloned and verified.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Snapshot clone failed.');
    }
  };
  const removeRepository = async (association: any) => {
    if (!window.confirm(`Disconnect ${association.repository.fullName} from this project? The repository record and snapshots will be kept.`)) return;
    try {
      await request(`${apiUrl}/projects/${projectId}/repositories/${association.repositoryId}`, { method: 'DELETE' });
      setComponents(items => items.filter(item => item.id !== association.id));
      setNotice(`${association.repository.fullName} disconnected from this project.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not disconnect repository.');
    }
  };
  const deleteProject = async () => {
    if (!selectedProject || !window.confirm(`Delete "${selectedProject.name}"? Project links will be removed; repository records and snapshots are retained.`)) return;
    try {
      await request(`${apiUrl}/projects/${projectId}`, { method: 'DELETE' });
      await refreshProjects();
      setNotice('Project deleted. Repository records and snapshots were retained.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not delete project.');
    }
  };
  return (
    <div className="page">
      <PageHeader eyebrow="Portfolio" title="Projects" />
      {error && <div className="inline-notice error" role="alert">{error}</div>}
      {notice && <div className="inline-notice" role="status">{notice}</div>}
      {projects.length === 0 ? <section className="panel empty-state"><h2>Create a project to get started</h2><p>Projects group repositories and their pinned commit baselines.</p><button className="primary-button" onClick={onNewProject}><Plus size={17} /> New project</button></section> : !selectedProject ? (
        <div className="project-cards-grid">
          {projects.map(project => (
            <button
              key={project.id}
              type="button"
              className="project-card"
              onClick={() => setProjectId(project.id)}
            >
              <div className="project-card-head">
                <div className="project-card-identity">
                  <div className="project-logo">{(project.name ?? 'P').slice(0, 2).toUpperCase()}</div>
                  <h2>{project.name}</h2>
                </div>
                <span className={`status ${project.status === 'active' ? 'green' : 'gray'}`}>
                  {project.status === 'active' ? 'Active' : project.status}
                </span>
              </div>
              <p>{project.description || 'Project repositories and immutable baselines.'}</p>
              <div className="project-card-meta">
                <span>Open project workspace</span>
                <ChevronRight size={15} />
              </div>
            </button>
          ))}
        </div>
      ) : <>
        <div className="project-detail">
          <aside className="project-summary">
            <div className="project-logo">{(selectedProject?.name ?? 'P').slice(0, 2).toUpperCase()}</div><h2>{selectedProject?.name}</h2><p>{selectedProject?.description || 'Project repositories and immutable baselines.'}</p>
            <div className="summary-meta"><span>Components <strong>{components.length}</strong></span><span>Commits pinned <strong>{components.filter(item => item.selectedCommitSha).length}</strong></span></div>
            <button className="secondary-button danger-button" onClick={deleteProject}>Delete project</button>
          </aside>
          <section className="component-panel">
            <div className="panel-head"><div><span className="eyebrow">Project components</span><h2>Repository baselines</h2></div><div className="panel-actions"><button className="secondary-button" onClick={() => request<{ url: string }>(`${apiUrl}/github/install-url`).then(result => window.open(result.url, '_blank', 'noopener,noreferrer')).catch(reason => setError(reason.message))}>Connect GitHub</button><button className="secondary-button" onClick={() => setRepoModal(true)}><Plus size={16} /> Add repository</button></div></div>
            {components.length === 0 && <div className="empty-state compact">No repositories connected to this project yet.</div>}
            {components.map(association => <div className="repository-row" key={association.id}><div className="repo-icon"><GitBranch size={18} /></div><div className="row-main"><strong>{association.repository.fullName}</strong><span>{association.repoRole} · branch {association.selectedBranch || association.repository.defaultBranch}</span></div><code title={association.selectedCommitSha}>{association.selectedCommitSha?.slice(0, 12) ?? 'No commit'}</code><button className="secondary-button" onClick={() => clone(association)}>Clone snapshot</button><button className="secondary-button" disabled={!association.selectedCommitSha} onClick={() => navigate(`/analysis?projectId=${encodeURIComponent(projectId)}&repositoryId=${encodeURIComponent(association.repositoryId)}`)}>Analyze</button><button className="secondary-button danger-button" onClick={() => removeRepository(association)}>Remove</button></div>)}
          </section>
        </div>
      </>}
      {repoModal && projectId && <AddRepositoryModal projectId={projectId} onClose={() => setRepoModal(false)} onAdded={() => {
        setRepoModal(false);
        request<any[]>(`${apiUrl}/projects/${projectId}/repositories`).then(setComponents).catch(reason => setError(reason.message));
      }} />}
    </div>
  );
}

function AnalysisPage() {
  const navigate = useNavigate();
  const { analysisId } = useParams();
  const [searchParams] = useSearchParams();
  const { projectId, setProjectId, projectsError } = useProject();
  const [associations, setAssociations] = useState<ProjectRepository[]>([]);
  const [repositoryId, setRepositoryId] = useState(searchParams.get('repositoryId') ?? '');
  const [history, setHistory] = useState<AnalysisRecord[]>([]);
  const [analysis, setAnalysis] = useState<AnalysisRecord | null>(null);
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const [analysisView, setAnalysisView] = useState<
    'overview' | 'existing_features' | 'structure' | 'tests' | 'modules' | 'frontend'
  >('overview');
  const [liveBrowser, setLiveBrowser] = useState<{
    available?: boolean;
    status?: string;
    current_path?: string;
    screenshot_b64?: string | null;
    cursor?: { x: number; y: number; label?: string; page_path?: string; selector?: string } | null;
    viewport?: { width: number; height: number };
    cursor_trace?: Array<{ x: number; y: number; label?: string; page_path?: string; selector?: string }>;
    generated_test_preview?: string;
  } | null>(null);
  const [testQuery, setTestQuery] = useState('');
  const [selectedTestFilePath, setSelectedTestFilePath] = useState('');
  const [fileContentState, setFileContentState] = useState<{
    path: string;
    loading: boolean;
    error: string;
    content: string | null;
    binary: boolean;
    truncated: boolean;
    size: number;
  } | null>(null);
  const [existingFeatureQuery, setExistingFeatureQuery] = useState('');
  const [existingFeatureCategory, setExistingFeatureCategory] = useState('all');
  const [llmConfigs, setLlmConfigs] = useState<LlmConfig[]>([]);
  const [activeLlm, setActiveLlm] = useState<LlmConfig | null>(null);
  const [selectedFeatureLlmId, setSelectedFeatureLlmId] = useState('');
  const [analyzeModalOpen, setAnalyzeModalOpen] = useState(false);
  const [analyzeModelId, setAnalyzeModelId] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!historyOpen) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (historyMenuRef.current && !historyMenuRef.current.contains(event.target as Node)) {
        setHistoryOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setHistoryOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [historyOpen]);
  const [extractingFeatures, setExtractingFeatures] = useState(false);
  const [runningRegression, setRunningRegression] = useState(false);
  const [regressionLogs, setRegressionLogs] = useState('');
  const [extractedTestCases, setExtractedTestCases] = useState<ExtractedTestCaseItem[]>([]);
  const [fileQuery, setFileQuery] = useState('');
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const [selectedAreaId, setSelectedAreaId] = useState('');
  const [selectedFilePath, setSelectedFilePath] = useState('');

  useEffect(() => {
    setAnalysisView('overview');
    setTestQuery('');
    setSelectedTestFilePath('');
    setFileContentState(null);
    setExistingFeatureQuery('');
    setExistingFeatureCategory('all');
    setFileQuery('');
    setExpandedPaths(new Set());
    setSelectedAreaId('');
    setSelectedFilePath('');
  }, [analysisId]);

  useEffect(() => {
    let active = true;
    request<LlmConfig[]>(`${apiUrl}/llm-configs`)
      .then(items => {
        if (!active) return;
        setLlmConfigs(items);
        const preferred = items.find(item => item.isSelected) ?? items[0] ?? null;
        setActiveLlm(preferred);
        setSelectedFeatureLlmId(current => current || preferred?.id || '');
        setAnalyzeModelId(current => current || preferred?.id || '');
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const paramProjectId = searchParams.get('projectId');
    if (paramProjectId) {
      setProjectId(paramProjectId);
    }
  }, [searchParams, setProjectId]);

  useEffect(() => {
    if (projectsError) setError(projectsError);
  }, [projectsError]);

  useEffect(() => {
    if (!projectId) {
      setAssociations([]);
      setRepositoryId('');
      return;
    }
    let active = true;
    request<ProjectRepository[]>(`${apiUrl}/projects/${projectId}/repositories`)
      .then(items => {
        if (!active) return;
        setAssociations(items);
        setRepositoryId(current => items.some(item => item.repositoryId === current)
          ? current
          : (items.some(item => item.repositoryId === searchParams.get('repositoryId'))
            ? searchParams.get('repositoryId')!
            : (items[0]?.repositoryId ?? '')));
      })
      .catch(reason => {
        if (active) setError(reason instanceof Error ? reason.message : 'Could not load project repositories.');
      });
    return () => { active = false; };
  }, [projectId, searchParams]);

  useEffect(() => {
    if (!repositoryId) {
      setHistory([]);
      return;
    }
    let active = true;
    request<AnalysisRecord[]>(`${apiUrl}/repositories/${repositoryId}/analyses`)
      .then(items => { if (active) setHistory(items); })
      .catch(reason => {
        if (active) setError(reason instanceof Error ? reason.message : 'Could not load analysis history.');
      });
    return () => { active = false; };
  }, [repositoryId, analysisId]);

  useEffect(() => {
    if (!analysisId) {
      setAnalysis(null);
      return;
    }
    let active = true;
    let timer: number | undefined;
    const load = async () => {
      try {
        const result = await request<AnalysisRecord>(`${apiUrl}/analyses/${analysisId}`);
        if (!active) return;
        setAnalysis(result);
        setError('');
        if (
          result.status === 'queued' ||
          result.status === 'running' ||
          result.regressionStatus === 'queued' ||
          result.regressionStatus === 'running'
        ) {
          timer = window.setTimeout(load, 1500);
        }
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'Could not load repository analysis.');
      }
    };
    void load();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [analysisId]);

  useEffect(() => {
    if (!analysisId || (analysis?.regressionStatus !== 'queued' && analysis?.regressionStatus !== 'running')) {
      return;
    }
    let active = true;
    let timer: number | undefined;
    const pollLogs = async () => {
      try {
        const res = await request<{ logs?: string }>(`${apiUrl}/analyses/${analysisId}/regression/logs`);
        if (!active) return;
        if (typeof res.logs === 'string') {
          setRegressionLogs(res.logs);
        }
      } catch {
        // Ignore transient log polling errors while runner starts.
      }
      if (active) {
        timer = window.setTimeout(pollLogs, 1500);
      }
    };
    void pollLogs();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [analysisId, analysis?.regressionStatus]);

  useEffect(() => {
    if (!analysisId || analysis?.status !== 'completed') {
      setExtractedTestCases([]);
      return;
    }
    let active = true;
    request<{ testCases?: typeof extractedTestCases }>(`${apiUrl}/analyses/${analysisId}/test-cases`)
      .then(res => {
        if (active && Array.isArray(res.testCases)) {
          setExtractedTestCases(res.testCases);
        }
      })
      .catch(() => {
        if (active) setExtractedTestCases([]);
      });
    return () => { active = false; };
  }, [analysisId, analysis?.status, analysis?.regressionStatus]);

  useEffect(() => {
    if (!analysis?.id || (analysis.status !== 'queued' && analysis.status !== 'running')) {
      return;
    }
    let active = true;
    const pollLive = async () => {
      try {
        const data = await request<typeof liveBrowser>(`${apiUrl}/analyses/${analysis.id}/live-browser`);
        if (active && data) setLiveBrowser(data);
      } catch {
        // Ignore transient polling errors while container warms up
      }
    };
    void pollLive();
    const interval = window.setInterval(() => {
      void pollLive();
    }, 100);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [analysis?.id, analysis?.status]);

  useEffect(() => {
    if (!analysis?.summary || !llmConfigs.length) return;
    const summaryLlmId = typeof analysis.summary.ai_features_llm_config_id === 'string'
      ? analysis.summary.ai_features_llm_config_id
      : typeof analysis.summary.requested_llm_config_id === 'string'
        ? analysis.summary.requested_llm_config_id
        : '';
    if (summaryLlmId && llmConfigs.some(cfg => cfg.id === summaryLlmId)) {
      setSelectedFeatureLlmId(summaryLlmId);
      return;
    }
    const modelName = typeof analysis.summary.ai_features_model === 'string' ? analysis.summary.ai_features_model : '';
    const providerName = typeof analysis.summary.ai_features_provider === 'string' ? analysis.summary.ai_features_provider : '';
    if (modelName) {
      const matched = llmConfigs.find(cfg => cfg.model === modelName && (!providerName || cfg.provider === providerName));
      if (matched) {
        setSelectedFeatureLlmId(matched.id);
      }
    }
  }, [analysis?.id, analysis?.summary?.ai_features_llm_config_id, analysis?.summary?.requested_llm_config_id, analysis?.summary?.ai_features_model, analysis?.summary?.ai_features_provider, llmConfigs]);

  const selectedAssociation = associations.find(item => item.repositoryId === repositoryId);

  const openAnalyzeModal = () => {
    if (!selectedAssociation?.selectedCommitSha) return;
    setAnalyzeModelId(selectedFeatureLlmId || activeLlm?.id || llmConfigs[0]?.id || '');
    setAnalyzeModalOpen(true);
  };

  const startAnalysis = async (chosenLlmConfigId?: string) => {
    if (!selectedAssociation?.selectedCommitSha) return;
    setStarting(true);
    setError('');
    setAnalyzeModalOpen(false);
    if (chosenLlmConfigId) {
      setSelectedFeatureLlmId(chosenLlmConfigId);
    }
    try {
      const result = await request<AnalysisRecord>(
        `${apiUrl}/repositories/${selectedAssociation.repositoryId}/analyze`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            commitSha: selectedAssociation.selectedCommitSha,
            ...(chosenLlmConfigId ? { llmConfigId: chosenLlmConfigId } : {}),
          }),
        },
      );
      navigate(`/analysis/${result.id}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start repository analysis.');
    } finally {
      setStarting(false);
    }
  };

  const summary = analysis?.summary;
  const report = analysis?.report;
  const dependencies = Object.entries(summary?.dependencies ?? {})
    .flatMap(([ecosystem, packages]) => Array.isArray(packages)
      ? packages.map((item: any) => ({ ecosystem, ...item }))
      : [])
    .slice(0, 40);
  const graph = report?.graph as { nodes?: any[]; edges?: any[] } | undefined;
  const features = Array.isArray(summary?.features) ? summary.features : [];
  const repositoryProfile = (summary?.repository_profile ?? report?.repository_profile ?? null) as Record<string, any> | null;
  const existingFeatures = (Array.isArray(summary?.existing_features)
    ? summary.existing_features
    : Array.isArray(report?.existing_features)
      ? report.existing_features
      : []) as Array<Record<string, any>>;
  const nicheDetails = (summary?.niche_details ?? report?.niche_details ?? null) as Record<string, any> | null;
  const aiRepositoryOverview = typeof summary?.ai_repository_overview === 'string' ? summary.ai_repository_overview : '';
  const aiExistingFeatures = (Array.isArray(summary?.ai_existing_features)
    ? summary.ai_existing_features
    : Array.isArray(report?.ai_existing_features)
      ? report.ai_existing_features
      : []) as Array<Record<string, any>>;
  const aiFeatureInventory = (Array.isArray(summary?.ai_feature_inventory)
    ? summary.ai_feature_inventory
    : Array.isArray(report?.ai_feature_inventory)
      ? report.ai_feature_inventory
      : []) as Array<Record<string, any>>;
  const activeExistingFeatures = aiExistingFeatures.length > 0 ? aiExistingFeatures : existingFeatures;
  const existingFeatureCategories = Array.from(new Set(activeExistingFeatures.map(item => String(item.category ?? 'Core Capability'))));
  const visibleExistingFeatures = activeExistingFeatures.filter(item => {
    const text = `${item.name ?? ''} ${item.description ?? item.summary ?? ''} ${item.module_path ?? ''} ${(item.evidence_files ?? []).join(' ')} ${(item.key_symbols ?? []).map((s: any) => typeof s === 'string' ? s : s.name).join(' ')}`.toLowerCase();
    const matchesQuery = text.includes(existingFeatureQuery.trim().toLowerCase());
    const matchesCategory = existingFeatureCategory === 'all' || String(item.category ?? '') === existingFeatureCategory;
    return matchesQuery && matchesCategory;
  });
  const modules = Array.isArray(summary?.modules) ? summary.modules : [];
  const directoryTree = Array.isArray(report?.directory_tree) ? report.directory_tree : [];
  const apiRoutes = Array.isArray(summary?.api_routes) ? summary.api_routes : [];
  const databaseEntities = Array.isArray(summary?.database_entities) ? summary.database_entities : [];
  const testFiles = Array.isArray(report?.tests?.files) ? report.tests.files : [];
  const declaredTestSymbols = Array.isArray(report?.tests?.declared_test_symbols) ? report.tests.declared_test_symbols : [];
  const visibleTestFiles = testFiles.filter((file: string) => file.toLowerCase().includes(testQuery.trim().toLowerCase()));
  const fileTree = useMemo(() => buildFileTree(directoryTree), [directoryTree]);
  const filteredFileTree = useMemo(() => filterFileTree(fileTree, fileQuery.trim().toLowerCase()), [fileTree, fileQuery]);
  const featureAreas = useMemo<FeatureArea[]>(() => {
    const fileEntries = directoryTree.filter((entry: any) => entry.type === 'file');
    if (modules.length) {
      return modules.map((module: any) => {
        const path = String(module.path);
        const underModule = (filePath: string) => filePath === path || filePath.startsWith(`${path}/`);
        return {
          id: path,
          name: String(module.name ?? path.split('/').pop()),
          path,
          fileCount: Number(module.file_count ?? fileEntries.filter((entry: any) => underModule(entry.path)).length),
          routeCount: Number(module.api_route_count ?? apiRoutes.filter((route: any) => underModule(route.file_path)).length),
          entityCount: Number(module.database_entity_count ?? databaseEntities.filter((entity: any) => underModule(entity.file_path)).length),
          testFileCount: Number(module.test_file_count ?? testFiles.filter((file: string) => underModule(file)).length),
          testFiles: testFiles.filter((file: string) => underModule(file)),
          documented: false,
        };
      });
    }
    return features.map((feature: any, index: number) => ({
      id: `documented-${index}`,
      name: String(feature.name ?? feature),
      path: String(feature.source ?? 'README.md'),
      fileCount: 0,
      routeCount: 0,
      entityCount: 0,
      testFileCount: 0,
      testFiles: [],
      documented: true,
    }));
  }, [modules, directoryTree, apiRoutes, databaseEntities, testFiles, features]);
  const selectedArea = featureAreas.find(area => area.id === selectedAreaId) ?? featureAreas[0];
  const selectedTreeNode = findFileTreeNode(fileTree, selectedFilePath);
  const selectedRoutes = selectedTreeNode?.type === 'file' ? apiRoutes.filter((item: any) => item.file_path === selectedFilePath) : [];
  const selectedEntities = selectedTreeNode?.type === 'file' ? databaseEntities.filter((item: any) => item.file_path === selectedFilePath) : [];
  const selectedSymbols = selectedTreeNode?.type === 'file' ? (report?.symbols ?? []).filter((item: any) => item.file_path === selectedFilePath) : [];
  const selectedModule = featureAreas.filter(area => !area.documented && (selectedFilePath === area.path || selectedFilePath.startsWith(`${area.path}/`))).sort((a, b) => b.path.length - a.path.length)[0];
  const activePreviewPath = analysisView === 'structure' && selectedTreeNode?.type === 'file'
    ? selectedFilePath
    : analysisView === 'tests'
      ? selectedTestFilePath
      : '';
  const moduleConnections = useMemo<ModuleConnection[]>(() => {
    const nodeById = new Map((graph?.nodes ?? []).map((node: any) => [node.id, node]));
    const moduleForFile = (filePath?: string) => {
      if (!filePath) return undefined;
      return modules
        .filter((module: any) => filePath === module.path || filePath.startsWith(`${module.path}/`))
        .sort((left: any, right: any) => right.path.length - left.path.length)[0]?.path as string | undefined;
    };
    const counts = new Map<string, ModuleConnection>();
    for (const edge of graph?.edges ?? []) {
      if (edge.type !== 'calls') continue;
      const sourceModule = moduleForFile(nodeById.get(edge.source)?.file_path);
      const targetModule = moduleForFile(nodeById.get(edge.target)?.file_path);
      if (!sourceModule || !targetModule || sourceModule === targetModule) continue;
      const key = `${sourceModule}\u0000${targetModule}`;
      const current = counts.get(key) ?? { source: sourceModule, target: targetModule, calls: 0 };
      current.calls += 1;
      counts.set(key, current);
    }
    return [...counts.values()];
  }, [graph, modules]);

  useEffect(() => {
    if (featureAreas.length && !featureAreas.some(area => area.id === selectedAreaId)) {
      setSelectedAreaId(featureAreas[0].id);
    }
  }, [featureAreas, selectedAreaId]);

  useEffect(() => {
    if (testFiles.length && (!selectedTestFilePath || !testFiles.includes(selectedTestFilePath))) {
      setSelectedTestFilePath(testFiles[0]);
    } else if (!testFiles.length && selectedTestFilePath) {
      setSelectedTestFilePath('');
    }
  }, [testFiles, selectedTestFilePath]);

  useEffect(() => {
    if (!analysis?.id || !activePreviewPath) {
      setFileContentState(null);
      return;
    }
    let active = true;
    setFileContentState({
      path: activePreviewPath,
      loading: true,
      error: '',
      content: null,
      binary: false,
      truncated: false,
      size: 0,
    });
    request<{
      path: string;
      size: number;
      truncated: boolean;
      binary: boolean;
      content: string | null;
    }>(`${apiUrl}/analyses/${analysis.id}/file?path=${encodeURIComponent(activePreviewPath)}`)
      .then(result => {
        if (!active) return;
        setFileContentState({
          path: result.path,
          loading: false,
          error: '',
          content: result.content,
          binary: result.binary,
          truncated: result.truncated,
          size: result.size,
        });
      })
      .catch(reason => {
        if (!active) return;
        setFileContentState({
          path: activePreviewPath,
          loading: false,
          error: reason instanceof Error ? reason.message : 'Could not load file contents.',
          content: null,
          binary: false,
          truncated: false,
          size: 0,
        });
      });
    return () => { active = false; };
  }, [analysis?.id, activePreviewPath]);

  const toggleDirectory = (path: string) => {
    setExpandedPaths(current => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };
  const extractAiFeatures = async () => {
    if (!analysis) return;
    setExtractingFeatures(true);
    setError('');
    try {
      const llmId = selectedFeatureLlmId || activeLlm?.id;
      const updated = await request<AnalysisRecord>(`${apiUrl}/analyses/${analysis.id}/features`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(llmId ? { llmConfigId: llmId } : {}),
      });
      setAnalysis(updated);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not extract AI feature descriptions.');
    } finally {
      setExtractingFeatures(false);
    }
  };

  const repoFullName = analysis?.repository?.fullName ?? selectedAssociation?.repository.fullName ?? 'Repository analysis';
  const rawCloneUrl = analysis?.repository?.cloneUrl;
  const githubRepoUrl = rawCloneUrl && /^https?:\/\//i.test(rawCloneUrl)
    ? rawCloneUrl.replace(/\.git$/i, '')
    : repoFullName.includes('/')
      ? `https://github.com/${repoFullName}`
      : '';

  const renderFileContentsPreview = (targetPath: string) => {
    const previewKind = getFilePreviewKind(targetPath);
    const rawFileUrl = analysis?.id
      ? `${apiUrl}/analyses/${analysis.id}/file/raw?path=${encodeURIComponent(targetPath)}`
      : '';
    if (previewKind === 'image' && rawFileUrl) {
      return (
        <div className="file-preview-media">
          <img src={rawFileUrl} alt={targetPath} />
          {fileContentState?.size ? (
            <p className="analysis-hint">Image preview ({fileContentState.size.toLocaleString()} bytes)</p>
          ) : null}
        </div>
      );
    }
    if (previewKind === 'pdf' && rawFileUrl) {
      return (
        <div className="file-preview-pdf">
          <iframe src={rawFileUrl} title={targetPath} />
          <p className="analysis-hint">
            PDF preview{fileContentState?.size ? ` (${fileContentState.size.toLocaleString()} bytes)` : ''} ·{' '}
            <a href={rawFileUrl} target="_blank" rel="noopener noreferrer">Open PDF in new tab</a>
          </p>
        </div>
      );
    }
    if (fileContentState?.loading) {
      return <p className="analysis-hint">Loading file contents…</p>;
    }
    if (fileContentState?.error) {
      return <div className="inline-notice error">{fileContentState.error}</div>;
    }
    if (fileContentState?.binary) {
      return <p className="analysis-hint">Binary file ({fileContentState.size.toLocaleString()} bytes) — preview is not available.</p>;
    }
    if (fileContentState?.content !== null && fileContentState?.content !== undefined) {
      return (
        <>
          <pre className="file-content-code"><code>{fileContentState.content}</code></pre>
          {fileContentState.truncated && <p className="analysis-hint">Showing the first 512 KB of {fileContentState.size.toLocaleString()} bytes.</p>}
        </>
      );
    }
    return null;
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow="Repository intelligence"
        title="Repository Analysis"
        action={
          <div className="page-header-actions">
            <div className="history-menu-wrap" ref={historyMenuRef}>
              <button
                type="button"
                className={`icon-button history-trigger ${historyOpen ? 'active' : ''}`}
                onClick={() => setHistoryOpen(open => !open)}
                aria-label="Analysis history"
                aria-expanded={historyOpen}
                aria-haspopup="menu"
                title="Analysis history"
              >
                <History size={16} />
                {repositoryId && history.length > 0 && <span className="history-count-badge">{history.length}</span>}
              </button>
              {historyOpen && (
                <div className="history-menu" role="menu" aria-label="Analysis history">
                  <div className="history-menu-head">
                    <strong>Analysis history</strong>
                    <span>{repositoryId ? `${history.length} ${history.length === 1 ? 'run' : 'runs'}` : 'No repo selected'}</span>
                  </div>
                  {!repositoryId ? (
                    <div className="history-menu-empty">Select a repository first to view analysis history.</div>
                  ) : history.length ? (
                    <div className="history-menu-list">
                      {history.map(item => (
                        <button
                          key={item.id}
                          type="button"
                          role="menuitem"
                          className={`history-menu-item ${analysisId === item.id ? 'selected' : ''}`}
                          onClick={() => {
                            setHistoryOpen(false);
                            navigate(`/analysis/${item.id}`);
                          }}
                        >
                          <div className="history-menu-item-top">
                            <strong>{new Date(item.createdAt).toLocaleString()}</strong>
                            <span className={`status ${item.status === 'completed' ? 'green' : item.status === 'failed' ? 'red' : 'amber'}`}>
                              {item.status}
                            </span>
                          </div>
                          <small>{item.repository?.fullName ? `${item.repository.fullName} · ` : ''}Commit {item.commitSha.slice(0, 12)}</small>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="history-menu-empty">No analyses yet. Clone a repository snapshot, then start an analysis.</div>
                  )}
                </div>
              )}
            </div>
          </div>
        }
      />
      {error && <div className="inline-notice error" role="alert">{error}</div>}
      <section className="panel analysis-controls">
        <div className="panel-head"><div><span className="eyebrow">Analyze a pinned baseline</span><h2>Select a project repository</h2></div></div>
        <div className="analysis-selectors">
          <label>Repository<select value={repositoryId} onChange={event => setRepositoryId(event.target.value)} disabled={!projectId}><option value="">{projectId ? 'Select a repository' : 'Select a project in the top bar first'}</option>{associations.map(item => <option key={item.repositoryId} value={item.repositoryId}>{item.repository.fullName} · {item.selectedCommitSha?.slice(0, 12) ?? 'no commit'}</option>)}</select></label>
          <button className="primary-button" onClick={openAnalyzeModal} disabled={starting || !selectedAssociation?.selectedCommitSha}>{starting ? 'Starting…' : 'Analyze snapshot'}</button>
        </div>
        {selectedAssociation && <p className="analysis-hint">Analysis runs against {selectedAssociation.repository.fullName} at commit <code>{selectedAssociation.selectedCommitSha}</code>. Clone that snapshot from Projects first if it has not been cloned yet.</p>}
      </section>

      {analysis && <section className="analysis-report">
        <div className="analysis-repository-banner">
          <div className="analysis-banner-copy">
            <span className={`status ${analysis.status === 'completed' ? 'green' : analysis.status === 'failed' ? 'red' : 'amber'}`}>{analysis.status}</span>
            <h2>{repoFullName}</h2>
            <p>Commit-pinned repository analysis · Analyzer {analysis.analyzerVersion}</p>
            <div className="analysis-banner-actions">
              {githubRepoUrl && (
                <a
                  href={githubRepoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="analysis-banner-action"
                >
                  <ExternalLink size={13} /> View on GitHub
                </a>
              )}
              {analysis.status === 'completed' && directoryTree.length > 0 ? (
                <a
                  href={`/ide/analysis/${analysis.id}${selectedTreeNode?.type === 'file' && selectedFilePath ? `?file=${encodeURIComponent(selectedFilePath)}` : ''}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="analysis-banner-action primary"
                >
                  <Code2 size={13} /> Open in-browser IDE
                </a>
              ) : (
                <button
                  type="button"
                  className="analysis-banner-action primary"
                  disabled
                >
                  <Code2 size={13} /> Open in-browser IDE
                </button>
              )}
            </div>
          </div>
          <div className="analysis-repo-facts">
            <span><b>Commit</b>{analysis.commitSha.slice(0, 12)}</span>
            <span><b>Snapshot</b>{analysis.snapshotId.slice(0, 8)}</span>
            <span><b>Files</b>{summary?.file_count?.toLocaleString() ?? '—'}</span>
            <span><b>Analyzed</b>{new Date(analysis.updatedAt ?? analysis.createdAt).toLocaleDateString()}</span>
          </div>
        </div>
        {analysis.status === 'queued' || analysis.status === 'running'
          ? <>
            <div className="panel analysis-progress" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px' }}>
              <div><strong>{analysis.status === 'queued' ? 'Analysis queued' : 'Analyzing repository…'}</strong><p>The scanner is extracting repository structure, running the headless Chromium DOM crawler, and generating Playwright tests.</p></div>
              <a
                href={`/analysis/${analysis.id}/live`}
                target="_blank"
                rel="noopener noreferrer"
                className="btn secondary"
                style={{ whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <ExternalLink size={15} /> Open in New Tab
              </a>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '16px', marginTop: '16px', alignItems: 'stretch' }}>
              <section className="panel" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}>
                <div className="panel-head" style={{ padding: '12px 16px', borderBottom: '1px solid #e2e8f0' }}>
                  <div><span className="eyebrow">Headless Chromium</span><h3 style={{ margin: 0 }}>Live Browser & Moving Cursor</h3></div>
                  <span className="status gray">{liveBrowser?.status ?? analysis.status} · {liveBrowser?.current_path ?? '/'}</span>
                </div>
                <div style={{ position: 'relative', aspectRatio: '16 / 10', background: '#0f172a', overflow: 'hidden' }}>
                  {liveBrowser?.screenshot_b64 ? (
                    <img
                      src={`data:image/jpeg;base64,${liveBrowser.screenshot_b64}`}
                      alt="Live headless Chromium viewport"
                      style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
                    />
                  ) : (
                    <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#94a3b8', fontSize: '13px', padding: '24px', textAlign: 'center' }}>
                      {liveBrowser?.status === 'building'
                        ? 'Building FE bundle in isolated workspace before launching Chromium…'
                        : 'Waiting for headless Chromium FE inspection to start…'}
                    </div>
                  )}
                </div>
              </section>

              <section className="panel" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}>
                <div className="panel-head" style={{ padding: '12px 16px', borderBottom: '1px solid #e2e8f0' }}>
                  <div><span className="eyebrow">Playwright Generator</span><h3 style={{ margin: 0 }}>Live .spec.ts Generation</h3></div>
                  <span className="status gray">{(liveBrowser?.cursor_trace ?? []).length} steps</span>
                </div>
                <pre style={{ margin: 0, padding: '14px', background: '#0b1120', color: '#e2e8f0', fontSize: '12px', lineHeight: 1.5, overflow: 'auto', flex: 1, minHeight: '260px', maxHeight: '360px' }}>
                  <code>{liveBrowser?.generated_test_preview || '// Waiting for DOM crawler to discover routes and interactive elements…'}</code>
                </pre>
              </section>
            </div>
          </>
          : analysis.status === 'failed'
            ? <div className="inline-notice error">{analysis.errorMessage ?? 'Repository analysis failed.'}</div>
            : summary && report && <>
              {(analysis.warnings ?? []).length > 0 && <div className="inline-notice warning analysis-warnings"><strong>Analyzer notes</strong><ul>{analysis.warnings?.map((warning, index) => <li key={`${warning}-${index}`}>{warning}</li>)}</ul></div>}
              {/* <div className="analysis-metrics">
                <div className="metric-card"><span>Files discovered</span><strong>{summary.file_count ?? '—'}</strong></div>
                <div className="metric-card"><span>Source files parsed</span><strong>{summary.analyzed_source_file_count ?? '—'}</strong></div>
                <div className="metric-card"><span>Symbols</span><strong>{Array.isArray(report.symbols) ? report.symbols.length : '—'}</strong></div>
                <div className="metric-card"><span>API routes</span><strong>{summary.api_route_count ?? (Array.isArray(summary.api_routes) ? summary.api_routes.length : 0)}</strong></div>
              </div> */}
              <div className="analysis-tabs" role="tablist" aria-label="Repository analysis views">
                {([
                  ['overview', 'Overview'],
                  ['existing_features', 'Existing features', activeExistingFeatures.length],
                  ['structure', 'File structure'],
                  ['tests', 'Tests', testFiles.length],
                  ['modules', 'Module map', featureAreas.length],
                  ...(report?.frontend_analysis?.has_frontend || summary?.frontend_analysis?.has_frontend
                    ? [['frontend', 'Frontend & Playwright', (report?.frontend_analysis?.crawled_pages ?? summary?.frontend_analysis?.crawled_pages ?? []).length]] as const
                    : []),
                ] as const).map(([id, label, count]) => <button
                  type="button"
                  key={id}
                  id={`analysis-tab-${id}`}
                  role="tab"
                  aria-controls={`analysis-panel-${id}`}
                  aria-selected={analysisView === id}
                  className={`analysis-tab ${analysisView === id ? 'active' : ''}`}
                  onClick={() => setAnalysisView(id as any)}
                >{label}{typeof count === 'number' && <span>{count}</span>}</button>)}
              </div>

              {analysisView === 'overview' && <div id="analysis-panel-overview" role="tabpanel" aria-labelledby="analysis-tab-overview" className="analysis-view-grid">
                <section className="panel analysis-card analysis-card-wide">
                  <div className="panel-head"><div><span className="eyebrow">Repository purpose</span><h2>What this repository is about</h2></div><span className="status gray">{repositoryProfile?.repository_kind ?? 'Commit pinned'}</span></div>
                  <div className="analysis-card-body">
                    <p className="analysis-summary-copy analysis-summary-markdown">{renderInlineMarkdown(aiRepositoryOverview || repositoryProfile?.about || 'This report is grounded in the selected snapshot. Browse existing features, detected source areas, repository files, and statically resolved module calls in the tabs above.')}</p>
                    <div className="tag-list">
                      {repositoryProfile?.primary_language && <span className="analysis-tag">Primary: {repositoryProfile.primary_language}</span>}
                      {repositoryProfile?.license && <span className="analysis-tag">License: {repositoryProfile.license}</span>}
                      {(nicheDetails?.architecture_patterns ?? []).map((pattern: string) => <span className="analysis-tag" key={pattern}>{pattern}</span>)}
                      {(repositoryProfile?.keywords ?? []).map((kw: string) => <span className="analysis-tag" key={kw}>{kw}</span>)}
                    </div>
                  </div>
                </section>
                <section className="panel analysis-card">
                  <div className="panel-head"><div><span className="eyebrow">Repository overview</span><h2>Architecture at a glance</h2></div><span className="status gray">Commit pinned</span></div>
                  <div className="analysis-card-body">
                    <p className="analysis-summary-copy">This report is grounded in the selected snapshot. Browse detected source areas, repository files, and statically resolved module calls in the tabs above.</p>
                    <div className="analysis-overview-metrics">
                      <div><b>{featureAreas.length}</b><span>source areas</span></div>
                      <div><b>{testFiles.length}</b><span>test files</span></div>
                      <div><b>{summary.database_entity_count ?? databaseEntities.length}</b><span>database entities</span></div>
                      <div><b>{summary.api_route_count ?? apiRoutes.length}</b><span>API routes</span></div>
                    </div>
                    <h3>Entry points</h3>
                    <div className="tag-list">{(summary.entry_points ?? []).map((item: string) => <code className="analysis-tag" key={item}>{item}</code>)}</div>
                    <h3>README sections</h3>
                    {features.length ? <div className="tag-list">{features.slice(0, 18).map((item: any, index: number) => <span className="analysis-tag" key={`${item.name ?? item}-${index}`}>{item.name ?? item}</span>)}</div> : <p>No README headings were detected.</p>}
                  </div>
                </section>
                <section className="panel analysis-card">
                  <div className="panel-head"><div><span className="eyebrow">Technology</span><h2>Detected stack</h2></div></div>
                  <div className="analysis-card-body">
                    <h3>Languages</h3><div className="tag-list">{(summary.language ?? []).map((language: string) => {
                      const count = summary.language_file_counts?.[language];
                      return <span className="analysis-tag" key={language}>{language}{count ? ` · ${count} ${count === 1 ? 'file' : 'files'}` : ''}</span>;
                    })}</div>
                    <h3>Frameworks and data</h3><div className="tag-list">{[...(summary.frameworks ?? []), ...(summary.database ?? []), ...(summary.orm ?? [])].map((item: string) => <span className="analysis-tag" key={item}>{item}</span>)}</div>
                    <h3>Package managers</h3><p>{(summary.package_managers ?? []).join(', ') || 'Not detected'}</p>
                    <h3>Build and test commands</h3><p><strong>Build:</strong> {(summary.build_commands ?? []).join(', ') || 'Not detected'}</p><p><strong>Test:</strong> {(summary.test_commands ?? []).join(', ') || 'Not detected'}</p>
                  </div>
                </section>
                <section className="panel analysis-card">
                  <div className="panel-head"><div><span className="eyebrow">Manifest scan</span><h2>Dependencies</h2></div><span>{dependencies.length} shown</span></div>
                  <div className="analysis-table">
                    {dependencies.length ? dependencies.map((item: any) => <div className="analysis-table-row" key={`${item.ecosystem}-${item.name}`}><strong>{item.name}</strong><code>{item.version}</code><span>{item.ecosystem}</span></div>) : <div className="empty-state compact">No supported dependency manifests found.</div>}
                  </div>
                </section>
                <section className="panel analysis-card">
                  <div className="panel-head"><div><span className="eyebrow">API and persistence</span><h2>Detected interfaces</h2></div><span>{apiRoutes.length + databaseEntities.length} details shown</span></div>
                  <div className="analysis-card-body">
                    <h3>API routes ({summary.api_route_count ?? apiRoutes.length})</h3>
                    {apiRoutes.slice(0, 12).map((route: any, index: number) => <div className="analysis-reference" key={`${route.file_path}-${route.line}-${index}`}><strong>{route.method} {route.path}</strong><code>{route.file_path}:{route.line}</code></div>)}
                    {!apiRoutes.length && <p>No route declarations were detected.</p>}
                    <h3>Database entities ({summary.database_entity_count ?? databaseEntities.length})</h3>
                    {databaseEntities.slice(0, 12).map((entity: any, index: number) => <div className="analysis-reference" key={`${entity.file_path}-${entity.line}-${index}`}><strong>{entity.name}</strong><code>{entity.file_path}:{entity.line}</code></div>)}
                    {!databaseEntities.length && <p>No entity declarations were detected.</p>}
                    <p className="analysis-hint">Route and entity lists are bounded; see analyzer notes for truncation details.</p>
                  </div>
                </section>
                <section className="panel analysis-card analysis-card-wide">
                  <div className="panel-head">
                    <div><span className="eyebrow">Verification signals</span><h2>Test files and baseline regression</h2></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span className={`status ${analysis.regressionStatus === 'passed' ? 'green' : analysis.regressionStatus === 'failed' || analysis.regressionStatus === 'not_configured' ? 'amber' : 'gray'}`}>
                        Regression: {analysis.regressionStatus ?? 'pending'}
                      </span>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={runningRegression || analysis.status !== 'completed' || analysis.regressionStatus === 'queued' || analysis.regressionStatus === 'running'}
                        onClick={async () => {
                          setRunningRegression(true);
                          setError('');
                          try {
                            await request(`${apiUrl}/analyses/${analysis.id}/regression`, { method: 'POST' });
                            const poll = async () => {
                              const refreshed = await request<AnalysisRecord>(`${apiUrl}/analyses/${analysis.id}`);
                              setAnalysis(refreshed);
                              if (refreshed.regressionStatus === 'queued' || refreshed.regressionStatus === 'running') {
                                window.setTimeout(() => { void poll(); }, 1500);
                              }
                            };
                            void poll();
                          } catch (reason) {
                            setError(reason instanceof Error ? reason.message : 'Could not start regression tests.');
                          } finally {
                            setRunningRegression(false);
                          }
                        }}
                      >
                        {analysis.regressionStatus === 'queued' || analysis.regressionStatus === 'running'
                          ? 'Running tests…'
                          : analysis.regressionResults ? 'Re-run regression tests' : 'Run regression tests'}
                      </button>
                    </div>
                  </div>
                  <div className="analysis-card-body">
                    <div className="analysis-test-files">{testFiles.slice(0, 24).map((file: string) => <span className="analysis-tag" key={file}>{file}</span>)}</div>
                    {(report.potential_development_areas ?? []).map((item: string) => <p className="analysis-opportunity" key={item}>{item}</p>)}
                    {analysis.regressionError && <div className="inline-notice error" role="alert" style={{ marginTop: '8px' }}>{analysis.regressionError}</div>}
                    {analysis.regressionResults?.repositories?.length > 0 && <details className="benchmark-evidence" style={{ margin: '10px 0 0' }}>
                      <summary>Regression test results · {analysis.regressionStatus}</summary>
                      <div className="reference-execution-evidence" style={{ padding: '10px' }}>
                        {analysis.regressionResults?.repositories?.map((repoResult: Record<string, any>) => (
                          <details className="reference-repository-evidence" key={repoResult.repository_id} open>
                            <summary>{repoResult.repository_id} · {repoResult.status} · {repoResult.environment?.node_version ?? ''} {repoResult.environment?.python_version ?? ''}</summary>
                            {(['setup', 'build', 'tests'] as const).map(phase => {
                              const commands = (repoResult[phase] ?? []) as Array<Record<string, any>>;
                              const phaseStatus = phase === 'setup'
                                ? repoResult.setup_status
                                : phase === 'build'
                                  ? repoResult.build_status
                                  : repoResult.test_status;
                              return <section className="reference-command-evidence" key={phase}>
                                <h4>{phase} · {phaseStatus}</h4>
                                {commands.length === 0 && <p style={{ color: '#667085' }}>No {phase === 'setup' ? 'environment setup' : `${phase} command`} detected.</p>}
                                {commands.map((command, index) => <details key={`${phase}-${index}`}>
                                  <summary>
                                    <span className={`status ${command.status === 'passed' ? 'green' : command.status === 'failed' ? 'amber' : 'gray'}`}>{command.status}</span>
                                    <code>{(command.command ?? []).join(' ')}</code>
                                    <span>exit {command.exit_code ?? '—'} · {command.duration_ms ?? 0} ms{command.timed_out ? ' · timed out' : ''}</span>
                                  </summary>
                                  {command.error && <p>{command.error}</p>}
                                  {command.stdout && <pre>{command.stdout}{command.stdout_truncated ? '\n… earlier output omitted' : ''}</pre>}
                                  {command.stderr && <pre>{command.stderr}{command.stderr_truncated ? '\n… earlier output omitted' : ''}</pre>}
                                </details>)}
                              </section>;
                            })}
                          </details>
                        ))}
                      </div>
                    </details>}
                  </div>
                </section>
              </div>}

              {analysisView === 'existing_features' && <section id="analysis-panel-existing_features" role="tabpanel" aria-labelledby="analysis-tab-existing_features" className="analysis-feature-view">
                <div className="analysis-view-intro">
                  <div>
                    <span className="eyebrow">Code & documentation intelligence</span>
                    <h2>Existing features & niche details</h2>
                    <p>Capabilities, public API symbols, and architectural details extracted directly from source modules, manifests, and README sections.</p>
                  </div>
                  <div className="analysis-feature-filters">
                    <input type="search" aria-label="Filter existing features" placeholder="Filter features or symbols" value={existingFeatureQuery} onChange={event => setExistingFeatureQuery(event.target.value)} />
                    <select aria-label="Filter existing features by category" value={existingFeatureCategory} onChange={event => setExistingFeatureCategory(event.target.value)}>
                      <option value="all">All categories</option>
                      {existingFeatureCategories.map(cat => <option key={cat} value={cat}>{cat}</option>)}
                    </select>
                    <select
                      aria-label="Select LLM model for AI descriptions"
                      value={selectedFeatureLlmId}
                      onChange={event => setSelectedFeatureLlmId(event.target.value)}
                      disabled={extractingFeatures || llmConfigs.length === 0}
                    >
                      {llmConfigs.length === 0 ? (
                        <option value="">No LLM configured</option>
                      ) : (
                        llmConfigs.map(cfg => (
                          <option key={cfg.id} value={cfg.id}>
                            LLM: {cfg.name} ({cfg.model})
                          </option>
                        ))
                      )}
                    </select>
                    <button type="button" className="secondary-button" onClick={extractAiFeatures} disabled={extractingFeatures}>
                      {extractingFeatures ? 'Extracting…' : aiExistingFeatures.length > 0 ? 'Refresh AI descriptions' : 'Generate AI descriptions'}
                    </button>
                  </div>
                </div>
                {aiRepositoryOverview && <div className="panel analysis-card" style={{ marginBottom: 14 }}>
                  <div className="panel-head">
                    <div><span className="eyebrow">Vector-grounded AI summary</span><h3>Repository overview</h3></div>
                    {summary?.ai_features_model && <span className="status gray">{summary.ai_features_provider} · {summary.ai_features_model}</span>}
                  </div>
                  <div className="analysis-card-body"><p className="analysis-summary-copy">{aiRepositoryOverview}</p></div>
                </div>}
                {aiFeatureInventory.length > 0 && <div className="panel analysis-card" style={{ marginBottom: 14 }}>
                  <div className="panel-head">
                    <div><span className="eyebrow">Capability & gap matrix</span><h3>Feature inventory ({aiFeatureInventory.length})</h3></div>
                    <span className="status gray">IMPLEMENTED / PARTIAL / MISSING</span>
                  </div>
                  <div className="analysis-card-body">
                    {Object.entries(aiFeatureInventory.reduce<Record<string, Array<Record<string, any>>>>((acc, item) => {
                      const cat = String(item.category ?? 'General');
                      (acc[cat] ??= []).push(item);
                      return acc;
                    }, {})).map(([domain, items]) => <div key={domain} style={{ marginBottom: 14 }}>
                      <h4>{domain}</h4>
                      <div className="analysis-existing-grid">
                        {items.map((item, idx) => <article className="panel analysis-card analysis-existing-card" key={`${item.feature}-${idx}`}>
                          <div className="panel-head">
                            <div><h3>{item.feature}</h3></div>
                            <span className={`status ${item.status === 'IMPLEMENTED' ? 'green' : item.status === 'PARTIAL' ? 'amber' : 'red'}`}>{item.status}</span>
                          </div>
                          <div className="analysis-card-body">
                            {Array.isArray(item.public_apis) && item.public_apis.length > 0 && <div className="tag-list" style={{ marginBottom: 6 }}>
                              {item.public_apis.map((api: string) => <code className="analysis-tag" key={api}>{api}</code>)}
                            </div>}
                            {Array.isArray(item.capabilities) && item.capabilities.length > 0 && <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
                              {item.capabilities.slice(0, 4).map((cap: string) => <li key={cap}>{cap}</li>)}
                            </ul>}
                            {Array.isArray(item.limitations) && item.limitations.length > 0 && <p className="analysis-hint" style={{ marginTop: 6 }}>
                              <b>Limitations:</b> {item.limitations.join('; ')}
                            </p>}
                          </div>
                        </article>)}
                      </div>
                    </div>)}
                  </div>
                </div>}
                {visibleExistingFeatures.length === 0
                  ? <div className="empty-state compact">No existing features match the current filter. Click "Generate AI descriptions" or re-run analysis on the snapshot.</div>
                  : <div className="analysis-existing-grid">
                    {visibleExistingFeatures.map((item, idx) => <article className="panel analysis-card analysis-existing-card" key={`${item.name}-${idx}`}>
                      <div className="panel-head">
                        <div>
                          <span className="eyebrow">{item.category ?? 'Feature'}</span>
                          <h3>{item.name}</h3>
                        </div>
                        <span className="status gray">{item.description ? 'AI + Vector' : item.source === 'code' ? 'Source' : item.source}</span>
                      </div>
                      <div className="analysis-card-body">
                        {item.module_path && <p><code>{item.module_path}</code></p>}
                        <p className="analysis-summary-copy">{item.description ?? item.summary}</p>
                        {(item.file_count > 0 || item.test_file_count > 0) && <div className="analysis-feature-stats">
                          <span><b>{item.file_count ?? 0}</b> files</span>
                          <span><b>{item.test_file_count ?? 0}</b> test files</span>
                          <span><b>{(item.api_routes ?? []).length}</b> routes</span>
                          <span><b>{(item.database_entities ?? []).length}</b> entities</span>
                        </div>}
                        {Array.isArray(item.evidence_files) && item.evidence_files.length > 0 && <>
                          <h4>Evidence files</h4>
                          <div className="tag-list">
                            {item.evidence_files.map((fp: string) => <code className="analysis-tag" key={fp}>{fp}</code>)}
                          </div>
                        </>}
                        {Array.isArray(item.key_symbols) && item.key_symbols.length > 0 && <>
                          <h4>Key symbols</h4>
                          <div className="tag-list">
                            {item.key_symbols.map((sym: any, symIdx: number) => typeof sym === 'string'
                              ? <code className="analysis-tag" key={`${sym}-${symIdx}`}>{sym}</code>
                              : <code className="analysis-tag" key={`${sym.name}-${symIdx}`} title={`${sym.file_path}:${sym.start_line}`}>{sym.kind}: {sym.name}</code>)}
                          </div>
                        </>}
                      </div>
                    </article>)}
                  </div>}
                {nicheDetails && <div className="analysis-view-grid" style={{ marginTop: 14 }}>
                  <section className="panel analysis-card">
                    <div className="panel-head"><div><span className="eyebrow">Public API surface</span><h2>Exported & primary symbols</h2></div><span>{(nicheDetails.public_api_surface ?? []).length} shown</span></div>
                    <div className="analysis-card-body">
                      {(nicheDetails.public_api_surface ?? []).slice(0, 16).map((sym: any, idx: number) => <div className="analysis-reference" key={`${sym.file_path}-${sym.name}-${idx}`}>
                        <strong>{sym.name} <small>({sym.kind})</small></strong>
                        <code>{sym.file_path}:{sym.start_line}</code>
                      </div>)}
                      {!(nicheDetails.public_api_surface ?? []).length && <p>No public symbols extracted.</p>}
                    </div>
                  </section>
                  <section className="panel analysis-card">
                    <div className="panel-head"><div><span className="eyebrow">Niche internals</span><h2>Imports, tooling & patterns</h2></div></div>
                    <div className="analysis-card-body">
                      <h3>Architecture patterns</h3>
                      <div className="tag-list">{(nicheDetails.architecture_patterns ?? []).map((p: string) => <span className="analysis-tag" key={p}>{p}</span>)}</div>
                      <h3>Top imported modules</h3>
                      <div className="tag-list">{(nicheDetails.top_imported_modules ?? []).slice(0, 14).map((imp: any) => <code className="analysis-tag" key={imp.module}>{imp.module} ({imp.count})</code>)}</div>
                      <h3>Config & tooling files</h3>
                      <div className="tag-list">{(nicheDetails.config_and_tooling ?? []).slice(0, 14).map((cfg: string) => <code className="analysis-tag" key={cfg}>{cfg}</code>)}</div>
                    </div>
                  </section>
                </div>}
              </section>}

              {analysisView === 'structure' && <div id="analysis-panel-structure" role="tabpanel" aria-labelledby="analysis-tab-structure" className="file-explorer-layout">
                <section className="panel file-tree-panel">
                  <div className="panel-head"><div><span className="eyebrow">Pinned snapshot</span><h2>Project files</h2></div><span>{directoryTree.length.toLocaleString()} entries</span></div>
                  <div className="file-tree-search"><input type="search" aria-label="Search snapshot files" placeholder="Filter files and folders" value={fileQuery} onChange={event => setFileQuery(event.target.value)} /></div>
                  <div className="file-tree-list" role="tree" aria-label="Snapshot file structure">
                    {filteredFileTree.length
                      ? <FileTreeRows nodes={filteredFileTree} depth={0} query={fileQuery.trim()} expandedPaths={expandedPaths} selectedPath={selectedFilePath} onToggle={toggleDirectory} onSelect={node => setSelectedFilePath(node.path)} />
                      : <div className="empty-state compact">No files match this search.</div>}
                  </div>
                </section>
                <section className="panel file-detail-panel">
                  <div className="panel-head"><div><span className="eyebrow">Snapshot item</span><h2>{selectedTreeNode?.name ?? 'Select a file or folder'}</h2></div><span className="status gray">{selectedTreeNode?.type === 'directory' ? 'Directory' : selectedTreeNode ? 'File' : 'Overview'}</span></div>
                  <div className="analysis-card-body">
                    {selectedTreeNode ? <>
                      <FileDetailPath path={selectedTreeNode.path} />
                      {selectedTreeNode.type === 'directory'
                        ? <p>{countTreeFiles(selectedTreeNode)} files are listed under this folder in the bounded snapshot tree.</p>
                        : <>
                          <p>{selectedModule ? `Source area: ${selectedModule.name} (${selectedModule.path}).` : 'This path is present in the selected pinned snapshot.'} {testFiles.includes(selectedFilePath) ? 'Detected as a test file.' : ''}</p>
                          <h3>File contents</h3>
                          {renderFileContentsPreview(selectedFilePath)}
                          <h3>Detected symbols ({selectedSymbols.length})</h3>
                          {selectedSymbols.length ? <div className="tag-list">{selectedSymbols.slice(0, 24).map((symbol: any, index: number) => <span className="analysis-tag" key={`${symbol.name}-${symbol.start_line}-${index}`}>{symbol.kind} · {symbol.name}</span>)}</div> : <p>No symbols were parsed from this file.</p>}
                          <h3>API routes</h3>{selectedRoutes.length ? selectedRoutes.map((route: any, index: number) => <div className="analysis-reference" key={`${route.method}-${route.line}-${index}`}><strong>{route.method} {route.path || '(path not resolved)'}</strong><code>line {route.line}</code></div>) : <p>No route declarations detected in this file.</p>}
                          <h3>Database entities</h3>{selectedEntities.length ? selectedEntities.map((entity: any, index: number) => <div className="analysis-reference" key={`${entity.name}-${entity.line}-${index}`}><strong>{entity.name}</strong><code>line {entity.line}</code></div>) : <p>No entity declarations detected in this file.</p>}
                        </>}
                    </> : <p>Select a folder or file to inspect its contents and analysis evidence.</p>}
                  </div>
                </section>
              </div>}

              {analysisView === 'tests' && <section id="analysis-panel-tests" role="tabpanel" aria-labelledby="analysis-tab-tests" className="analysis-tests-view">
                <div className="analysis-view-intro">
                  <div>
                    <span className="eyebrow">Test suite inventory</span>
                    <h2>Tests</h2>
                    <p>Detected test files, declared test symbols, and test runner commands from the pinned snapshot.</p>
                  </div>
                  <div className="tag-list">
                    <span className="analysis-tag">{testFiles.length} test files</span>
                    <span className="analysis-tag">{declaredTestSymbols.length} test symbols</span>
                    <span className="analysis-tag">Coverage: {report?.tests?.coverage_available ? 'Available' : 'Not collected'}</span>
                  </div>
                </div>
                {(summary.test_commands ?? []).length > 0 && <section className="panel analysis-card" style={{ marginBottom: '13px' }}>
                  <div className="panel-head">
                    <div><span className="eyebrow">Detected runners</span><h2>Test commands & regression run</h2></div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span className={`status ${analysis.regressionStatus === 'passed' ? 'green' : analysis.regressionStatus === 'failed' || analysis.regressionStatus === 'not_configured' ? 'amber' : 'gray'}`}>
                        {analysis.regressionStatus ?? 'pending'}
                      </span>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={runningRegression || analysis.status !== 'completed' || analysis.regressionStatus === 'queued' || analysis.regressionStatus === 'running'}
                        onClick={async () => {
                          setRunningRegression(true);
                          setError('');
                          try {
                            await request(`${apiUrl}/analyses/${analysis.id}/regression`, { method: 'POST' });
                            const poll = async () => {
                              const refreshed = await request<AnalysisRecord>(`${apiUrl}/analyses/${analysis.id}`);
                              setAnalysis(refreshed);
                              if (refreshed.regressionStatus === 'queued' || refreshed.regressionStatus === 'running') {
                                window.setTimeout(() => { void poll(); }, 1500);
                              }
                            };
                            void poll();
                          } catch (reason) {
                            setError(reason instanceof Error ? reason.message : 'Could not start regression tests.');
                          } finally {
                            setRunningRegression(false);
                          }
                        }}
                      >
                        {analysis.regressionStatus === 'queued' || analysis.regressionStatus === 'running'
                          ? 'Running tests…'
                          : analysis.regressionResults ? 'Re-run regression tests' : 'Run regression tests'}
                      </button>
                    </div>
                  </div>
                  <div className="analysis-card-body">
                    <div className="tag-list">{(summary.test_commands ?? []).map((cmd: string) => <code className="analysis-tag" key={cmd}>{cmd}</code>)}</div>
                    {analysis.regressionError && <div className="inline-notice error" role="alert" style={{ marginTop: '8px' }}>{analysis.regressionError}</div>}
                    {(analysis.regressionStatus === 'queued' || analysis.regressionStatus === 'running') && (
                      <section className="reference-command-evidence" style={{ marginTop: '10px', padding: '10px', border: '1px solid #e5e9f0', borderRadius: '7px' }}>
                        <h4>Live execution logs · {analysis.regressionStatus}</h4>
                        <pre>{regressionLogs || 'Waiting for container output…'}</pre>
                      </section>
                    )}
                    <TestCasesByFeatureAccordion testCases={extractedTestCases} existingFeatures={activeExistingFeatures} />
                    {analysis.regressionResults?.repositories?.length > 0 && <details className="benchmark-evidence" style={{ margin: '10px 0 0' }} open>
                      <summary>Regression test results · {analysis.regressionStatus}</summary>
                      <div className="reference-execution-evidence" style={{ padding: '10px' }}>
                        {analysis.regressionResults?.repositories?.map((repoResult: Record<string, any>) => (
                          <details className="reference-repository-evidence" key={repoResult.repository_id} open>
                            <summary>{repoResult.repository_id} · {repoResult.status} · {repoResult.environment?.node_version ?? ''} {repoResult.environment?.python_version ?? ''}</summary>
                            {(['setup', 'build', 'tests'] as const).map(phase => {
                              const commands = (repoResult[phase] ?? []) as Array<Record<string, any>>;
                              const phaseStatus = phase === 'setup'
                                ? repoResult.setup_status
                                : phase === 'build'
                                  ? repoResult.build_status
                                  : repoResult.test_status;
                              return <section className="reference-command-evidence" key={phase}>
                                <h4>{phase} · {phaseStatus}</h4>
                                {commands.length === 0 && <p style={{ color: '#667085' }}>No {phase === 'setup' ? 'environment setup' : `${phase} command`} detected.</p>}
                                {commands.map((command, index) => <details key={`${phase}-${index}`}>
                                  <summary>
                                    <span className={`status ${command.status === 'passed' ? 'green' : command.status === 'failed' ? 'amber' : 'gray'}`}>{command.status}</span>
                                    <code>{(command.command ?? []).join(' ')}</code>
                                    <span>exit {command.exit_code ?? '—'} · {command.duration_ms ?? 0} ms{command.timed_out ? ' · timed out' : ''}</span>
                                  </summary>
                                  {command.error && <p>{command.error}</p>}
                                  {command.stdout && <pre>{command.stdout}{command.stdout_truncated ? '\n… earlier output omitted' : ''}</pre>}
                                  {command.stderr && <pre>{command.stderr}{command.stderr_truncated ? '\n… earlier output omitted' : ''}</pre>}
                                </details>)}
                              </section>;
                            })}
                          </details>
                        ))}
                      </div>
                    </details>}
                  </div>
                </section>}
                {testFiles.length ? <div className="file-explorer-layout">
                  <section className="panel file-tree-panel">
                    <div className="panel-head"><div><span className="eyebrow">Detected test files</span><h2>Test files</h2></div><span>{visibleTestFiles.length} shown</span></div>
                    <div className="file-tree-search"><input type="search" aria-label="Filter test files" placeholder="Filter test files" value={testQuery} onChange={event => setTestQuery(event.target.value)} /></div>
                    <div className="file-tree-list" role="listbox" aria-label="Detected test files">
                      {visibleTestFiles.length
                        ? visibleTestFiles.map((file: string) => {
                          const symbolCount = declaredTestSymbols.filter((symbol: any) => symbol.file_path === file).length;
                          const fileName = file.split('/').pop() ?? file;
                          return <button
                            type="button"
                            key={file}
                            role="option"
                            aria-selected={selectedTestFilePath === file}
                            className={`tree-node ${selectedTestFilePath === file ? 'selected' : ''}`}
                            onClick={() => setSelectedTestFilePath(file)}
                            title={file}
                          >
                            <span className="tree-name">{fileName}</span>
                            <span className="tree-count">{symbolCount > 0 ? `${symbolCount} tests` : file}</span>
                          </button>;
                        })
                        : <div className="empty-state compact">No test files match this filter.</div>}
                    </div>
                  </section>
                  <section className="panel file-detail-panel">
                    <div className="panel-head"><div><span className="eyebrow">Test file</span><h2>{selectedTestFilePath ? selectedTestFilePath.split('/').pop() : 'Select a test file'}</h2></div><span className="status gray">Test file</span></div>
                    <div className="analysis-card-body">
                      {selectedTestFilePath ? <>
                        <FileDetailPath path={selectedTestFilePath} />
                        {(() => {
                          const fileTestSymbols = declaredTestSymbols.filter((symbol: any) => symbol.file_path === selectedTestFilePath);
                          return <>
                            <h3>Declared test symbols ({fileTestSymbols.length})</h3>
                            {fileTestSymbols.length
                              ? <div className="tag-list">{fileTestSymbols.slice(0, 40).map((symbol: any, index: number) => <span className="analysis-tag" key={`${symbol.name}-${symbol.start_line}-${index}`}>{symbol.kind} · {symbol.name}{symbol.start_line ? ` (L${symbol.start_line})` : ''}</span>)}</div>
                              : <p>No individual test symbols were parsed from this file.</p>}
                          </>;
                        })()}
                        <h3>File contents</h3>
                        {renderFileContentsPreview(selectedTestFilePath)}
                      </> : <p>Select a test file to inspect its symbols and contents.</p>}
                    </div>
                  </section>
                </div> : <div className="empty-state compact">No test files were detected in this repository snapshot.</div>}
              </section>}

              {analysisView === 'modules' && <section id="analysis-panel-modules" role="tabpanel" aria-labelledby="analysis-tab-modules" className="analysis-module-view">
                <div className="analysis-view-intro">
                  <div><span className="eyebrow">Static relationships</span><h2>Module map</h2><p>Directed edges show cross-module calls that the static parser could resolve. Missing edges do not imply that modules are unrelated.</p></div>
                  <span className="status gray">{featureAreas.length} areas · {moduleConnections.length} cross-module links</span>
                </div>
                <div className="module-map-layout">
                  <div className="panel module-map-canvas">
                    {featureAreas.length
                      ? <ModuleMapSvg areas={featureAreas} connections={moduleConnections} selectedAreaId={selectedArea?.id ?? ''} onSelect={setSelectedAreaId} />
                      : <div className="empty-state compact">No modules or README areas are available for this snapshot.</div>}
                    {featureAreas.length > 18 && <p className="analysis-hint">The map displays the first 18 areas. Use the file structure tab to browse all folders.</p>}
                    {!moduleConnections.length && <p className="analysis-hint">No cross-module calls were statically resolved for this snapshot.</p>}
                    <div className="module-map-legend">
                      <span><i style={{ borderColor: '#4f46e5' }} />Outgoing calls (from selected)</span>
                      <span><i style={{ borderColor: '#0d9488' }} />Incoming callers (to selected)</span>
                      <span><i />Other cross-module calls</span>
                    </div>
                  </div>
                  <aside className="panel module-map-details">
                    {selectedArea ? <>
                      <span className="status gray">{selectedArea.documented ? 'README heading' : 'Source module'}</span>
                      <h3>{selectedArea.name}</h3>
                      <code>{selectedArea.path}</code>
                      <div className="module-detail-metrics"><span><b>{selectedArea.fileCount}</b> files</span><span><b>{selectedArea.testFileCount}</b> tests</span><span><b>{selectedArea.routeCount}</b> routes</span></div>
                      <h4>Resolved relationships</h4>
                      {moduleConnections.filter(edge => edge.source === selectedArea.id || edge.target === selectedArea.id).map(edge => {
                        const peerId = edge.source === selectedArea.id ? edge.target : edge.source;
                        const isOut = edge.source === selectedArea.id;
                        return <button
                          type="button"
                          className="analysis-reference"
                          key={`${edge.source}-${edge.target}`}
                          onClick={() => setSelectedAreaId(peerId)}
                          style={{ width: '100%', textAlign: 'left', background: 'transparent', border: 'none', cursor: 'pointer', padding: '6px 0' }}
                        >
                          <strong style={{ color: isOut ? '#4f46e5' : '#0d9488' }}>{isOut ? 'Calls →' : '← Called by'}</strong>
                          <code>{peerId} · {edge.calls} calls</code>
                        </button>;
                      })}
                      {!moduleConnections.some(edge => edge.source === selectedArea.id || edge.target === selectedArea.id) && <p>No cross-module call edge was resolved for this area.</p>}
                    </> : <p>Select a module node to inspect its evidence.</p>}
                  </aside>
                </div>
              </section>}

              {analysisView === 'frontend' && (() => {
                const fe = report?.frontend_analysis ?? summary?.frontend_analysis ?? {};
                const targets = Array.isArray(fe.targets) ? fe.targets : [];
                const crawledPages = Array.isArray(fe.crawled_pages) ? fe.crawled_pages : [];
                const cursorTrace = Array.isArray(fe.cursor_trace) ? fe.cursor_trace : [];
                const elements = Array.isArray(fe.interactive_elements) ? fe.interactive_elements : [];
                const scenarios = Array.isArray(fe.recommended_playwright_scenarios) ? fe.recommended_playwright_scenarios : [];
                return (
                  <section id="analysis-panel-frontend" role="tabpanel" aria-labelledby="analysis-tab-frontend" className="analysis-view-grid">
                    <section className="panel analysis-card analysis-card-wide">
                      <div className="panel-head">
                        <div><span className="eyebrow">Playwright Headless Chromium</span><h2>Frontend Runtime & DOM Crawler</h2></div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <a
                            href={`/analysis/${analysis.id}/live`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn secondary"
                            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '6px 10px', fontSize: '12px' }}
                          >
                            <ExternalLink size={14} /> Open Live Split View
                          </a>
                          <span className={`status ${fe.runtime_status === 'completed' ? 'green' : 'gray'}`}>{fe.runtime_status ?? 'detected'}</span>
                        </div>
                      </div>
                      <div className="analysis-card-body">
                        <div className="tag-list">
                          <span className="analysis-tag">DOM Crawler: {fe.dom_crawler_enabled ? 'Enabled' : 'Disabled'}</span>
                          <span className="analysis-tag">Moving Cursor: {fe.cursor_enabled ? '#forgebench-ai-cursor' : 'Off'}</span>
                          {fe.page_title && <span className="analysis-tag">Title: {fe.page_title}</span>}
                          <span className="analysis-tag">Pages crawled: {crawledPages.length}</span>
                          <span className="analysis-tag">Cursor moves: {cursorTrace.length}</span>
                        </div>
                        {targets.map((target: any) => (
                          <div className="analysis-reference" key={target.relative_path}>
                            <strong>{target.name} (<code>{target.relative_path}</code>)</strong>
                            <div>{(target.frameworks ?? []).join(', ')} · {target.package_manager}</div>
                            {Array.isArray(target.routes) && target.routes.length > 0 && (
                              <div>Routes: {target.routes.join(', ')}</div>
                            )}
                          </div>
                        ))}
                      </div>
                    </section>

                    <section className="panel analysis-card">
                      <div className="panel-head"><div><span className="eyebrow">DOM Crawler</span><h2>Crawled Pages & Cursor Trace</h2></div></div>
                      <div className="analysis-card-body">
                        {crawledPages.length ? crawledPages.map((pg: any) => (
                          <div className="analysis-reference" key={pg.path}>
                            <strong><code>{pg.path}</code> · {pg.title || 'Untitled'}</strong>
                            <div>{pg.interactive_count ?? 0} interactive elements · {(pg.links_found ?? []).length} links</div>
                          </div>
                        )) : <p>No pages were crawled at runtime (build or serve the FE entry to inspect live DOM).</p>}
                        {cursorTrace.map((step: any, idx: number) => (
                          <div className="analysis-reference" key={`${step.selector}-${idx}`}>
                            <strong>Move cursor → {step.label || step.selector}</strong>
                            <code>{step.page_path ?? '/'} · {step.selector} ({step.x}, {step.y})</code>
                          </div>
                        ))}
                      </div>
                    </section>

                    <section className="panel analysis-card">
                      <div className="panel-head"><div><span className="eyebrow">Playwright Tests</span><h2>Recommended E2E Scenarios</h2></div></div>
                      <div className="analysis-card-body">
                        {scenarios.length ? scenarios.map((sc: any, idx: number) => (
                          <div className="analysis-reference" key={`${sc.name}-${idx}`}>
                            <strong>{sc.name}</strong>
                            <code>{sc.test_file_suggestion}</code>
                            <ul>{(sc.steps ?? []).map((st: string, sIdx: number) => <li key={sIdx}>{st}</li>)}</ul>
                          </div>
                        )) : <p>No Playwright scenarios generated.</p>}
                        {elements.length > 0 && <div className="analysis-hint">Discovered {elements.length} interactive DOM elements across crawled pages.</div>}
                      </div>
                    </section>
                  </section>
                );
              })()}
            </>}
      </section>}

      {analyzeModalOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={() => !starting && setAnalyzeModalOpen(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Select model for AI feature descriptions" onMouseDown={event => event.stopPropagation()}>
            <div className="modal-head">
              <div>
                <span className="eyebrow">Snapshot analysis</span>
                <h2>Choose AI model</h2>
              </div>
              <button className="icon-button" onClick={() => setAnalyzeModalOpen(false)} disabled={starting} aria-label="Close">
                <X size={18} />
              </button>
            </div>
            <p className="analysis-hint" style={{ marginTop: 0 }}>
              Select the LLM model to use for generating descriptions of existing AI features during repository analysis.
            </p>
            <label>
              Model
              <select
                value={analyzeModelId}
                onChange={event => setAnalyzeModelId(event.target.value)}
                disabled={starting || llmConfigs.length === 0}
              >
                {llmConfigs.length === 0 ? (
                  <option value="">No LLM configured (static analysis only)</option>
                ) : (
                  llmConfigs.map(cfg => (
                    <option key={cfg.id} value={cfg.id}>
                      {cfg.name} · {cfg.model}
                    </option>
                  ))
                )}
              </select>
            </label>
            <div className="modal-actions">
              <button type="button" className="secondary-button" onClick={() => setAnalyzeModalOpen(false)} disabled={starting}>
                Cancel
              </button>
              <button type="button" className="primary-button" onClick={() => void startAnalysis(analyzeModelId || undefined)} disabled={starting}>
                {starting ? 'Starting…' : 'Start analysis'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function AddRepositoryModal({ projectId, onClose, onAdded }: { projectId: string; onClose: () => void; onAdded: () => void }) {
  const [url, setUrl] = useState('');
  const [role, setRole] = useState('backend');
  const [branch, setBranch] = useState('');
  const [commitSha, setCommitSha] = useState('');
  const [search, setSearch] = useState('');
  const [matches, setMatches] = useState<any[]>([]);
  const [branches, setBranches] = useState<any[]>([]);
  const [commits, setCommits] = useState<any[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const repositoryAddress = () => {
    const match = url.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
    if (!match) throw new Error('Enter a GitHub repository URL before loading branches.');
    return { owner: match[1], name: match[2] };
  };
  const searchRepositories = async () => {
    setError('');
    try {
      setMatches(await request<any[]>(`${apiUrl}/github/repositories?query=${encodeURIComponent(search)}`));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'GitHub search failed.');
    }
  };
  const loadBranches = async () => {
    setError('');
    try {
      const { owner, name } = repositoryAddress();
      setBranches(await request<any[]>(`${apiUrl}/github/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/branches`));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load branches.');
    }
  };
  const loadCommits = async (value: string) => {
    setBranch(value);
    setCommitSha('');
    setError('');
    try {
      const { owner, name } = repositoryAddress();
      setCommits(await request<any[]>(`${apiUrl}/github/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits?branch=${encodeURIComponent(value)}`));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load commits.');
    }
  };
  const addRepository = async () => {
    setError('');
    try {
      await request(`${apiUrl}/projects/${projectId}/repositories`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, role, branch: branch || undefined, commitSha: commitSha || undefined }),
      });
      onAdded();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not connect repository.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <div className="modal repository-modal" role="dialog" aria-modal="true" aria-label="Add GitHub repository" onMouseDown={event => event.stopPropagation()}>
        <div className="modal-head"><div><span className="eyebrow">Project component</span><h2>Connect repository</h2></div><button className="icon-button" onClick={onClose} aria-label="Close"><X size={18} /></button></div>
        <label>Find an authorized or public repository<input value={search} onChange={event => setSearch(event.target.value)} placeholder="Repository name" /></label>
        <button className="secondary-button modal-secondary" onClick={searchRepositories} disabled={!search.trim()}>Search GitHub</button>
        {matches.length > 0 && <select aria-label="Search results" defaultValue="" onChange={event => {
          const item = matches.find(repository => String(repository.externalRepoId) === event.target.value);
          if (item) setUrl(item.cloneUrl);
        }}><option value="" disabled>Select a result</option>{matches.map(item => <option key={item.externalRepoId} value={item.externalRepoId}>{item.fullName}{item.isPrivate ? ' · private' : ''}</option>)}</select>}
        <label>GitHub HTTPS URL<input value={url} onChange={event => setUrl(event.target.value)} placeholder="https://github.com/owner/repository" /></label>
        <div className="field-grid"><label>Component role<select value={role} onChange={event => setRole(event.target.value)}><option value="frontend">Frontend</option><option value="backend">Backend</option><option value="data_engineering">Data engineering</option><option value="ml">ML</option><option value="other">Other</option></select></label><div className="load-control"><span>Branch and commit</span><button className="secondary-button" onClick={loadBranches}>Load branches</button></div></div>
        {branches.length > 0 && <label>Branch<select value={branch} onChange={event => loadCommits(event.target.value)}><option value="">Select branch</option>{branches.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}</select></label>}
        {commits.length > 0 && <label>Commit<select value={commitSha} onChange={event => setCommitSha(event.target.value)}><option value="">Select commit</option>{commits.map(item => <option key={item.sha} value={item.sha}>{item.sha.slice(0, 10)} · {item.message.split('\n')[0]}</option>)}</select></label>}
        {error && <div className="form-error" role="alert">{error}</div>}
        <p className="form-hint">Public repositories work without credentials. Private repositories require a ForgeBench GitHub App installation with repository contents and metadata read access.</p>
        <div className="modal-actions"><button className="secondary-button" onClick={onClose}>Cancel</button><button className="primary-button" disabled={busy || !url.trim()} onClick={addRepository}>{busy ? 'Connecting…' : 'Add repository'}</button></div>
      </div>
    </div>
  );
}

function NewProjectModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const createProject = async () => {
    setBusy(true);
    setError('');
    try {
      await request(`${apiUrl}/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, description }),
      });
      onCreated();
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not create project.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Create project" onMouseDown={e => e.stopPropagation()}>
        <div className="modal-head"><div><span className="eyebrow">New workspace</span><h2>Create project</h2></div><button className="icon-button" onClick={onClose} aria-label="Close"><X size={18} /></button></div>
        <label>Project name<input value={name} onChange={event => setName(event.target.value)} /></label><label>Description<textarea value={description} onChange={event => setDescription(event.target.value)} /></label>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="modal-actions"><button className="secondary-button" onClick={onClose}>Cancel</button><button className="primary-button" disabled={busy || !name.trim()} onClick={createProject}>{busy ? 'Creating…' : 'Create project'}</button></div>
      </div>
    </div>
  );
}

interface AgentConfig {
  id: string;
  agentId: string;
  configVersion: number;
  modelName: string;
  settings: Record<string, any>;
  credentialReference?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

interface Agent {
  id: string;
  name: string;
  adapterType: string;
  provider: string;
  description: string;
  status: string;
  modelName: string;
  settings: Record<string, any>;
  credentialReference?: string | null;
  configs?: AgentConfig[];
  createdAt: string;
  updatedAt: string;
}

type LlmConfig = {
  id: string;
  name: string;
  provider: 'openrouter' | 'antigravity' | 'ollama';
  model: string;
  baseUrl: string | null;
  isSelected: boolean;
  hasApiKey: boolean;
  envKeyConfigured: boolean;
  envKeyName: string | null;
  createdAt: string;
  updatedAt: string;
};

function SettingsPage() {
  const [llmConfigs, setLlmConfigs] = useState<LlmConfig[]>([]);
  const [llmLoading, setLlmLoading] = useState(false);
  const [llmModalOpen, setLlmModalOpen] = useState(false);
  const [editingLlm, setEditingLlm] = useState<LlmConfig | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'ready' | 'offline'>('all');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<Agent | null>(null);

  const loadAgents = async () => {
    setLoading(true);
    try {
      const data = await request<Agent[]>(`${apiUrl}/agents`);
      setAgents(data);
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load agents.');
    } finally {
      setLoading(false);
    }
  };

  const loadLlmConfigs = async () => {
    setLlmLoading(true);
    try {
      const data = await request<LlmConfig[]>(`${apiUrl}/llm-configs`);
      setLlmConfigs(data);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load LLM configurations.');
    } finally {
      setLlmLoading(false);
    }
  };

  useEffect(() => {
    loadLlmConfigs();
    loadAgents();
  }, []);

  const handleSelectLlm = async (id: string) => {
    setError('');
    setNotice('');
    try {
      const updated = await request<LlmConfig[]>(`${apiUrl}/llm-configs/${id}/select`, {
        method: 'POST',
      });
      setLlmConfigs(updated);
      const selected = updated.find(item => item.id === id);
      if (selected) {
        setNotice(`Active platform LLM set to "${selected.name}" (${selected.provider} · ${selected.model}).`);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not select LLM configuration.');
    }
  };

  const handleDeleteLlm = async (llm: LlmConfig) => {
    if (!window.confirm(`Delete LLM "${llm.name}"?`)) {
      return;
    }
    try {
      await request(`${apiUrl}/llm-configs/${llm.id}`, { method: 'DELETE' });
      await loadLlmConfigs();
      setNotice(`LLM "${llm.name}" deleted.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to delete LLM configuration.');
    }
  };

  const handleToggleStatus = async (agent: Agent) => {
    const nextStatus = agent.status === 'ready' ? 'offline' : 'ready';
    try {
      await request<Agent>(`${apiUrl}/agents/${agent.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      });
      setAgents(items => items.map(a => (a.id === agent.id ? { ...a, status: nextStatus } : a)));
      setNotice(`Agent "${agent.name}" status changed to ${nextStatus}.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to toggle status.');
    }
  };

  const handleDeleteAgent = async (agent: Agent) => {
    if (!window.confirm(`Delete agent "${agent.name}"? This action cannot be undone.`)) {
      return;
    }
    try {
      await request(`${apiUrl}/agents/${agent.id}`, { method: 'DELETE' });
      setAgents(items => items.filter(a => a.id !== agent.id));
      setNotice(`Agent "${agent.name}" deleted.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to delete agent.');
    }
  };

  const filteredAgents = agents.filter(agent => {
    const matchesSearch =
      agent.name.toLowerCase().includes(search.toLowerCase()) ||
      agent.provider.toLowerCase().includes(search.toLowerCase()) ||
      agent.modelName.toLowerCase().includes(search.toLowerCase()) ||
      agent.description.toLowerCase().includes(search.toLowerCase());
    const matchesStatus =
      statusFilter === 'all' ? true : statusFilter === 'ready' ? agent.status === 'ready' : agent.status !== 'ready';
    return matchesSearch && matchesStatus;
  });

  const readyCount = agents.filter(a => a.status === 'ready').length;
  const offlineCount = agents.filter(a => a.status !== 'ready').length;

  return (
    <div className="page">
      <PageHeader
        eyebrow="Configuration & Runtime"
        title="Settings"
      />

      {error && <div className="inline-notice error" role="alert">{error}</div>}
      {notice && <div className="inline-notice" role="status">{notice}</div>}

      <section className="llm-config-section">
        <div className="panel-head">
          <div>
            <span className="eyebrow">Platform LLM</span>
            <h2>Default LLM Selection</h2>
            <p className="form-hint" style={{ margin: '4px 0 0' }}>
              Select one LLM below. It will be used for all LLM steps before task generation (feature extraction, inventory, and context generation). On the Task Generation page, you can pick any configured LLM from the dropdown.
            </p>
          </div>
          <button
            className="primary-button"
            onClick={() => {
              setEditingLlm(null);
              setLlmModalOpen(true);
            }}
          >
            <Plus size={16} /> Add LLM
          </button>
        </div>
        {llmLoading ? (
          <div className="empty-state compact">Loading LLM configurations…</div>
        ) : llmConfigs.length === 0 ? (
          <div className="empty-state compact">No LLMs configured yet. Add an LLM to get started.</div>
        ) : (() => {
          const selectedLlm = llmConfigs.find(llm => llm.isSelected) ?? llmConfigs[0];
          const keyStatus = selectedLlm.provider === 'ollama'
            ? 'Local Ollama endpoint'
            : selectedLlm.hasApiKey
              ? 'Custom API key saved'
              : selectedLlm.envKeyConfigured
                ? `Using ${selectedLlm.envKeyName ?? 'backend .env'}`
                : `Missing ${selectedLlm.envKeyName ?? 'API key'}`;
          return (
            <div className="llm-selector-bar">
              <div className="llm-selector-control">
                <select
                  aria-label="Default platform LLM"
                  value={selectedLlm.id}
                  onChange={e => handleSelectLlm(e.target.value)}
                >
                  {llmConfigs.map(llm => (
                    <option key={llm.id} value={llm.id}>
                      {llm.name} — {llm.provider} ({llm.model})
                    </option>
                  ))}
                </select>
              </div>
              <div className="llm-selector-meta">
                <span className="status green">Active</span>
                <span className="tag-badge provider">{selectedLlm.provider}</span>
                <span className="tag-badge" title={selectedLlm.model}>{selectedLlm.model}</span>
                <span className="llm-key-status" title={selectedLlm.baseUrl || keyStatus}>
                  {keyStatus}
                </span>
              </div>
              <div className="llm-selector-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    setEditingLlm(selectedLlm);
                    setLlmModalOpen(true);
                  }}
                >
                  <Edit2 size={13} /> Edit
                </button>
                <button
                  type="button"
                  className="secondary-button danger-button"
                  onClick={() => handleDeleteLlm(selectedLlm)}
                  disabled={llmConfigs.length <= 1}
                  title={llmConfigs.length <= 1 ? 'At least one LLM configuration is required' : 'Delete LLM'}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          );
        })()}
      </section>

      <section className="panel agents-section">
        <div className="panel-head">
          <div>
            <span className="eyebrow">Runtime Harnesses</span>
            <h2>Agents</h2>
            <p className="form-hint" style={{ margin: '4px 0 0' }}>
              Manage registered coding agents, models, and isolated execution harnesses.
            </p>
          </div>
          <button
            className="primary-button"
            onClick={() => {
              setEditingAgent(null);
              setModalOpen(true);
            }}
          >
            <Plus size={16} /> Register agent
          </button>
        </div>

        <div className="agents-toolbar">
          <div className="agents-search-box">
            <Search size={14} />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Filter agents by name, model, or provider…"
              aria-label="Filter agents"
            />
          </div>
          <div className="filter-pills">
            <button
              className={`pill-button ${statusFilter === 'all' ? 'active' : ''}`}
              onClick={() => setStatusFilter('all')}
            >
              All ({agents.length})
            </button>
            <button
              className={`pill-button ${statusFilter === 'ready' ? 'active' : ''}`}
              onClick={() => setStatusFilter('ready')}
            >
              Ready ({readyCount})
            </button>
            <button
              className={`pill-button ${statusFilter === 'offline' ? 'active' : ''}`}
              onClick={() => setStatusFilter('offline')}
            >
              Offline ({offlineCount})
            </button>
          </div>
        </div>

        {loading ? (
          <div className="empty-state compact">Loading agents…</div>
        ) : filteredAgents.length === 0 ? (
          <div className="empty-state">
            <h2>No coding agents found</h2>
            <p>Register a coding agent to start benchmarking.</p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 14 }}>
              <button
                className="primary-button"
                onClick={() => {
                  setEditingAgent(null);
                  setModalOpen(true);
                }}
              >
                <Plus size={16} /> Register agent
              </button>
            </div>
          </div>
        ) : (
          <div className="leaderboard-table-wrap">
            <table className="leaderboard-table agents-table">
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>Provider &amp; Adapter</th>
                  <th>Model</th>
                  <th>Execution</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredAgents.map(agent => {
                  const words = agent.name.trim().split(/\s+/).filter(Boolean);
                  const initials =
                    (words.length > 1
                      ? words.map(w => w[0]).slice(0, 2).join('')
                      : (words[0] ?? '').slice(0, 2)
                    ).toUpperCase() || 'AG';
                  const isReady = agent.status === 'ready';

                  return (
                    <tr key={agent.id}>
                      <td>
                        <div className="agent-table-identity">
                          <div className="agent-avatar-badge compact">{initials}</div>
                          <div className="agent-table-name">
                            <strong>{agent.name}</strong>
                            <span>{agent.description || 'No description provided.'}</span>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="agent-tags" style={{ marginTop: 0 }}>
                          <span className="tag-badge provider">{agent.provider}</span>
                          <span className="tag-badge adapter">{agent.adapterType}</span>
                        </div>
                      </td>
                      <td>
                        <code className="agent-model-code">{agent.modelName || 'unassigned'}</code>
                      </td>
                      <td className="agent-exec-cell">
                        <span>{agent.settings?.executionMode || 'docker-sandbox'}</span>
                        <small>
                          v{agent.configs?.length || 1}
                          {agent.settings?.timeoutMinutes ? ` · ${agent.settings.timeoutMinutes}m timeout` : ''}
                        </small>
                      </td>
                      <td>
                        <span className={`status ${isReady ? 'green' : 'gray'}`}>
                          {isReady ? 'Ready' : 'Offline'}
                        </span>
                      </td>
                      <td>
                        <div className="agent-table-actions">
                          <button
                            type="button"
                            className="secondary-button compact-button"
                            onClick={() => handleToggleStatus(agent)}
                          >
                            <Power size={12} />
                            {isReady ? 'Set Offline' : 'Set Ready'}
                          </button>
                          <button
                            type="button"
                            className="secondary-button compact-button"
                            onClick={() => {
                              setEditingAgent(agent);
                              setModalOpen(true);
                            }}
                            title="Edit agent parameters"
                          >
                            <Edit2 size={12} /> Edit
                          </button>
                          <button
                            type="button"
                            className="secondary-button compact-button danger-button"
                            onClick={() => handleDeleteAgent(agent)}
                            title="Delete agent"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {modalOpen && (
        <AgentModal
          agent={editingAgent}
          onClose={() => setModalOpen(false)}
          onSaved={() => {
            setModalOpen(false);
            loadAgents();
            setNotice(editingAgent ? `Agent "${editingAgent.name}" updated successfully.` : 'New agent registered successfully.');
          }}
        />
      )}

      {llmModalOpen && (
        <LlmConfigModal
          llm={editingLlm}
          onClose={() => setLlmModalOpen(false)}
          onSaved={() => {
            setLlmModalOpen(false);
            loadLlmConfigs();
            setNotice(editingLlm ? `LLM "${editingLlm.name}" updated.` : 'New LLM configuration added.');
          }}
        />
      )}
    </div>
  );
}

function LlmConfigModal({
  llm,
  onClose,
  onSaved,
}: {
  llm: LlmConfig | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isEdit = Boolean(llm);
  const [name, setName] = useState(llm?.name ?? '');
  const [provider, setProvider] = useState<'openrouter' | 'antigravity' | 'ollama'>(llm?.provider ?? 'openrouter');
  const [model, setModel] = useState(llm?.model ?? 'google/gemini-flash-1.5-8b');
  const [baseUrl, setBaseUrl] = useState(llm?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [isSelected, setIsSelected] = useState(llm?.isSelected ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const handleProviderChange = (nextProvider: 'openrouter' | 'antigravity' | 'ollama') => {
    setProvider(nextProvider);
    if (!isEdit) {
      if (nextProvider === 'openrouter') {
        setModel('google/gemini-flash-1.5-8b');
        setBaseUrl('https://openrouter.ai/api/v1');
      } else if (nextProvider === 'antigravity') {
        setModel('gemini-flash-lite-latest');
        setBaseUrl('https://generativelanguage.googleapis.com/v1beta/openai');
      } else {
        setModel('qwen2.5:7b');
        setBaseUrl('http://host.docker.internal:11434/v1');
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !model.trim()) {
      setError('Name and model are required.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        provider,
        model: model.trim(),
        baseUrl: baseUrl.trim() || null,
        isSelected,
      };
      if (apiKey.trim()) {
        payload.apiKey = apiKey.trim();
      }
      await request(`${apiUrl}/llm-configs${isEdit ? `/${llm!.id}` : ''}`, {
        method: isEdit ? 'PATCH' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      onSaved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to save LLM configuration.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()} style={{ maxWidth: 520 }}>
        <div className="modal-head">
          <h2>{isEdit ? `Edit ${llm!.name}` : 'Add LLM Configuration'}</h2>
          <button className="icon-button" onClick={onClose}><X size={18} /></button>
        </div>
        <form onSubmit={handleSubmit} className="modal-form">
          {error && <div className="inline-notice error" role="alert">{error}</div>}
          <label>
            Display Name *
            <input
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="e.g. OpenRouter · Claude 3.5 Sonnet"
              required
            />
          </label>
          <div className="field-grid">
            <label>
              Provider *
              <select
                value={provider}
                onChange={e => handleProviderChange(e.target.value as 'openrouter' | 'antigravity' | 'ollama')}
              >
                <option value="openrouter">OpenRouter</option>
                <option value="antigravity">Antigravity (Gemini)</option>
                <option value="ollama">Ollama (Local)</option>
              </select>
            </label>
            <label>
              Model *
              <input
                value={model}
                onChange={e => setModel(e.target.value)}
                placeholder="e.g. google/gemini-flash-1.5-8b"
                required
              />
            </label>
          </div>
          <label>
            Base URL (optional)
            <input
              value={baseUrl}
              onChange={e => setBaseUrl(e.target.value)}
              placeholder="Leave blank to use provider default"
            />
          </label>
          {provider !== 'ollama' && (
            <label>
              API Key (optional — falls back to {provider === 'openrouter' ? 'OPENROUTER_API_KEY' : 'ANTIGRAVITY_API_KEY or GEMINI_API_KEY'} in backend .env)
              <input
                type="password"
                value={apiKey}
                onChange={e => setApiKey(e.target.value)}
                placeholder={isEdit && llm?.hasApiKey ? '•••••••• (leave blank to keep existing)' : 'sk-... (optional)'}
              />
            </label>
          )}
          <label className="modal-checkbox">
            <input
              type="checkbox"
              checked={isSelected}
              onChange={e => setIsSelected(e.target.checked)}
            />
            <span>Set as active default LLM in Settings</span>
          </label>
          <div className="modal-actions">
            <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
            <button type="submit" className="primary-button" disabled={saving}>
              {saving ? 'Saving…' : isEdit ? 'Save changes' : 'Add LLM'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function AgentModal({
  agent,
  onClose,
  onSaved,
}: {
  agent: Agent | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isEdit = Boolean(agent);
  const [name, setName] = useState(agent?.name ?? '');
  const [provider, setProvider] = useState(agent?.provider ?? 'Custom');
  const [adapterType, setAdapterType] = useState(agent?.adapterType ?? 'harbor');
  const [modelName, setModelName] = useState(agent?.modelName ?? 'claude-3-7-sonnet');
  const [harborAgent, setHarborAgent] = useState(agent?.settings?.harborAgent ?? 'gemini-cli');
  const [status, setStatus] = useState(agent?.status ?? 'ready');
  const [credentialReference, setCredentialReference] = useState(agent?.credentialReference ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handleHarborAgentSelect = (nextSlug: string) => {
    setHarborAgent(nextSlug);
    const spec = HARBOR_INSTALLED_AGENTS.find(item => item.harborName === nextSlug);
    if (!spec) return;
    setName(spec.label);
    setProvider(spec.defaultProvider);
    setModelName(spec.defaultModel);
    setAdapterType('harbor');
    setCredentialReference(spec.defaultApiKeyEnv);
  };

  const handleSubmit = async () => {
    if (!name.trim()) {
      setError('Agent name is required.');
      return;
    }

    setBusy(true);
    setError('');
    const payload = {
      name: name.trim(),
      provider: provider.trim(),
      adapterType: adapterType.trim(),
      modelName: modelName.trim(),
      status: status.trim(),
      description: agent?.description ?? '',
      credentialReference: credentialReference.trim() || null,
      settings: {
        ...(agent?.settings || {}),
        harborAgent: harborAgent.trim() || undefined,
        executionMode: agent?.settings?.executionMode ?? 'harbor-bridge',
        timeoutMinutes: agent?.settings?.timeoutMinutes ?? 25,
      },
    };

    try {
      if (isEdit && agent) {
        await request(`${apiUrl}/agents/${agent.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
      } else {
        await request(`${apiUrl}/agents`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
      }
      onSaved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to save agent.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="modal"
        style={{ width: 'min(540px, calc(100vw - 32px))' }}
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? 'Edit agent' : 'Register agent'}
        onMouseDown={e => e.stopPropagation()}
      >
        <div className="modal-head">
          <div>
            <span className="eyebrow">{isEdit ? 'Update Integration' : 'New Integration'}</span>
            <h2>{isEdit ? 'Edit Coding Agent' : 'Register Coding Agent'}</h2>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <label>
          <span>Harbor Official Agent (<code>--agent</code>)</span>
          <select
            value={harborAgent}
            onChange={e => handleHarborAgentSelect(e.target.value)}
          >
            {HARBOR_INSTALLED_AGENTS.map(item => (
              <option key={item.harborName} value={item.harborName}>
                {item.label} ({item.harborName})
              </option>
            ))}
            <option value="custom">Custom / Unlisted</option>
          </select>
        </label>

        <label>
          Agent Name *
          <input
            value={name}
            onChange={e => {
              setName(e.target.value);
              if (error) setError('');
            }}
            placeholder="e.g. Gemini CLI, Claude Code, Codex"
            style={!name.trim() ? { borderColor: '#fda29b' } : undefined}
          />
        </label>
        {!name.trim() && (
          <span style={{ fontSize: 11, color: '#b42318', marginTop: 4, display: 'block' }}>
            Agent name is required.
          </span>
        )}

        <div className="field-grid">
          <label>
            Model Name
            <input
              value={modelName}
              onChange={e => setModelName(e.target.value)}
              placeholder="e.g. claude-3-7-sonnet"
            />
          </label>

          <label>
            Status
            <select value={status} onChange={e => setStatus(e.target.value)}>
              <option value="ready">Ready (Active)</option>
              <option value="offline">Offline</option>
            </select>
          </label>
        </div>

        <label>
          Credential / Secret Reference (environment variable name only)
          <input
            value={credentialReference}
            onChange={e => setCredentialReference(e.target.value)}
            placeholder="GEMINI_API_KEY (never paste the key here)"
          />
        </label>
        <p className="field-help" style={{ marginLeft: 0, marginRight: 0 }}>
          The API key is resolved by Harbor from your environment variables (e.g. <code>OPENROUTER_API_KEY</code>, <code>GEMINI_API_KEY</code>).
        </p>

        {error && <div className="form-error" role="alert">{error}</div>}

        <div className="modal-actions">
          <button className="secondary-button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="primary-button"
            disabled={busy || !name.trim()}
            title={!name.trim() ? 'Agent name is required to save' : undefined}
            onClick={handleSubmit}
          >
            {busy ? 'Saving…' : isEdit ? 'Save Changes' : 'Register Agent'}
          </button>
        </div>
      </div>
    </div>
  );
}

type TaskContextComponent = {
  repositoryId: string;
  repositoryName: string;
  role: string;
  branch: string | null;
  commitSha: string | null;
  analysisId: string | null;
  snapshotId: string | null;
  analyzedAt: string | null;
  modules: string[];
  ready: boolean;
};

type TaskGeneration = {
  id: string;
  status: string;
  provider?: string | null;
  model?: string | null;
  promptVersion?: string | null;
  candidates?: TaskCandidate[];
  errorMessage?: string | null;
  createdAt: string;
};

type TaskProvider = 'openrouter' | 'antigravity' | 'ollama';

type TaskCandidate = {
  title: string;
  description: string;
  category: string;
  difficulty: string;
  problem_statement?: string;
  existing_behavior?: string;
  proposed_behavior?: string;
  functional_gap?: string;
  proposed_public_api?: string;
  edge_cases?: string[];
  regression_requirements?: string[];
  test_scenarios?: string[];
  out_of_scope_changes?: string[];
  requirements: string[];
  acceptance_criteria: string[];
  constraints: string[];
  affected_modules: string[];
  evidence: Array<{
    repository_id: string;
    snapshot_id: string;
    commit_sha: string;
    file_path: string;
    start_line: number;
    end_line: number;
    symbol?: string | null;
  }>;
  verification?: {
    decision?: 'APPROVED' | 'REJECTED' | 'NEEDS_REVISION';
    reason?: string;
    feature_already_exists?: boolean;
    within_scope?: boolean;
    is_testable?: boolean;
    is_specific?: boolean;
    source_evidence?: string[];
  };
};

type SavedTask = {
  id: string;
  projectId: string;
  generationId: string | null;
  version: number;
  currentVersion: number;
  title: string;
  description: string;
  category: string;
  difficulty: string;
  status: string;
  requirements: string[];
  acceptanceCriteria: string[];
  constraints: string[];
  affectedModules: string[];
  baselineManifest: Array<{ repositoryId: string; snapshotId: string; analysisId: string; commitSha: string }>;
  contextManifest: Record<string, any>;
  evidence: TaskCandidate['evidence'];
  createdAt: string;
  updatedAt: string;
};

type ReferenceSolution = {
  id: string;
  taskId: string;
  taskVersion: number;
  version: number;
  status: string;
  provider: TaskProvider;
  model: string | null;
  promptVersion: string | null;
  implementationPlan: Array<{
    repository_id: string;
    file_path: string;
    action: string;
    rationale: string;
    steps: string[];
  }> | null;
  patches: Array<{ repository_id: string; patch_diff: string }> | null;
  targetFiles?: string[] | null;
  modifications?: ReferenceModification[] | null;
  fileChanges?: ReferenceFileChange[] | null;
  solveScript?: string | null;
  tests: Array<{
    repository_id: string;
    file_path: string;
    test_type: string;
    purpose: string;
    content: string;
  }> | null;
  contextManifest: Record<string, any> | null;
  validation: Record<string, any> & {
    patch_preflight?: string;
    apply_status?: string;
    apply_error?: string | null;
    workspace?: {
      repositories?: Array<{
        repository_id: string;
        repository_name: string;
        directory: string;
        build_commands: string[];
        test_commands: string[];
      }>;
    };
    execution_runs?: Array<Record<string, any>>;
    harbor_validation?: {
      current_run_id?: string | null;
      latest_status?: 'not_run' | 'queued' | 'running' | 'passed' | 'failed';
      runs?: Array<{
        run_id: string;
        job_id: string;
        agent: string;
        status: 'queued' | 'running' | 'passed' | 'failed';
        requested_at: string;
        started_at?: string | null;
        completed_at?: string | null;
        reward?: number | null;
        build_commands?: string[];
        test_commands?: string[];
        oracle_log?: string | null;
        verifier_stdout?: string | null;
        verifier_stderr?: string | null;
        runner_log?: string | null;
        error?: string | null;
      }>;
    };
  };
  reviewNote: string | null;
  errorMessage: string | null;
  createdAt: string;
};

const taskCategories = [
  ['feature', 'New feature'],
  ['feature_enhancement', 'Feature enhancement'],
  ['bug_fix', 'Bug fix'],
  ['api_enhancement', 'API enhancement'],
  ['performance', 'Performance optimization'],
  ['benchmarking', 'Benchmarking'],
  ['refactoring', 'Refactoring'],
  ['test_improvement', 'Testing'],
  ['documentation', 'Documentation'],
  ['ui_enhancement', 'UI enhancement'],
  ['database_change', 'Database change'],
] as const;

function TaskGeneratorPage() {
  const navigate = useNavigate();
  const { projectId, projectsError } = useProject();
  const [components, setComponents] = useState<TaskContextComponent[]>([]);
  const [selectedAnalysisIds, setSelectedAnalysisIds] = useState<string[]>([]);
  const [history, setHistory] = useState<TaskGeneration[]>([]);
  const [generation, setGeneration] = useState<TaskGeneration | null>(null);
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [draft, setDraft] = useState<TaskCandidate | null>(null);
  const [idea, setIdea] = useState('');
  const [llmConfigs, setLlmConfigs] = useState<LlmConfig[]>([]);
  const [selectedLlmId, setSelectedLlmId] = useState('');
  const category = 'feature';
  const [difficulty, setDifficulty] = useState('medium');
  const [scopeFilter, setScopeFilter] = useState<'core_library' | 'all'>('core_library');
  const [verifyTasks, setVerifyTasks] = useState(true);
  const [constraints, setConstraints] = useState('');
  const [count, setCount] = useState(5);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (projectsError) {
      setError(projectsError);
    }
  }, [projectsError]);

  useEffect(() => {
    request<LlmConfig[]>(`${apiUrl}/llm-configs`)
      .then(items => {
        setLlmConfigs(items);
        setSelectedLlmId(current => {
          if (current && items.some(item => item.id === current)) return current;
          return (items.find(item => item.isSelected) ?? items[0])?.id ?? '';
        });
      })
      .catch(reason => setError(reason instanceof Error ? reason.message : 'Could not load LLM configurations.'));
  }, []);

  useEffect(() => {
    setGeneration(null);
    setDraft(null);
    if (!projectId) {
      setComponents([]);
      setSelectedAnalysisIds([]);
      setHistory([]);
      return;
    }
    let active = true;
    setError('');
    Promise.all([
      request<{ components: TaskContextComponent[] }>(`${apiUrl}/projects/${projectId}/task-context`),
      request<TaskGeneration[]>(`${apiUrl}/projects/${projectId}/task-generations`),
    ]).then(([context, runs]) => {
      if (!active) return;
      setComponents(context.components);
      setSelectedAnalysisIds(context.components.filter(item => item.ready && item.analysisId).map(item => item.analysisId!));
      setHistory(runs);
    }).catch(reason => {
      if (active) setError(reason instanceof Error ? reason.message : 'Could not load project task context.');
    });
    return () => { active = false; };
  }, [projectId]);

  const selectedCandidate = generation?.candidates?.[candidateIndex];
  const selectCandidate = (index: number) => {
    setCandidateIndex(index);
    setDraft(generation?.candidates?.[index] ?? null);
  };
  const toggleAnalysis = (analysisId: string) => {
    setSelectedAnalysisIds(current => current.includes(analysisId)
      ? current.filter(id => id !== analysisId)
      : [...current, analysisId]);
  };
  const generate = async () => {
    setError('');
    setNotice('');
    setGeneration(null);
    setDraft(null);
    if (!projectId) {
      setError('Create or select a project before generating tasks.');
      return;
    }
    if (!selectedAnalysisIds.length) {
      setError('Select at least one component with a completed analysis for its pinned commit.');
      return;
    }
    const selectedLlm = llmConfigs.find(item => item.id === selectedLlmId);
    if (!selectedLlm) {
      setError('Choose an LLM configuration before generating task drafts.');
      return;
    }
    setBusy(true);
    try {
      const result = await request<TaskGeneration & { rejected_tasks?: Array<Record<string, any>> }>(`${apiUrl}/projects/${projectId}/tasks/suggest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          llmConfigId: selectedLlm.id,
          provider: selectedLlm.provider,
          analysisIds: selectedAnalysisIds,
          userIdea: idea.trim() || undefined,
          category,
          difficulty,
          scopeFilter,
          taskCategories: [category],
          verifyTasks,
          constraints: constraints.split(/\r?\n/).map(line => line.trim()).filter(Boolean),
          count: Math.max(5, count),
        }),
      });
      setGeneration(result);
      setCandidateIndex(0);
      setDraft(result.candidates?.[0] ?? null);
      setHistory(current => [result, ...current.filter(run => run.id !== result.id)]);
      const rejectedCount = result.rejected_tasks?.length ?? 0;
      setNotice(
        `Generated ${result.candidates?.length ?? 0} verified draft(s) with ${result.provider} · ${result.model}` +
        (rejectedCount > 0 ? ` (${rejectedCount} duplicate/out-of-scope candidate(s) filtered by verifier).` : '.'),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Task generation failed.');
    } finally {
      setBusy(false);
    }
  };
  const loadGeneration = (generationId: string) => {
    const selected = history.find(run => run.id === generationId);
    if (!selected?.candidates?.length) {
      setError(selected?.errorMessage ?? 'This generation has no saved suggestions.');
      return;
    }
    setError('');
    setGeneration(selected);
    setCandidateIndex(0);
    setDraft(selected.candidates[0]);
    setNotice(`Loaded generation from ${new Date(selected.createdAt).toLocaleString()}.`);
  };
  const saveDraft = async () => {
    if (!generation || !draft || !projectId) return;
    setSaving(true);
    setError('');
    try {
      const saved = await request<SavedTask>(`${apiUrl}/projects/${projectId}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          generationId: generation.id,
          candidateIndex,
          title: draft.title,
          description: draft.description,
          category: draft.category,
          difficulty: draft.difficulty,
          requirements: draft.requirements,
          acceptanceCriteria: draft.acceptance_criteria,
          constraints: draft.constraints,
          affectedModules: draft.affected_modules,
        }),
      });
      navigate(`/tasks/${saved.id}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save this task draft.');
    } finally {
      setSaving(false);
    }
  };
  const changeDraft = (field: keyof TaskCandidate, value: string | string[]) => {
    setDraft(current => current ? { ...current, [field]: value } : current);
  };

  return <div className="page task-workspace">
    <PageHeader
      eyebrow="Task creation"
      title="Task generator"
      action={
        <button className="secondary-button" onClick={() => navigate('/tasks')}>
          <ClipboardList size={15} /> Task library
        </button>
      }
    />
    <p className="task-page-intro">Create task drafts from completed analyses of this project's pinned repository snapshots. Every suggestion keeps file and commit provenance for review.</p>
    {error && <div className="inline-notice error" role="alert">{error}</div>}
    {notice && <div className="inline-notice" role="status">{notice}</div>}
    <div className="task-layout">
      <section className="panel task-form">
        <div className="panel-head"><div><h2>Task configuration</h2></div><Sparkles size={18} /></div>
        {!projectId && <p className="form-hint">Select a project from the global filter in the top bar to load its connected repositories and analyses.</p>}
        <p className="form-hint">Only the selected project's connected repositories and their current pinned commits can be used as task context.</p>
        <div className="task-context-picker">
          <div className="task-subhead"><strong>Analyzed project components</strong><span>{selectedAnalysisIds.length} selected</span></div>
          {components.length ? components.map(component => <label className="task-context-option" key={component.repositoryId}>
            <input type="checkbox" checked={Boolean(component.analysisId && selectedAnalysisIds.includes(component.analysisId))} disabled={!component.ready || !component.analysisId} onChange={() => component.analysisId && toggleAnalysis(component.analysisId)} />
            <span><b>{component.repositoryName}</b><small>{component.role} · {component.branch || 'branch unavailable'} · {component.commitSha?.slice(0, 12) ?? 'No pinned commit'}</small>
              <small>{component.ready ? `${component.modules.length} modules · analyzed ${component.analyzedAt ? new Date(component.analyzedAt).toLocaleDateString() : ''}` : 'Clone the selected snapshot and complete its repository analysis first.'}</small>
            </span>
            <span className={`status ${component.ready ? 'green' : 'amber'}`}>{component.ready ? 'Ready' : 'Needs analysis'}</span>
          </label>) : <div className="empty-state compact">Connect, clone, and analyze a repository before creating a task.</div>}
        </div>
        <div className="field-grid">
          <label>Task idea (optional)
            <textarea value={idea} onChange={event => setIdea(event.target.value)} maxLength={1000} placeholder="e.g. Make order cancellation idempotent and preserve inventory invariants" />
          </label>
          <label>Additional constraints (one per line)
            <textarea value={constraints} onChange={event => setConstraints(event.target.value)} placeholder={'Keep current API behavior backward compatible\nInclude invalid-input and boundary cases'} />
          </label>
        </div>
        <div className="task-options-grid">
          <div className="chip-field">
            <span className="chip-field-label">Category</span>
            <div><span className="chip-badge">New feature</span></div>
          </div>
          <label>Difficulty<select value={difficulty} onChange={event => setDifficulty(event.target.value)}><option value="easy">Easy</option><option value="medium">Medium</option><option value="hard">Hard</option></select></label>
          <label>Module scope
            <select value={scopeFilter} onChange={event => setScopeFilter(event.target.value as 'core_library' | 'all')}>
              <option value="core_library">Core library only</option>
              <option value="all">All modules (incl. docs/bench)</option>
            </select>
          </label>
          <label>Suggestions to generate
            <input
              type="number"
              min={5}
              step={1}
              value={count}
              onChange={event => {
                const next = Number.parseInt(event.target.value, 10);
                setCount(Number.isNaN(next) ? 5 : next);
              }}
              onBlur={() => setCount(current => Math.max(5, current))}
            />
          </label>
        </div>
        <div className="field-grid">
          <label>AI provider / LLM
            <select value={selectedLlmId} onChange={event => setSelectedLlmId(event.target.value)}>
              <option value="">Choose an LLM…</option>
              {llmConfigs.map(cfg => (
                <option key={cfg.id} value={cfg.id}>
                  {cfg.name} ({cfg.provider} · {cfg.model}){cfg.isSelected ? ' ★ Settings default' : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="task-checkbox-field">
            <input type="checkbox" checked={verifyTasks} onChange={event => setVerifyTasks(event.target.checked)} />
            <span>Verify against existing features</span>
          </label>
        </div>
        <p className="form-hint">
          LLMs are configured on the <Link to="/settings">Settings page</Link>. Task generation uses the LLM selected in this dropdown; source context goes only to the selected provider.
        </p>
        <div className="task-form-actions"><button className="primary-button" onClick={generate} disabled={busy || !selectedAnalysisIds.length || !selectedLlmId}><Sparkles size={16} />{busy ? 'Generating from repository context…' : 'Generate task drafts'}</button></div>
      </section>
      <div className="task-right-column">
        <section className="panel task-guardrails">
          <div className="task-history">
            <div className="task-subhead">
              <strong><History size={15} /> Generation history</strong>
              <span>{history.length} {history.length === 1 ? 'run' : 'runs'}</span>
            </div>
            {history.length ? (
              <select
                aria-label="Load previous task generation"
                value={generation?.id ?? ''}
                onChange={event => event.target.value && loadGeneration(event.target.value)}
              >
                <option value="">Choose a previous generation…</option>
                {history.map(run => (
                  <option key={run.id} value={run.id}>
                    {new Date(run.createdAt).toLocaleString()} · {run.provider || 'provider unknown'} · {run.status} · {run.candidates?.length ?? 0} suggestions
                  </option>
                ))}
              </select>
            ) : (
              <p className="form-hint">Generation runs are recorded here for this project.</p>
            )}
          </div>
        </section>
        <section className="panel task-preview">
      <div className="panel-head"><div><h2>Generated task preview</h2></div><span className={`status ${generation?.status === 'completed' ? 'green' : 'gray'}`}>{generation?.status ?? 'Waiting for generation'}</span></div>
      {!generation?.candidates?.length || !draft ? (
        <div className="empty-state">
          {history.length > 0
            ? 'Select a previous run from Generation history above, or generate new task drafts on the left to review them here.'
            : 'Configure a project with an analyzed snapshot, then generate task drafts to review them here.'}
        </div>
      ) : <>
        <div className="task-candidate-tabs" role="tablist" aria-label="Task suggestions">{generation.candidates.map((candidate, index) => <button type="button" className={index === candidateIndex ? 'selected' : ''} key={`${candidate.title}-${index}`} onClick={() => selectCandidate(index)}>Draft {index + 1}<small>{candidate.title}</small></button>)}</div>
        {selectedCandidate && <div className="task-review-grid">
          <div className="task-review-fields">
            {draft.verification?.decision && <div className="inline-notice" style={{ marginBottom: 10 }}>
              <span className={`status ${draft.verification.decision === 'APPROVED' ? 'green' : draft.verification.decision === 'REJECTED' ? 'red' : 'amber'}`} style={{ marginRight: 8 }}>
                {draft.verification.decision}
              </span>
              <span>{draft.verification.reason || 'Verified against repository context.'}</span>
            </div>}
            <label>Title<input value={draft.title} maxLength={160} onChange={event => changeDraft('title', event.target.value)} /></label>
            <label>Description<textarea value={draft.description} maxLength={3000} rows={4} onChange={event => changeDraft('description', event.target.value)} /></label>
            {draft.functional_gap && <label>Functional gap<textarea value={draft.functional_gap} rows={2} onChange={event => changeDraft('functional_gap', event.target.value)} /></label>}
            {(draft.existing_behavior || draft.proposed_behavior) && <div className="field-grid">
              <label>Existing behavior<textarea value={draft.existing_behavior ?? ''} rows={3} onChange={event => changeDraft('existing_behavior', event.target.value)} /></label>
              <label>Proposed behavior<textarea value={draft.proposed_behavior ?? ''} rows={3} onChange={event => changeDraft('proposed_behavior', event.target.value)} /></label>
            </div>}
            {draft.proposed_public_api && <div>
              <span className="eyebrow">Proposed public API</span>
              <pre style={{ background: '#0f172a', color: '#e2e8f0', padding: '10px 12px', borderRadius: 8, overflowX: 'auto', fontSize: 12 }}><code>{draft.proposed_public_api}</code></pre>
            </div>}
            <div className="field-grid">
              <div className="chip-field">
                <span className="chip-field-label">Category</span>
                <div><span className="chip-badge">{taskCategories.find(([value]) => value === draft.category)?.[1] ?? draft.category}</span></div>
              </div>
              <div className="chip-field">
                <span className="chip-field-label">Difficulty</span>
                <div><span className="chip-badge" style={{ textTransform: 'capitalize' }}>{draft.difficulty}</span></div>
              </div>
            </div>
            <label>Requirements (one per line)<textarea rows={5} value={draft.requirements.join('\n')} onChange={event => changeDraft('requirements', event.target.value.split(/\r?\n/))} /></label>
            <label>Acceptance criteria (one per line)<textarea rows={5} value={draft.acceptance_criteria.join('\n')} onChange={event => changeDraft('acceptance_criteria', event.target.value.split(/\r?\n/))} /></label>
            <label>Constraints (one per line)<textarea rows={3} value={draft.constraints.join('\n')} onChange={event => changeDraft('constraints', event.target.value.split(/\r?\n/))} /></label>
            <div className="task-review-save">
              <p className="form-hint">Saving creates task version 1. Later edits create immutable versions and retain the original commit/context manifest.</p>
              <button className="primary-button" onClick={saveDraft} disabled={saving}>{saving ? 'Saving draft…' : 'Save reviewed draft'}</button>
            </div>
          </div>
        </div>}
      </>}
        </section>
      </div>
    </div>
  </div>;
}

function TaskLibraryPage() {
  const navigate = useNavigate();
  const { taskId } = useParams();
  const { projects, projectId, projectsError } = useProject();
  const [tasks, setTasks] = useState<SavedTask[]>([]);
  const [task, setTask] = useState<SavedTask | null>(null);
  const [versions, setVersions] = useState<Array<{ id: string; version: number; content: Record<string, any>; createdAt: string }>>([]);
  const [referenceSolutions, setReferenceSolutions] = useState<ReferenceSolution[]>([]);
  const [selectedReferenceId, setSelectedReferenceId] = useState('');
  const [selectedArtifacts, setSelectedArtifacts] = useState<ReferenceArtifactsData | null>(null);
  const [referenceFeedback, setReferenceFeedback] = useState('');
  const [reviewNote, setReviewNote] = useState('');
  const [referenceBusy, setReferenceBusy] = useState(false);
  const [referenceValidationLogs, setReferenceValidationLogs] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [requirements, setRequirements] = useState('');
  const [acceptanceCriteria, setAcceptanceCriteria] = useState('');
  const [constraints, setConstraints] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [draftQuery, setDraftQuery] = useState('');
  const [packageQuery, setPackageQuery] = useState('');
  const [libraryTab, setLibraryTab] = useState<'drafts' | 'packages'>('drafts');
  const [packages, setPackages] = useState<Array<{
    packageId: string;
    taskId: string;
    taskVersion: number;
    title: string;
    category: string;
    difficulty: string;
    status: string;
    fileCount: number;
    createdAt: string;
  }>>([]);
  const [selectedPackageId, setSelectedPackageId] = useState('');
  const [selectedPackageDetail, setSelectedPackageDetail] = useState<{
    packageId: string;
    title: string;
    category: string;
    difficulty: string;
    files: Array<{ path: string; size: number; content: string }>;
  } | null>(null);
  const [selectedPackageFile, setSelectedPackageFile] = useState('');
  const [packageFileQuery, setPackageFileQuery] = useState('');
  const [packageExpandedPaths, setPackageExpandedPaths] = useState<Set<string>>(new Set());
  const [finalizing, setFinalizing] = useState(false);

  useEffect(() => {
    if (projectsError) {
      setError(projectsError);
    }
  }, [projectsError]);
  useEffect(() => {
    const url = projectId ? `${apiUrl}/projects/${projectId}/tasks` : `${apiUrl}/tasks`;
    request<SavedTask[]>(url).then(setTasks)
      .catch(reason => setError(reason instanceof Error ? reason.message : 'Could not load tasks.'));
  }, [projectId]);
  const loadPackages = () => {
    request<typeof packages>(`${apiUrl}/harbor-packages`)
      .then(items => {
        setPackages(items);
        if (items.length && !selectedPackageId) {
          setSelectedPackageId(items[0].packageId);
        }
      })
      .catch(reason => setError(reason instanceof Error ? reason.message : 'Could not load Harbor packages.'));
  };
  useEffect(() => {
    loadPackages();
  }, []);
  useEffect(() => {
    if (libraryTab === 'packages') {
      loadPackages();
    }
  }, [libraryTab]);
  useEffect(() => {
    if (libraryTab !== 'packages' || !selectedPackageId) {
      setSelectedPackageDetail(null);
      return;
    }
    request<NonNullable<typeof selectedPackageDetail>>(`${apiUrl}/harbor-packages/${selectedPackageId}`)
      .then(detail => {
        setSelectedPackageDetail(detail);
        const initialPath = detail.files[0]?.path ?? '';
        setSelectedPackageFile(initialPath);
        setPackageFileQuery('');
        const initialExpanded = new Set<string>();
        const parts = initialPath.split('/').filter(Boolean);
        let prefix = '';
        for (let i = 0; i < parts.length - 1; i += 1) {
          prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
          initialExpanded.add(prefix);
        }
        setPackageExpandedPaths(initialExpanded);
      })
      .catch(reason => setError(reason instanceof Error ? reason.message : 'Could not load package files.'));
  }, [libraryTab, selectedPackageId]);

  const packageFileTree = useMemo(
    () => buildFileTree((selectedPackageDetail?.files ?? []).map(file => ({ path: file.path, type: 'file' }))),
    [selectedPackageDetail],
  );
  const filteredPackageFileTree = useMemo(
    () => filterFileTree(packageFileTree, packageFileQuery.trim().toLowerCase()),
    [packageFileTree, packageFileQuery],
  );
  const selectedPackageTreeNode = findFileTreeNode(packageFileTree, selectedPackageFile);
  const togglePackageDirectory = (path: string) => {
    setPackageExpandedPaths(current => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };
  useEffect(() => {
    if (!taskId) {
      setTask(null);
      setVersions([]);
      setReferenceSolutions([]);
      setSelectedReferenceId('');
      setReferenceFeedback('');
      setReviewNote('');
      return;
    }
    Promise.all([
      request<SavedTask>(`${apiUrl}/tasks/${taskId}`),
      request<Array<{ id: string; version: number; content: Record<string, any>; createdAt: string }>>(`${apiUrl}/tasks/${taskId}/versions`),
      request<ReferenceSolution[]>(`${apiUrl}/tasks/${taskId}/references`),
    ]).then(([loaded, history, references]) => {
      setTask(loaded);
      setVersions(history);
      setReferenceSolutions(references);
      setSelectedReferenceId(references[0]?.id ?? '');
      setReviewNote(references[0]?.reviewNote ?? '');
      setTitle(loaded.title);
      setDescription(loaded.description);
      setRequirements(loaded.requirements.join('\n'));
      setAcceptanceCriteria(loaded.acceptanceCriteria.join('\n'));
      setConstraints(loaded.constraints.join('\n'));
      setError('');
    }).catch(reason => setError(reason instanceof Error ? reason.message : 'Could not load task details.'));
  }, [taskId]);

  const isReferencePolling = referenceSolutions.some(item =>
    item.status === 'queued'
    || item.status === 'running'
    || item.validation.execution_runs?.some(run => run.status === 'queued' || run.status === 'running'),
  );

  useEffect(() => {
    if (!taskId || !isReferencePolling) return;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      request<ReferenceSolution[]>(`${apiUrl}/tasks/${taskId}/references`)
        .then(setReferenceSolutions)
        .catch(reason => setError(reason instanceof Error ? reason.message : 'Could not refresh reference generation.'))
        .finally(() => { inFlight = false; });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [taskId, isReferencePolling]);

  const selectedReference = referenceSolutions.find(item => item.id === selectedReferenceId) ?? referenceSolutions[0];
  const workspaceApplied = selectedReference?.validation.apply_status === 'applied';
  const activeValidationRun = selectedReference?.validation.execution_runs?.find(
    run => run.status === 'queued' || run.status === 'running',
  );
  const latestValidationRun = selectedReference?.validation.execution_runs?.[0];
  const harborValidation = selectedReference?.validation.harbor_validation;
  const activeHarborValidationRun = harborValidation?.runs?.find(
    run => run.status === 'queued' || run.status === 'running',
  );
  const latestHarborValidationRun = harborValidation?.runs?.[0];
  const harborValidationPassed = harborValidation?.latest_status === 'passed';
  const existingValidationPassed = Boolean(
    workspaceApplied
    && selectedReference?.validation.execution_mode === 'automatic_container'
    && selectedReference?.validation.build === 'passed'
    && selectedReference?.validation.tests === 'passed',
  );

  useEffect(() => {
    if (!selectedReference || !activeHarborValidationRun) return;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      request<ReferenceSolution>(`${apiUrl}/references/${selectedReference.id}/validation/harbor`)
        .then((updated) => {
          setReferenceSolutions(current => current.map(item => item.id === updated.id ? updated : item));
        })
        .catch(() => undefined)
        .finally(() => { inFlight = false; });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [selectedReference?.id, activeHarborValidationRun?.run_id]);

  useEffect(() => {
    if (!selectedReference?.id || !activeValidationRun) {
      return;
    }
    let active = true;
    let timer: number | undefined;
    const pollLogs = async () => {
      try {
        const res = await request<{ logs?: string }>(`${apiUrl}/references/${selectedReference.id}/validation/logs`);
        if (!active) return;
        if (typeof res.logs === 'string') {
          setReferenceValidationLogs(res.logs);
        }
      } catch {
        // Ignore transient log polling errors while container starts.
      }
      if (active) {
        timer = window.setTimeout(pollLogs, 1500);
      }
    };
    void pollLogs();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [selectedReference?.id, activeValidationRun?.run_id, activeValidationRun?.status]);

  useEffect(() => {
    if (!selectedReference || selectedReference.status === 'queued' || selectedReference.status === 'running') {
      setSelectedArtifacts(null);
      return;
    }
    let active = true;
    request<ReferenceArtifactsData>(`${apiUrl}/references/${selectedReference.id}/artifacts`)
      .then((data) => {
        if (active) setSelectedArtifacts(data);
      })
      .catch(() => {
        if (active) {
          setSelectedArtifacts({
            id: selectedReference.id,
            status: selectedReference.status,
            errorMessage: selectedReference.errorMessage,
            targetFiles: selectedReference.targetFiles,
            modifications: selectedReference.modifications,
            fileChanges: selectedReference.fileChanges,
            solveScript: selectedReference.solveScript,
            validation: selectedReference.validation,
          });
        }
      });
    return () => { active = false; };
  }, [selectedReference?.id, selectedReference?.status]);

  const saveChanges = async () => {
    if (!task) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const updated = await request<SavedTask>(`${apiUrl}/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title,
          description,
          requirements: requirements.split(/\r?\n/).map(item => item.trim()).filter(Boolean),
          acceptanceCriteria: acceptanceCriteria.split(/\r?\n/).map(item => item.trim()).filter(Boolean),
          constraints: constraints.split(/\r?\n/).map(item => item.trim()).filter(Boolean),
        }),
      });
      setTask(updated);
      const history = await request<typeof versions>(`${apiUrl}/tasks/${task.id}/versions`);
      setVersions(history);
      setNotice(`Saved task version ${updated.currentVersion}.`);
      setTasks(current => current.map(item => item.id === updated.id ? updated : item));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save task changes.');
    } finally {
      setSaving(false);
    }
  };
  const generateReference = async () => {
    if (!task) return;
    setReferenceBusy(true);
    setError('');
    try {
      const generated = await request<ReferenceSolution>(`${apiUrl}/tasks/${task.id}/references/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reviewerFeedback: referenceFeedback.trim() || undefined }),
      });
      setSelectedReferenceId(generated.id);
      setReferenceSolutions(current => [generated, ...current.filter(item => item.id !== generated.id)]);
      setReviewNote(generated.reviewNote ?? '');
      setReferenceFeedback('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not queue reference generation.');
    } finally {
      setReferenceBusy(false);
    }
  };
  const applyReference = async () => {
    if (!selectedReference) return;
    setReferenceBusy(true);
    setError('');
    setNotice('');
    try {
      const updated = await request<ReferenceSolution>(`${apiUrl}/references/${selectedReference.id}/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      setReferenceSolutions(current => current.map(item => item.id === updated.id ? updated : item));
      setNotice('Patches and generated test files were applied to an isolated copy of the pinned snapshot.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not apply reference patches.');
    } finally {
      setReferenceBusy(false);
    }
  };
  const executeReferenceValidation = async () => {
    if (!selectedReference) return;
    setReferenceBusy(true);
    setError('');
    setNotice('');
    try {
      const updated = await request<ReferenceSolution>(`${apiUrl}/references/${selectedReference.id}/validation/execute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      setReferenceSolutions(current => current.map(item => item.id === updated.id ? updated : item));
      setNotice('Build and test execution was queued in the isolated validation environment.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not queue automatic build and test execution.');
    } finally {
      setReferenceBusy(false);
    }
  };
  const executeHarborValidation = async () => {
    if (!selectedReference) return;
    setReferenceBusy(true);
    setError('');
    setNotice('');
    try {
      const updated = await request<ReferenceSolution>(`${apiUrl}/references/${selectedReference.id}/validation/harbor`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      setReferenceSolutions(current => current.map(item => item.id === updated.id ? updated : item));
      setNotice('Harbor oracle validation was started in a fresh Harbor container.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start Harbor oracle validation.');
    } finally {
      setReferenceBusy(false);
    }
  };
  const reviewReference = async (action: 'approve' | 'request_changes' | 'reject') => {
    if (!selectedReference) return;
    setReferenceBusy(true);
    setError('');
    try {
      const updated = await request<ReferenceSolution>(`${apiUrl}/references/${selectedReference.id}/review`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, note: reviewNote }),
      });
      setReferenceSolutions(current => current.map(item => item.id === updated.id ? updated : item));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save reference review.');
    } finally {
      setReferenceBusy(false);
    }
  };

  const finalizeTaskPackage = async () => {
    if (!task || !selectedReference || selectedReference.status !== 'approved') return;
    setFinalizing(true);
    setError('');
    setNotice('');
    try {
      const pkg = await request<{ packageId: string }>(`${apiUrl}/tasks/${task.id}/finalize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ referenceId: selectedReference.id }),
      });
      setTasks(current => current.map(item => (item.id === task.id ? { ...item, status: 'finalized' } : item)));
      setTask(current => (current ? { ...current, status: 'finalized' } : current));
      setSelectedPackageId(pkg.packageId);
      setLibraryTab('packages');
      loadPackages();
      setNotice(`Harbor package "${pkg.packageId}" created and stored in the Harbor volume.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not finalize Harbor package.');
    } finally {
      setFinalizing(false);
    }
  };

  const draftTasks = tasks.filter(item => item.status !== 'finalized');

  return <div className="page task-library-page">
    <PageHeader eyebrow="Task workbench" title={libraryTab === 'packages' ? 'Harbor packages' : task ? 'Task review' : 'Task library'} action={<button className="primary-button" onClick={() => navigate('/tasks/new')}><Sparkles size={15} /> New task</button>} />
    {error && <div className="inline-notice error" role="alert">{error}</div>}
    {notice && <div className="inline-notice" role="status">{notice}</div>}
    <div className="filter-bar" style={{ marginBottom: 12 }}>
      <div className="filter-pills" role="tablist" aria-label="Task library view">
        <button
          type="button"
          role="tab"
          aria-selected={libraryTab === 'drafts'}
          className={`pill-button ${libraryTab === 'drafts' ? 'active' : ''}`}
          onClick={() => setLibraryTab('drafts')}
        >
          Drafts ({draftTasks.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={libraryTab === 'packages'}
          className={`pill-button ${libraryTab === 'packages' ? 'active' : ''}`}
          onClick={() => setLibraryTab('packages')}
        >
          <Boxes size={14} style={{ verticalAlign: 'text-bottom', marginRight: 5 }} />
          Packages ({packages.length})
        </button>
      </div>
    </div>

    {libraryTab === 'packages' ? (
      <div className="task-library-layout packages-layout">
        <section className="panel task-list-panel">
          <div className="panel-head"><div><span className="eyebrow">Finalized Harbor Packages</span><h2>{packages.length} package{packages.length === 1 ? '' : 's'}</h2></div></div>
          <div className="task-list-search">
            <Search size={14} />
            <input
              type="search"
              aria-label="Search finalized packages"
              placeholder="Search packages…"
              value={packageQuery}
              onChange={event => setPackageQuery(event.target.value)}
            />
          </div>
          <div className="task-list-scroll">
            {(() => {
              const q = packageQuery.trim().toLowerCase();
              const visiblePackages = q
                ? packages.filter(pkg =>
                    pkg.title.toLowerCase().includes(q) ||
                    pkg.packageId.toLowerCase().includes(q) ||
                    (pkg.category ?? '').toLowerCase().includes(q),
                  )
                : packages;
              if (!packages.length) {
                return (
                  <div className="empty-state compact">
                    No finalized Harbor packages yet. Approve a reference solution in Drafts and click Finalize task.
                  </div>
                );
              }
              if (!visiblePackages.length) {
                return <div className="empty-state compact">No packages match "{packageQuery}".</div>;
              }
              return visiblePackages.map(pkg => (
                <button
                  type="button"
                  key={pkg.packageId}
                  className={`task-library-row ${selectedPackageId === pkg.packageId ? 'selected' : ''}`}
                  onClick={() => setSelectedPackageId(pkg.packageId)}
                >
                  <span>
                    <b>{pkg.title}</b>
                    <small>{pkg.packageId} · {(pkg.category ?? 'feature').replaceAll('_', ' ')}</small>
                    <small>{pkg.fileCount} Harbor files</small>
                  </span>
                  <span className="task-row-meta">
                    <span className="status green">finalized</span>
                    <small>v{pkg.taskVersion}</small>
                  </span>
                </button>
              ));
            })()}
          </div>
        </section>
        <section className="panel task-detail-panel">
          {!selectedPackageDetail ? (
            <div className="empty-state"><Boxes size={22} /><h2>Select a package</h2><p>Click a finalized Harbor package on the left to inspect its files.</p></div>
          ) : (
            <>
              <div className="panel-head">
                <div>
                  <span className="eyebrow">Harbor Package · {selectedPackageDetail.packageId}</span>
                  <h2>{selectedPackageDetail.title}</h2>
                </div>
                <div className="panel-actions" style={{ alignItems: 'center', marginLeft: 'auto', flexShrink: 0 }}>
                  <span className="status green">finalized</span>
                  <a
                    className="icon-button"
                    href={`${apiUrl}/harbor-packages/${encodeURIComponent(selectedPackageDetail.packageId)}/download`}
                    download={`${selectedPackageDetail.packageId}.zip`}
                    title="Download ZIP"
                    aria-label="Download ZIP"
                    style={{ textDecoration: 'none' }}
                  >
                    <Download size={16} />
                  </a>
                </div>
              </div>
              <div className="package-files-browser">
                {selectedPackageDetail.files.length ? (
                  <div className="file-explorer-layout">
                    <section className="panel file-tree-panel">
                      <div className="panel-head">
                        <div><span className="eyebrow">Package structure</span><h2>Package files</h2></div>
                        <span>{selectedPackageDetail.files.length.toLocaleString()} {selectedPackageDetail.files.length === 1 ? 'file' : 'files'}</span>
                      </div>
                      <div className="file-tree-search">
                        <input
                          type="search"
                          aria-label="Search package files"
                          placeholder="Filter files and folders"
                          value={packageFileQuery}
                          onChange={event => setPackageFileQuery(event.target.value)}
                        />
                      </div>
                      <div className="file-tree-list" role="tree" aria-label="Package file structure">
                        {filteredPackageFileTree.length
                          ? <FileTreeRows nodes={filteredPackageFileTree} depth={0} query={packageFileQuery.trim()} expandedPaths={packageExpandedPaths} selectedPath={selectedPackageFile} onToggle={togglePackageDirectory} onSelect={node => setSelectedPackageFile(node.path)} />
                          : <div className="empty-state compact">No files match this search.</div>}
                      </div>
                    </section>
                    <section className="panel file-detail-panel">
                      <div className="panel-head">
                        <div><span className="eyebrow">Package item</span><h2>{selectedPackageTreeNode?.name ?? 'Select a file or folder'}</h2></div>
                        <span className="status gray">{selectedPackageTreeNode?.type === 'directory' ? 'Directory' : selectedPackageTreeNode ? 'File' : 'Overview'}</span>
                      </div>
                      <div className="analysis-card-body">
                        {selectedPackageTreeNode ? <>
                          <code className="file-detail-path">{selectedPackageTreeNode.path}</code>
                          {selectedPackageTreeNode.type === 'directory'
                            ? <p>{countTreeFiles(selectedPackageTreeNode)} {countTreeFiles(selectedPackageTreeNode) === 1 ? 'file is' : 'files are'} listed under this folder in this Harbor package.</p>
                            : (() => {
                              const activeFile = selectedPackageDetail.files.find(f => f.path === selectedPackageTreeNode.path);
                              if (!activeFile) return <p>File contents unavailable.</p>;
                              return <>
                                <p>{activeFile.size.toLocaleString()} bytes</p>
                                <h3>File contents</h3>
                                <pre className="file-content-code"><code>{activeFile.content.replace(/\r\n/g, '\n')}</code></pre>
                              </>;
                            })()}
                        </> : <p>Select a folder or file to inspect its contents.</p>}
                      </div>
                    </section>
                  </div>
                ) : (
                  <div className="empty-state compact">No files in package.</div>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    ) : (
    <>
    <div className="task-library-layout">
      <section className="panel task-list-panel">
        <div className="panel-head"><div><span className="eyebrow">Saved task drafts</span><h2>{draftTasks.length} draft{draftTasks.length === 1 ? '' : 's'}</h2></div></div>
        <div className="task-list-search">
          <Search size={14} />
          <input
            type="search"
            aria-label="Search saved task drafts"
            placeholder="Search drafts…"
            value={draftQuery}
            onChange={event => setDraftQuery(event.target.value)}
          />
        </div>
        <div className="task-list-scroll">
          {(() => {
            const q = draftQuery.trim().toLowerCase();
            const visibleDrafts = q
              ? draftTasks.filter(item => {
                  const projectName = projects.find(project => project.id === item.projectId)?.name ?? '';
                  const commits = (item.baselineManifest ?? []).map(base => base.commitSha).join(' ');
                  return (
                    item.title.toLowerCase().includes(q) ||
                    projectName.toLowerCase().includes(q) ||
                    (item.category ?? '').toLowerCase().includes(q) ||
                    commits.toLowerCase().includes(q)
                  );
                })
              : draftTasks;
            if (!draftTasks.length) {
              return <div className="empty-state compact">No draft tasks. Generate a new task or inspect finalized items in the Packages tab.</div>;
            }
            if (!visibleDrafts.length) {
              return <div className="empty-state compact">No drafts match "{draftQuery}".</div>;
            }
            return visibleDrafts.map(item => <button type="button" className={`task-library-row ${task?.id === item.id ? 'selected' : ''}`} key={item.id} onClick={() => navigate(`/tasks/${item.id}`)}>
              <span><b>{item.title}</b><small>{(item as any).projectName ?? projects.find(project => project.id === item.projectId)?.name ?? 'Project'}{(item as any).repositoryNames?.length ? ` · ${(item as any).repositoryNames.join(', ')}` : ''} · {(item.category ?? 'feature').replaceAll('_', ' ')}</small><small>{(item.baselineManifest ?? []).map(base => base.commitSha.slice(0, 10)).join(', ')}</small></span>
              <span className="task-row-meta"><span className={`status ${item.status === 'draft' ? 'amber' : 'gray'}`}>{item.status}</span><small>v{item.currentVersion}</small></span>
            </button>);
          })()}
        </div>
      </section>
      <section className="panel task-detail-panel">
        {!task ? <div className="empty-state"><ClipboardList size={22} /><h2>Select a task to review</h2><p>Saved task specifications and pinned baselines appear here.</p></div> : <>
          <div className="panel-head"><div><span className="eyebrow">Draft · v{task.currentVersion}</span><h2>{task.title}</h2></div><span className="status amber">{task.status}</span></div>
          <div className="task-detail-editor">
            <label>Title<input value={title} onChange={event => setTitle(event.target.value)} maxLength={160} /></label>
            <label>Description<textarea value={description} onChange={event => setDescription(event.target.value)} rows={4} /></label>
            <div className="field-grid"><label>Requirements<textarea value={requirements} onChange={event => setRequirements(event.target.value)} rows={5} /></label><label>Acceptance criteria<textarea value={acceptanceCriteria} onChange={event => setAcceptanceCriteria(event.target.value)} rows={5} /></label></div>
            <label>Constraints<textarea value={constraints} onChange={event => setConstraints(event.target.value)} rows={3} /></label>
            <div className="task-detail-section"><h3>Affected modules</h3><div className="task-module-tags">{task.affectedModules.map(module => <span className="analysis-tag" key={module}>{module}</span>)}</div></div>
            <div className="task-detail-section"><h3>Commit-pinned baseline</h3><div className="task-baseline-list">{task.baselineManifest.map(base => <div key={base.snapshotId}><code>{base.commitSha}</code><small>Snapshot {base.snapshotId} · analysis {base.analysisId}</small></div>)}</div></div>
            <div className="task-form-actions"><button className="primary-button" disabled={saving} onClick={saveChanges}>{saving ? 'Saving…' : `Save as version ${(task.currentVersion ?? 1) + 1}`}</button></div>
          </div>
        </>}
      </section>
    </div>
    {task && <section className="panel reference-workspace">
      <div className="panel-head"><div><span className="eyebrow">Reference implementation</span><h2>Generate and review a solution</h2></div>
        <button className="primary-button" disabled={referenceBusy || !task.generationId} onClick={generateReference}>
          {referenceBusy ? 'Working…' : 'Generate reference'}
        </button>
      </div>
      <p className="reference-disclaimer">
        Uses the same OpenRouter, Antigravity, or Ollama provider as the task generation and the task’s pinned snapshot.
        Patches are applied to a separate copy of the pinned snapshot. Build and test commands run only after you start them, inside a constrained container.
      </p>
      <label className="reference-feedback">Generation feedback (optional)
        <textarea value={referenceFeedback} maxLength={2000} onChange={event => setReferenceFeedback(event.target.value)} placeholder="Use this to guide a revised reference after requesting changes." />
      </label>
      {referenceSolutions.length > 0 && <div className="reference-history">
        <label>Reference version
          <select value={selectedReference?.id ?? ''} onChange={event => {
            setSelectedReferenceId(event.target.value);
            setReviewNote(referenceSolutions.find(item => item.id === event.target.value)?.reviewNote ?? '');
          }}>
            {referenceSolutions.map(item => <option key={item.id} value={item.id}>v{item.version} · {item.status} · {item.provider}{item.model ? ` · ${item.model}` : ''}</option>)}
          </select>
        </label>
      </div>}
      {!selectedReference && <div className="empty-state compact">No reference generated yet. Generate one to create a file-by-file plan, patch, and public test files.</div>}
      {selectedReference && <>
        <div className="reference-status-row">
          <span className={`status ${selectedReference.status === 'approved' ? 'green' : selectedReference.status === 'failed' || selectedReference.status === 'rejected' ? 'amber' : 'gray'}`}>{(selectedReference.status ?? 'unknown').replaceAll('_', ' ')}</span>
          <span>Task v{selectedReference.taskVersion} · {selectedReference.provider}{selectedReference.model ? ` · ${selectedReference.model}` : ''} · {new Date(selectedReference.createdAt).toLocaleString()}</span>
        </div>
        {selectedReference.errorMessage && <div className="inline-notice error" role="alert">{selectedReference.errorMessage}</div>}
        <p className="form-hint">
          Pinned snapshot patch check: {selectedReference.validation.patch_preflight === 'passed'
            ? 'passed before review'
            : selectedReference.validation.patch_preflight === 'failed'
              ? 'failed during generation'
              : selectedReference.validation.patch_preflight === 'not_run'
                ? 'not run yet'
                : 'not recorded for this reference version'}
        </p>
        {selectedReference.status === 'queued' || selectedReference.status === 'running'
          ? <p className="form-hint reference-disclaimer">Reference generation is running in the background. This panel refreshes automatically.</p>
          : <>
            <ReferenceSolutionViewer
              artifacts={selectedArtifacts ?? {
                id: selectedReference.id,
                status: selectedReference.status,
                errorMessage: selectedReference.errorMessage,
                targetFiles: selectedReference.targetFiles,
                modifications: selectedReference.modifications,
                fileChanges: selectedReference.fileChanges,
                solveScript: selectedReference.solveScript,
                validation: selectedReference.validation,
              }}
            />
            {selectedReference.status !== 'failed' && <>
            <details className="reference-artifact" open>
              <summary>Implementation plan ({selectedReference.implementationPlan?.length ?? 0} files)</summary>
              {selectedReference.implementationPlan?.map((item, index) => <article className="reference-plan-item" key={`${item.repository_id}-${item.file_path}-${index}`}>
                <h3><small>Repository {item.repository_id}</small> <code>{item.file_path}</code> <span className="status gray">{item.action}</span></h3>
                <p>{item.rationale}</p>
                <ol>{item.steps.map((step, stepIndex) => <li key={stepIndex}>{step}</li>)}</ol>
              </article>)}
            </details>
            <details className="reference-artifact">
              <summary>Proposed code patches ({selectedReference.patches?.length ?? 0} repositories)</summary>
              {selectedReference.patches?.map((patch, index) => <article className="reference-test-item" key={`${patch.repository_id}-${index}`}>
                <h3><code>Repository {patch.repository_id}</code></h3>
                <pre>{patch.patch_diff}</pre>
              </article>)}
            </details>
            <details className="reference-artifact">
              <summary>Generated public tests ({selectedReference.tests?.length ?? 0} files)</summary>
              {selectedReference.tests?.map((test, index) => <article className="reference-test-item" key={`${test.repository_id}-${test.file_path}-${index}`}>
                <h3><small>Repository {test.repository_id}</small> <code>{test.file_path}</code> <span className="status gray">{test.test_type}</span></h3>
                <p>{test.purpose}</p>
                <pre>{test.content}</pre>
              </article>)}
            </details>
            <section className="reference-apply">
              <h3>Apply and validate in a review workspace</h3>
              <p>
                Apply checks the diff against the pinned snapshot and writes changes to a separate copy. The original snapshot stays unchanged.
                Review the detected commands before starting automatic execution; setup and commands run in disposable containers.
              </p>
              <div className="task-form-actions">
                <button className="secondary-button" disabled={referenceBusy || selectedReference.status !== 'pending_review' || workspaceApplied} onClick={applyReference}>
                  {referenceBusy ? 'Applying…' : workspaceApplied ? 'Patches applied' : 'Apply patches to review workspace'}
                </button>
                {workspaceApplied && <a className="secondary-button" href={`${apiUrl}/references/${selectedReference.id}/workspace/archive`}>
                  Download workspace (.tar.gz)
                </a>}
                {workspaceApplied && <a className="secondary-button" href={`/ide/reference/${selectedReference.id}`} target="_blank" rel="noopener noreferrer">
                  <Code2 size={14} /> Open IDE
                </a>}
              </div>
              {selectedReference.validation.apply_error && <div className="inline-notice error" role="alert">{selectedReference.validation.apply_error}</div>}
              {workspaceApplied && selectedReference.validation.workspace?.repositories?.map(repository => <div className="reference-command-list" key={repository.repository_id}>
                <b>{repository.repository_name}</b>
                <code>Folder: {repository.directory}</code>
                <span>Build: {repository.build_commands.length ? repository.build_commands.join(' · ') : 'No build script detected'}</span>
                <span>Tests: {repository.test_commands.length ? repository.test_commands.join(' · ') : 'No test script detected'}</span>
              </div>)}
              {workspaceApplied && <p className="form-hint">
                Execution uses a read-only container filesystem with a writable temporary workspace, no credentials, and network disabled for build/test commands. Dependency installation can use network only when enabled in backend configuration.
              </p>}
            </section>
            <section className="reference-validation">
              <h3>Automatic build and test validation</h3>
              <p>{workspaceApplied
                ? 'ForgeBench prepares detected dependencies, then records each setup/build/test command, exit code, duration, and bounded output.'
                : 'Apply the patches to an isolated review workspace before running build and test commands.'}</p>
              <div className="reference-validation-summary">
                <span>Build: <b>{selectedReference.validation.build ?? 'not_run'}</b></span>
                <span>Tests: <b>{selectedReference.validation.tests ?? 'not_run'}</b></span>
                <button className="secondary-button" disabled={referenceBusy || selectedReference.status !== 'pending_review' || !workspaceApplied || Boolean(activeValidationRun)} onClick={executeReferenceValidation}>
                  {activeValidationRun ? 'Validation running…' : latestValidationRun ? 'Run build and tests again' : 'Run build and tests'}
                </button>
              </div>
              {activeValidationRun && (
                <section className="reference-command-evidence" style={{ marginTop: '10px', padding: '10px', border: '1px solid #e5e9f0', borderRadius: '7px' }}>
                  <h4>Live execution logs · {activeValidationRun.status}</h4>
                  <pre>{referenceValidationLogs || 'Waiting for container output…'}</pre>
                </section>
              )}
              {latestValidationRun && <div className="reference-execution-evidence">
                <div className="reference-execution-heading">
                  <b>Run {latestValidationRun.status}</b>
                  <span>{latestValidationRun.requested_at ? new Date(latestValidationRun.requested_at).toLocaleString() : ''}</span>
                  {latestValidationRun.environment?.image && <code>{latestValidationRun.environment.image}</code>}
                  {latestValidationRun.environment?.network_policy && <span>Dependency network: {latestValidationRun.environment.network_policy}</span>}
                </div>
                {latestValidationRun.error && <div className="inline-notice error" role="alert">{latestValidationRun.error}</div>}
                {latestValidationRun.repositories?.map((repository: Record<string, any>) => <details className="reference-repository-evidence" key={repository.repository_id} open>
                  <summary>{repository.repository_id} · {repository.status} · {repository.environment?.node_version ?? ''} {repository.environment?.python_version ?? ''}</summary>
                  {(['setup', 'build', 'tests'] as const).map(phase => {
                    const commands = (repository[phase] ?? []) as Array<Record<string, any>>;
                    return <section className="reference-command-evidence" key={phase}>
                      <h4>{phase} · {phase === 'setup' ? repository.setup_status : phase === 'build' ? repository.build_status : repository.test_status}</h4>
                      {commands.length === 0 && <p>No {phase === 'setup' ? 'environment setup' : `${phase} command`} detected.</p>}
                      {commands.map((command, index) => <details key={`${phase}-${index}`}>
                        <summary>
                          <span className={`status ${command.status === 'passed' ? 'green' : command.status === 'failed' ? 'amber' : 'gray'}`}>{command.status}</span>
                          <code>{(command.command ?? []).join(' ')}</code>
                          <span>exit {command.exit_code ?? '—'} · {command.duration_ms ?? 0} ms{command.timed_out ? ' · timed out' : ''}</span>
                        </summary>
                        {command.error && <p>{command.error}</p>}
                        {command.stdout && <pre>{command.stdout}{command.stdout_truncated ? '\n… earlier output omitted' : ''}</pre>}
                        {command.stderr && <pre>{command.stderr}{command.stderr_truncated ? '\n… earlier output omitted' : ''}</pre>}
                      </details>)}
                    </section>;
                  })}
                </details>)}
                <RemoteTestCasesByFeature
                  endpoint={`${apiUrl}/references/${selectedReference.id}/test-cases`}
                  refreshKey={`${selectedReference.id}:${selectedReference.validation.tests ?? ''}:${latestValidationRun.status ?? ''}`}
                />
              </div>}
            </section>
            <section className="reference-validation">
              <h3>Harbor oracle validation</h3>
              <p>Stages a Harbor task package from the baseline snapshot, applies <code>solve.sh</code> with the Harbor <code>oracle</code> agent, and runs build/test verification inside Harbor&apos;s Docker environment.</p>
              <div className="reference-validation-summary">
                <span>Harbor status: <b>{harborValidation?.latest_status ?? 'not_run'}</b></span>
                {latestHarborValidationRun?.reward !== null && latestHarborValidationRun?.reward !== undefined && (
                  <span>Reward: <b>{latestHarborValidationRun.reward}</b></span>
                )}
                <button
                  className="secondary-button"
                  disabled={referenceBusy || selectedReference.status !== 'pending_review' || Boolean(activeHarborValidationRun)}
                  onClick={executeHarborValidation}
                >
                  {activeHarborValidationRun
                    ? 'Harbor validation running…'
                    : latestHarborValidationRun
                      ? 'Run Harbor validation again'
                      : 'Validate with Harbor'}
                </button>
              </div>
              {latestHarborValidationRun && <div className="reference-execution-evidence">
                <div className="reference-execution-heading">
                  <b>Harbor {latestHarborValidationRun.status}</b>
                  <span>{latestHarborValidationRun.requested_at ? new Date(latestHarborValidationRun.requested_at).toLocaleString() : ''}</span>
                  <code>{latestHarborValidationRun.job_id}</code>
                  <span>Agent: {latestHarborValidationRun.agent}</span>
                </div>
                {latestHarborValidationRun.error && <div className="inline-notice error" role="alert">{latestHarborValidationRun.error}</div>}
                {Boolean(latestHarborValidationRun.build_commands?.length || latestHarborValidationRun.test_commands?.length) && (
                  <div className="reference-command-list">
                    {latestHarborValidationRun.build_commands?.length ? (
                      <span>Build: {latestHarborValidationRun.build_commands.join(' · ')}</span>
                    ) : null}
                    {latestHarborValidationRun.test_commands?.length ? (
                      <span>Tests: {latestHarborValidationRun.test_commands.join(' · ')}</span>
                    ) : null}
                  </div>
                )}
                {latestHarborValidationRun.oracle_log && <details>
                  <summary>Oracle solve.sh output</summary>
                  <pre>{latestHarborValidationRun.oracle_log}</pre>
                </details>}
                {latestHarborValidationRun.verifier_stdout && <details open={latestHarborValidationRun.status === 'failed'}>
                  <summary>Verifier stdout</summary>
                  <pre>{latestHarborValidationRun.verifier_stdout}</pre>
                </details>}
                {latestHarborValidationRun.verifier_stderr && <details open={latestHarborValidationRun.status === 'failed'}>
                  <summary>Verifier stderr</summary>
                  <pre>{latestHarborValidationRun.verifier_stderr}</pre>
                </details>}
                {latestHarborValidationRun.runner_log && <details>
                  <summary>Harbor runner log</summary>
                  <pre>{latestHarborValidationRun.runner_log}</pre>
                </details>}
              </div>}
            </section>
            <section className="reference-review">
              <h3>Human review</h3>
              <label>Review note<textarea value={reviewNote} maxLength={2000} onChange={event => setReviewNote(event.target.value)} placeholder="Explain requested changes or the approval decision." /></label>
              <div className="task-form-actions">
                <button className="secondary-button" disabled={referenceBusy || selectedReference.status !== 'pending_review'} onClick={() => reviewReference('request_changes')}>Request changes</button>
                <button className="secondary-button" disabled={referenceBusy || selectedReference.status !== 'pending_review'} onClick={() => reviewReference('reject')}>Reject</button>
                <button className="primary-button" disabled={referenceBusy || selectedReference.status !== 'pending_review' || (!existingValidationPassed && !harborValidationPassed)} onClick={() => reviewReference('approve')}>Approve reference</button>
                {selectedReference.status === 'approved' && (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={finalizing}
                    onClick={finalizeTaskPackage}
                  >
                    <CheckCircle2 size={15} />
                    {finalizing ? 'Finalizing…' : 'Finalize task'}
                  </button>
                )}
              </div>
              <p className="form-hint">After requesting changes, click Generate reference again to create a revised reference.</p>
              {selectedReference.reviewNote && <p className="form-hint">Latest review note: {selectedReference.reviewNote}</p>}
            </section>
          </>}
          </>}
      </>}
    </section>}
    </>
    )}
  </div>;
}

function BenchmarksPage() {
  type Agent = {
    id: string;
    name: string;
    provider: string;
    modelName: string;
    adapterType: string;
    status: string;
  };
  type SavedTask = {
    id: string;
    title: string;
    status: string;
    projectId?: string;
    projectName?: string | null;
    repositoryNames?: string[];
  };
  type BenchmarkAssignment = {
    id: string;
    status: string;
    referenceId: string;
    agent: Agent;
    executions: Array<{
      id: string;
      status: string;
      adapterType: string;
      startedAt: string | null;
      completedAt: string | null;
      errorMessage: string | null;
      executionLog?: string | null;
      metadata: Record<string, any>;
      submissions: Array<{
        id: string;
        status: string;
        patchValid: boolean;
        metadata: Record<string, any>;
        evaluations: Array<{
          id: string;
          status: string;
          totalScore: number | null;
          metrics: Record<string, any>;
          testResults: Array<Record<string, any>>;
          errorMessage: string | null;
        }>;
      }>;
    }>;
  };
  type Benchmark = {
    taskId: string;
    taskVersion: number;
    assignments: BenchmarkAssignment[];
  };

  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') === 'harbor' ? 'harbor' : 'benchmark';
  const setActiveTab = (tab: 'benchmark' | 'harbor') => {
    setSearchParams(tab === 'harbor' ? { tab: 'harbor' } : {});
  };
  const { projects, projectId } = useProject();
  const [tasks, setTasks] = useState<SavedTask[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [taskId, setTaskId] = useState('');
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [benchmark, setBenchmark] = useState<Benchmark | null>(null);
  const [harborPackages, setHarborPackages] = useState<HarborPackageItem[]>([]);
  const [harborRuns, setHarborRuns] = useState<HarborRunEntry[]>([]);
  const [selectedHarborAgentIds, setSelectedHarborAgentIds] = useState<string[]>([]);
  const [selectedHarborPackageIds, setSelectedHarborPackageIds] = useState<string[]>([]);
  const [harborBusy, setHarborBusy] = useState(false);
  const [liveExecutionLogs, setLiveExecutionLogs] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const tasksUrl = projectId ? `${apiUrl}/projects/${projectId}/tasks` : `${apiUrl}/tasks`;
    Promise.all([
      request<SavedTask[]>(tasksUrl).catch(() => []),
      request<Agent[]>(`${apiUrl}/agents`).catch(() => []),
      request<HarborPackageItem[]>(`${apiUrl}/harbor-packages`).catch(() => []),
      request<HarborRunEntry[]>(`${apiUrl}/harbor/runs`).catch(() => []),
    ]).then(([taskItems, agentItems, pkgItems, runItems]) => {
      setTasks(taskItems);
      setTaskId(current => (current && taskItems.some(item => item.id === current) ? current : ''));
      setAgents(agentItems);
      setHarborPackages(pkgItems);
      setHarborRuns(runItems);
      setSelectedHarborAgentIds(prev => (prev.length ? prev : agentItems.filter(a => a.status === 'ready').map(a => a.id)));
      setSelectedHarborPackageIds(prev => (prev.length ? prev : pkgItems.map(p => p.packageId)));
    });
  }, [projectId]);

  useEffect(() => {
    if (!harborRuns.some(r => r.status === 'running' || r.status === 'queued')) return;
    const timer = window.setInterval(() => {
      request<HarborRunEntry[]>(`${apiUrl}/harbor/runs`)
        .then(setHarborRuns)
        .catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [harborRuns]);

  useEffect(() => {
    if (!taskId) {
      setBenchmark(null);
      setLiveExecutionLogs({});
      return;
    }
    setLiveExecutionLogs({});
    request<Benchmark>(`${apiUrl}/tasks/${taskId}/benchmark`)
      .then(setBenchmark)
      .catch(reason => setError(reason instanceof Error ? reason.message : 'Could not load benchmark.'));
  }, [taskId]);

  useEffect(() => {
    if (!taskId) return;
    if (!benchmark?.assignments?.some(assignment =>
      assignment.executions?.some(execution => {
        const evaluation = execution.submissions?.[0]?.evaluations?.[0];
        return execution.status === 'queued'
          || execution.status === 'running'
          || evaluation?.status === 'queued'
          || evaluation?.status === 'running';
      }))) return;
    const timer = window.setInterval(() => {
      request<Benchmark>(`${apiUrl}/tasks/${taskId}/benchmark`)
        .then(setBenchmark)
        .catch(reason => setError(reason instanceof Error ? reason.message : 'Could not refresh benchmark.'));
    }, 3000);
    return () => window.clearInterval(timer);
  }, [taskId, benchmark]);

  useEffect(() => {
    const activeIds = (benchmark?.assignments ?? [])
      .map(assignment => assignment.executions?.[0])
      .filter((execution): execution is NonNullable<typeof execution> =>
        Boolean(execution && (execution.status === 'queued' || execution.status === 'running')),
      )
      .map(execution => execution.id);
    if (activeIds.length === 0) return;
    let cancelled = false;
    const pollLogs = () => {
      Promise.all(
        activeIds.map(id =>
          request<{ executionId: string; logs: string }>(`${apiUrl}/executions/${id}/logs`)
            .then(payload => ({ id, logs: payload.logs || '' }))
            .catch(() => null),
        ),
      ).then(results => {
        if (cancelled) return;
        setLiveExecutionLogs(previous => {
          const next = { ...previous };
          for (const item of results) {
            if (item && item.logs) {
              next[item.id] = item.logs;
            }
          }
          return next;
        });
      });
    };
    pollLogs();
    const timer = window.setInterval(pollLogs, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [benchmark]);

  const executeAgents = async () => {
    if (!taskId || selectedAgentIds.length === 0) {
      setError('Select a task and at least one agent.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await request(`${apiUrl}/tasks/${taskId}/agents/execute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentIds: selectedAgentIds }),
      });
      const updated = await request<Benchmark>(`${apiUrl}/tasks/${taskId}/benchmark`);
      setBenchmark(updated);
      setNotice(
        selectedAgentIds.length === 1
          ? '1 isolated agent execution was queued.'
          : `${selectedAgentIds.length} isolated agent executions were queued.`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start agent benchmark.');
    } finally {
      setBusy(false);
    }
  };

  const executeHarbor = async () => {
    if (selectedHarborAgentIds.length === 0 || selectedHarborPackageIds.length === 0) {
      setError('Select at least one agent and one Harbor package.');
      return;
    }
    setHarborBusy(true);
    setError('');
    setNotice('');
    try {
      const started = await request<HarborRunEntry[]>(`${apiUrl}/harbor/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agentIds: selectedHarborAgentIds,
          packageIds: selectedHarborPackageIds,
        }),
      });
      setHarborRuns(prev => [...(Array.isArray(started) ? started : []), ...prev]);
      setNotice(
        started.length === 1
          ? `Started Harbor evaluation for "${started[0]?.agentName ?? 'selected agent'}".`
          : `Started Harbor evaluation across ${started.length} agent(s).`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start Harbor evaluation.');
    } finally {
      setHarborBusy(false);
    }
  };

  const readyAgents = agents.filter(agent => agent.status === 'ready');
  const agentOptions = readyAgents.map(agent => ({
    value: agent.id,
    label: agent.name,
    sublabel: agent.modelName,
  }));
  const harborPackageOptions = harborPackages.map(pkg => ({
    value: pkg.packageId,
    label: pkg.title,
    sublabel: pkg.packageId,
  }));

  return <div className="page">
    <PageHeader
      eyebrow="Agent benchmarking"
      title="Execute and compare coding agents"
    />
    {error && <div className="inline-notice error" role="alert">{error}</div>}
    {notice && <div className="inline-notice" role="status">{notice}</div>}

    <div className="filter-bar" style={{ marginBottom: 12 }}>
      <div className="filter-pills" role="tablist" aria-label="Benchmark execution mode">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'benchmark'}
          className={`pill-button ${activeTab === 'benchmark' ? 'active' : ''}`}
          onClick={() => setActiveTab('benchmark')}
        >
          Task Benchmark (Validation Runner)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'harbor'}
          className={`pill-button ${activeTab === 'harbor' ? 'active' : ''}`}
          onClick={() => setActiveTab('harbor')}
        >
          <Boxes size={14} style={{ verticalAlign: 'text-bottom', marginRight: 5 }} />
          Harbor Evaluation ({harborRuns.length})
        </button>
      </div>
    </div>

    {activeTab === 'harbor' ? (
      <>
        <section className="panel benchmark-controls">
          <div className="field-grid">
            <MultiSelectDropdown
              label="Harbor packages"
              options={harborPackageOptions}
              selectedValues={selectedHarborPackageIds}
              onChange={setSelectedHarborPackageIds}
              allOptionLabel={`All Finalized Packages (${harborPackages.length})`}
              placeholder="Select packages"
              pluralNoun="packages"
            />
            <MultiSelectDropdown
              label="Agents"
              options={agentOptions}
              selectedValues={selectedHarborAgentIds}
              onChange={setSelectedHarborAgentIds}
              allOptionLabel={`All Ready Agents (${readyAgents.length})`}
              placeholder="Select agents"
              pluralNoun="agents"
            />
          </div>
          <div className="task-form-actions">
            <button
              className="primary-button"
              disabled={selectedHarborAgentIds.length === 0 || selectedHarborPackageIds.length === 0 || harborBusy}
              onClick={executeHarbor}
            >
              {harborBusy ? 'Starting…' : 'Run Harbor evaluation'}
            </button>
          </div>
        </section>

        {!harborRuns.length && (
          <div className="empty-state compact">
            Select agents and finalized Harbor packages to execute and compare Harbor runs.
          </div>
        )}

        {harborRuns.map(run => {
          const canOpenIde = run.status !== 'queued' && run.status !== 'running';
          const statusClass = run.status === 'passed'
            ? 'green'
            : run.status === 'failed'
              ? 'red'
              : run.status === 'running' || run.status === 'queued'
                ? 'amber'
                : 'gray';
          return (
            <section
              className="panel benchmark-agent-card"
              key={run.id}
              onClick={() => navigate(`/benchmarks/harbor-runs/${encodeURIComponent(run.jobId)}`)}
              style={{ cursor: 'pointer' }}
            >
              <div className="panel-head">
                <div>
                  <span className="eyebrow">{run.provider} · {run.harborAgent}</span>
                  <h2>{run.agentName}</h2>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {canOpenIde ? (
                    <a
                      className="secondary-button"
                      href={`/ide/harbor/${encodeURIComponent(run.jobId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={event => event.stopPropagation()}
                    >
                      <Code2 size={14} /> Open in IDE
                    </a>
                  ) : (
                    <button
                      type="button"
                      className="secondary-button"
                      disabled
                      title="Available once Harbor run completes"
                      onClick={event => event.stopPropagation()}
                    >
                      <Code2 size={14} /> Open in IDE
                    </button>
                  )}
                  <span className={`status ${statusClass}`}>{run.status}</span>
                </div>
              </div>
              <div className="benchmark-score-grid">
                <div><span>Score</span><strong>{run.score}</strong><small>%</small></div>
                <div><span>Tasks passed</span><strong>{run.passedTasks}</strong><small>/ {run.totalTasks}</small></div>
                <div><span>Duration</span><strong>{run.durationSeconds ? `${Math.round(run.durationSeconds)}s` : '—'}</strong><small>runtime</small></div>
                <div><span>Model</span><strong style={{ fontSize: 13 }}>{run.modelName || '—'}</strong><small>agent model</small></div>
                <div><span>Package</span><strong style={{ fontSize: 13 }}>{run.taskTitle || run.packageId || '—'}</strong><small>{new Date(run.startedAt).toLocaleString()}</small></div>
              </div>
              {run.error && <div className="inline-notice error" role="alert">{run.error}</div>}
            </section>
          );
        })}
      </>
    ) : (
      <>

    <section className="panel benchmark-controls">
      <div className="field-grid">
        <label>Approved task
          <select value={taskId} onChange={event => setTaskId(event.target.value)}>
            <option value="">Select task</option>
            {tasks.map(task => {
              const projName = task.projectName || projects.find(p => p.id === task.projectId)?.name || '';
              const repoLabel = task.repositoryNames?.length ? task.repositoryNames.join(', ') : '';
              const prefix = [projName, repoLabel].filter(Boolean).join(' · ');
              return (
                <option value={task.id} key={task.id}>
                  {prefix ? `[${prefix}] ${task.title}` : task.title}
                </option>
              );
            })}
          </select>
        </label>
        <MultiSelectDropdown
          label="Agents"
          options={agentOptions}
          selectedValues={selectedAgentIds}
          onChange={setSelectedAgentIds}
          allOptionLabel={`All Ready Agents (${readyAgents.length})`}
          placeholder="Select agents"
          pluralNoun="agents"
        />
      </div>
      <div className="task-form-actions">
        <button
          className="primary-button"
          disabled={!taskId || selectedAgentIds.length === 0 || busy}
          onClick={executeAgents}
        >
          {busy ? 'Queueing…' : 'Execute agents'}
        </button>
      </div>
    </section>

    {!benchmark?.assignments?.length && <div className="empty-state compact">Select a task and execute configured agents to compare submissions.</div>}

    {benchmark?.assignments?.map(assignment => {
      const execution = assignment.executions?.[0];
      const submission = execution?.submissions?.[0];
      const evaluation = submission?.evaluations?.[0];
      const canOpenIde = Boolean(execution && execution.status !== 'queued' && execution.status !== 'running');
      return <section
        className="panel benchmark-agent-card"
        key={assignment.id}
        onClick={() => execution && navigate(`/benchmarks/executions/${execution.id}`)}
        style={execution ? { cursor: 'pointer' } : undefined}
      >
        <div className="panel-head">
          <div>
            <span className="eyebrow">{assignment.agent.provider} · {assignment.agent.adapterType}</span>
            <h2>{assignment.agent.name}</h2>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {execution && (
              canOpenIde ? (
                <a
                  className="secondary-button"
                  href={`/ide/execution/${execution.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={event => event.stopPropagation()}
                >
                  <Code2 size={14} /> Open in IDE
                </a>
              ) : (
                <button
                  type="button"
                  className="secondary-button"
                  disabled
                  title="Available once agent execution completes"
                  onClick={event => event.stopPropagation()}
                >
                  <Code2 size={14} /> Open in IDE
                </button>
              )
            )}
            <span className={`status ${execution?.status === 'submitted' && evaluation?.status === 'completed' ? 'green' : execution?.status === 'failed' || evaluation?.status === 'failed' ? 'red' : execution?.status === 'running' || execution?.status === 'queued' || evaluation?.status === 'running' || evaluation?.status === 'queued' ? 'amber' : 'gray'}`}>
              {execution?.status ?? assignment.status}
            </span>
          </div>
        </div>
        <div className="benchmark-score-grid">
          <div><span>Total score</span><strong>{evaluation?.totalScore ?? '—'}</strong><small>/ 100</small></div>
          <div><span>Patch validity</span><strong>{evaluation?.metrics?.patchValidity ?? '—'}</strong><small>/ 10</small></div>
          <div><span>Build</span><strong>{evaluation?.metrics?.buildTypeCheck ?? '—'}</strong><small>/ 10</small></div>
          <div><span>Public tests</span><strong>{evaluation?.metrics?.publicRegressionTests ?? '—'}</strong><small>/ 20</small></div>
          <div><span>Hidden tests</span><strong>{evaluation?.metrics?.hiddenTestCorrectness ?? '—'}</strong><small>/ 60</small></div>
        </div>
        {submission && execution?.status !== 'running' && execution?.status !== 'queued' && (
          <p className="form-hint">Submission: {submission.status} · patch {submission.patchValid ? 'valid' : 'invalid'}</p>
        )}
        {execution?.errorMessage && <div className="inline-notice error" role="alert">{execution.errorMessage}</div>}
        {evaluation?.errorMessage && <div className="inline-notice error" role="alert">{evaluation.errorMessage}</div>}
        {execution && <details className="benchmark-evidence" onClick={event => event.stopPropagation()}>
          <summary>
            Execution progress & results · {execution.status}
            {evaluation ? ` · evaluation ${evaluation.status}` : ''}
          </summary>
          <div className="reference-execution-evidence" style={{ padding: '10px' }}>
            <details className="reference-repository-evidence" open={execution.status === 'failed' || execution.status === 'running'}>
              <summary>
                Agent execution · {execution.status} · {assignment.agent.modelName}
              </summary>
              <section className="reference-command-evidence">
                <p style={{ color: '#667085', margin: 0 }}>
                  {execution.status === 'queued' && 'Queued for isolated Harbor execution…'}
                  {execution.status === 'running' && 'Running agent inside isolated Harbor container…'}
                  {execution.status === 'submitted' && 'Agent completed and produced a patch.'}
                  {execution.status === 'failed' && 'Agent execution failed before producing a valid submission.'}
                </p>
                {(execution.executionLog || liveExecutionLogs[execution.id]) && (
                  <pre>{execution.executionLog || liveExecutionLogs[execution.id]}</pre>
                )}
                {!execution.executionLog && !liveExecutionLogs[execution.id] && execution.status === 'running' && (
                  <pre>Waiting for container output…</pre>
                )}
              </section>
            </details>
            {evaluation && (evaluation.status === 'queued' || evaluation.status === 'running') && (!evaluation.testResults || evaluation.testResults.length === 0) && (
              <p className="form-hint" style={{ margin: 0 }}>
                Evaluation is {evaluation.status} — running setup, build, and tests in isolated container…
              </p>
            )}
            {evaluation?.testResults?.map((repository, index) => <details className="reference-repository-evidence" key={`${repository.repository_id}-${index}`} open>
              <summary>{String(repository.repository_id)} · {String(repository.status)} · {repository.environment?.node_version ?? ''} {repository.environment?.python_version ?? ''}</summary>
              {(['setup', 'build', 'tests'] as const).map(phase => {
                const commands = (repository[phase] ?? []) as Array<Record<string, any>>;
                const phaseStatus = phase === 'setup'
                  ? repository.setup_status
                  : phase === 'build'
                    ? repository.build_status
                    : repository.test_status;
                return <section className="reference-command-evidence" key={phase}>
                  <h4>{phase}{phaseStatus ? ` · ${phaseStatus}` : ''}</h4>
                  {commands.length === 0 && <p>No {phase === 'setup' ? 'environment setup' : `${phase} command`} detected.</p>}
                  {commands.map((command, commandIndex) => <details key={`${phase}-${commandIndex}`}>
                    <summary>
                      <span className={`status ${command.status === 'passed' ? 'green' : command.status === 'failed' ? 'red' : 'gray'}`}>{command.status}</span>
                      <code>{(command.command ?? []).join(' ')}</code>
                      <span>exit {command.exit_code ?? '—'} · {formatDurationMs(command.duration_ms ?? 0)}{command.timed_out ? ' · timed out' : ''}</span>
                    </summary>
                    {command.error && <p>{command.error}</p>}
                    {command.stdout && <pre>{command.stdout}{command.stdout_truncated ? '\n… earlier output omitted' : ''}</pre>}
                    {command.stderr && <pre>{command.stderr}{command.stderr_truncated ? '\n… earlier output omitted' : ''}</pre>}
                  </details>)}
                </section>;
              })}
            </details>)}
            {evaluation && (evaluation.status === 'completed' || evaluation.status === 'failed') && (
              <RemoteTestCasesByFeature
                endpoint={`${apiUrl}/evaluations/${evaluation.id}/test-cases`}
                refreshKey={`${evaluation.id}:${evaluation.status}`}
              />
            )}
          </div>
        </details>}
      </section>;
    })}
      </>
    )}
  </div>;
}

function LiveBrowserSplitPage() {
  const { analysisId } = useParams<{ analysisId: string }>();
  const [liveState, setLiveState] = useState<{
    available?: boolean;
    status?: string;
    current_path?: string;
    screenshot_b64?: string | null;
    cursor?: { x: number; y: number; label?: string; action?: string; page_path?: string; selector?: string } | null;
    viewport?: { width: number; height: number };
    cursor_trace?: Array<{ x: number; y: number; label?: string; action?: string; page_path?: string; selector?: string }>;
    crawled_pages?: Array<{ path: string; title?: string; interactive_count?: number }>;
    generated_test_preview?: string;
    frames?: Array<{
      index: number;
      page_path?: string;
      screenshot_b64: string;
      cursor?: { x: number; y: number; label?: string; action?: string; page_path?: string; selector?: string } | null;
      step_index?: number;
    }>;
  } | null>(null);
  const [replayIndex, setReplayIndex] = useState<number | null>(null);
  const [isReplaying, setIsReplaying] = useState(false);
  const [replaySpeed, setReplaySpeed] = useState<number>(1);
  const [showTestSidebar, setShowTestSidebar] = useState(true);

  useEffect(() => {
    if (!analysisId) return;
    let active = true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const data = await request<typeof liveState>(`${apiUrl}/analyses/${analysisId}/live-browser`);
        if (active && data) {
          setLiveState(data);
          if ((data.status === 'completed' || data.status === 'error') && timer !== undefined) {
            window.clearInterval(timer);
            timer = undefined;
          }
        }
      } catch {
        // Keep polling while service is busy
      }
    };
    void poll();
    timer = window.setInterval(() => {
      void poll();
    }, 150);
    return () => {
      active = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [analysisId]);

  const frames = liveState?.frames ?? [];
  const cursorTrace = liveState?.cursor_trace ?? [];
  const activeFrame = replayIndex !== null && frames[replayIndex] ? frames[replayIndex] : null;
  const displayedScreenshot = activeFrame?.screenshot_b64 ?? liveState?.screenshot_b64 ?? null;
  const displayedPath = activeFrame?.page_path ?? liveState?.current_path ?? '/';
  const activeStepIndex = activeFrame?.step_index ?? -1;

  useEffect(() => {
    if (!isReplaying || frames.length === 0) return;
    const intervalMs = Math.max(120, Math.round(700 / replaySpeed));
    const timer = window.setInterval(() => {
      setReplayIndex((prev) => {
        const next = prev === null ? 0 : prev + 1;
        if (next >= frames.length) {
          setIsReplaying(false);
          return frames.length - 1;
        }
        return next;
      });
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [isReplaying, frames.length, replaySpeed]);

  const toggleReplay = () => {
    if (frames.length === 0) return;
    if (isReplaying) {
      setIsReplaying(false);
      return;
    }
    if (replayIndex === null || replayIndex >= frames.length - 1) {
      setReplayIndex(0);
    }
    setIsReplaying(true);
  };

  const seekToStep = (origIdx: number) => {
    const matchIdx = frames.findIndex((f) => f.step_index === origIdx);
    if (matchIdx >= 0) {
      setIsReplaying(false);
      setReplayIndex(matchIdx);
    }
  };

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', background: '#0b1120', color: '#f8fafc', fontFamily: 'Inter, system-ui, sans-serif' }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 20px', borderBottom: '1px solid #1e293b', background: '#0f172a' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <strong style={{ fontSize: '15px' }}>Playwright Headless Chromium & Test Generator</strong>
          <span style={{ fontSize: '12px', padding: '2px 10px', borderRadius: '9999px', background: replayIndex !== null ? '#1e3a8a' : liveState?.status === 'completed' ? '#065f46' : '#1e293b', color: '#e2e8f0', border: '1px solid #334155' }}>
            {replayIndex !== null ? (isReplaying ? 'replaying' : 'paused') : (liveState?.status ?? 'connecting')}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', fontSize: '12px', color: '#94a3b8' }}>
          <span>
            Route: <code style={{ color: '#38bdf8' }}>{displayedPath}</code> · {cursorTrace.length} cursor events{frames.length > 0 ? ` · ${frames.length} frames` : ''}
          </span>
          <button
            type="button"
            onClick={() => setShowTestSidebar((prev) => !prev)}
            style={{
              padding: '5px 10px',
              borderRadius: '6px',
              border: '1px solid #334155',
              background: showTestSidebar ? '#1e293b' : '#0284c7',
              color: '#f8fafc',
              fontSize: '12px',
              fontWeight: 600,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            {showTestSidebar ? 'Hide Test Sidebar' : 'Show Test Sidebar'}
          </button>
        </div>
      </header>

      <div style={{ flex: 1, display: 'grid', gridTemplateColumns: showTestSidebar ? 'minmax(0, 1fr) minmax(0, 1fr)' : 'minmax(0, 1fr)', minHeight: 0 }}>
        <section style={{ display: 'flex', flexDirection: 'column', borderRight: showTestSidebar ? '1px solid #1e293b' : 'none', minHeight: 0, minWidth: 0 }}>
          <div style={{ padding: '8px 14px', background: '#111827', borderBottom: '1px solid #1e293b', fontSize: '12px', color: '#94a3b8', display: 'flex', justifyContent: 'space-between' }}>
            <span>Chromium Viewport (1280×800)</span>
            <span>http://127.0.0.1{displayedPath}</span>
          </div>
          {frames.length > 0 && (
            <div style={{ padding: '8px 14px', background: '#0f172a', borderBottom: '1px solid #1e293b', display: 'flex', alignItems: 'center', gap: '10px', fontSize: '12px' }}>
              <button
                type="button"
                onClick={toggleReplay}
                style={{ padding: '4px 10px', borderRadius: '6px', border: '1px solid #334155', background: isReplaying ? '#b45309' : '#0284c7', color: '#fff', fontWeight: 600, cursor: 'pointer' }}
              >
                {isReplaying ? '⏸ Pause' : replayIndex !== null && replayIndex >= frames.length - 1 ? '↺ Replay' : '▶ Replay'}
              </button>
              <button
                type="button"
                onClick={() => { setIsReplaying(false); setReplayIndex((prev) => Math.max(0, (prev ?? frames.length - 1) - 1)); }}
                disabled={replayIndex === 0}
                style={{ padding: '4px 8px', borderRadius: '6px', border: '1px solid #334155', background: '#1e293b', color: '#e2e8f0', cursor: 'pointer' }}
                title="Previous frame"
              >
                ◀
              </button>
              <button
                type="button"
                onClick={() => { setIsReplaying(false); setReplayIndex((prev) => Math.min(frames.length - 1, (prev ?? 0) + 1)); }}
                disabled={replayIndex !== null && replayIndex >= frames.length - 1}
                style={{ padding: '4px 8px', borderRadius: '6px', border: '1px solid #334155', background: '#1e293b', color: '#e2e8f0', cursor: 'pointer' }}
                title="Next frame"
              >
                ▶
              </button>
              <input
                type="range"
                min={0}
                max={frames.length - 1}
                value={replayIndex ?? frames.length - 1}
                onChange={(e) => { setIsReplaying(false); setReplayIndex(Number(e.target.value)); }}
                aria-label="Replay frame scrubber"
                style={{ flex: 1, accentColor: '#38bdf8', cursor: 'pointer' }}
              />
              <span style={{ color: '#cbd5e1', minWidth: '72px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                {(replayIndex ?? frames.length - 1) + 1} / {frames.length}
              </span>
              <select
                value={replaySpeed}
                onChange={(e) => setReplaySpeed(Number(e.target.value))}
                aria-label="Replay speed"
                style={{ padding: '3px 6px', borderRadius: '6px', border: '1px solid #334155', background: '#1e293b', color: '#e2e8f0', fontSize: '12px' }}
              >
                <option value={0.5}>0.5x</option>
                <option value={1}>1x</option>
                <option value={2}>2x</option>
              </select>
              {replayIndex !== null && liveState?.status !== 'completed' && liveState?.status !== 'error' && (
                <button
                  type="button"
                  onClick={() => { setIsReplaying(false); setReplayIndex(null); }}
                  style={{ padding: '4px 8px', borderRadius: '6px', border: '1px solid #0ea5e9', background: 'transparent', color: '#38bdf8', fontWeight: 600, cursor: 'pointer' }}
                >
                  Live
                </button>
              )}
            </div>
          )}
          <div style={{ position: 'relative', flex: 1, background: '#020617', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', minHeight: 0 }}>
            {displayedScreenshot ? (
              <img
                src={`data:image/jpeg;base64,${displayedScreenshot}`}
                alt="Live headless Chromium viewport"
                style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
              />
            ) : (
              <div style={{ color: '#94a3b8', fontSize: '14px', textAlign: 'center', padding: '24px' }}>
                {liveState?.available === false
                  ? 'No replay frames in memory for this analysis. Re-run repository analysis to capture frames.'
                  : liveState?.status === 'building'
                    ? 'Building FE bundle in isolated workspace before launching Chromium…'
                    : 'Waiting for headless Chromium frames…'}
              </div>
            )}
          </div>
        </section>

        {showTestSidebar && (
        <section style={{ display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, background: '#0b1120' }}>
          <div style={{ padding: '8px 14px', background: '#111827', borderBottom: '1px solid #1e293b', fontSize: '12px', color: '#94a3b8', display: 'flex', justifyContent: 'space-between' }}>
            <span>Generated Playwright Test (<code>e2e/fe-crawl.spec.ts</code>)</span>
            <span>{cursorTrace.length} steps</span>
          </div>
          <pre style={{ margin: 0, padding: '16px', flex: 1, overflow: 'auto', fontSize: '12.5px', lineHeight: 1.55, color: '#e2e8f0', borderBottom: '1px solid #1e293b', minHeight: 0 }}>
            <code>{liveState?.generated_test_preview || '// Waiting for DOM crawler to discover routes and interactive elements…'}</code>
          </pre>
          <div style={{ height: '220px', overflowY: 'auto', padding: '10px 14px', background: '#0f172a', fontSize: '12px', flexShrink: 0 }}>
            <div style={{ color: '#94a3b8', marginBottom: '6px', fontWeight: 600 }}>Cursor & Click Feed ({cursorTrace.length}) · Click any step to jump</div>
            {[...cursorTrace].reverse().map((step, revIdx) => {
              const origIdx = cursorTrace.length - 1 - revIdx;
              const isSelected = activeStepIndex === origIdx;
              const hasFrame = frames.some((f) => f.step_index === origIdx);
              return (
                <div
                  key={`${step.selector}-${origIdx}`}
                  onClick={() => hasFrame && seekToStep(origIdx)}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '4px 6px',
                    borderRadius: '4px',
                    borderBottom: '1px solid #1e293b',
                    background: isSelected ? 'rgba(56, 189, 248, 0.16)' : 'transparent',
                    color: step.action === 'click' ? '#fbbf24' : '#cbd5e1',
                    cursor: hasFrame ? 'pointer' : 'default',
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{step.action === 'click' ? '🖱️' : '→'} {step.label || step.selector}</span>
                  <code style={{ color: '#64748b', flexShrink: 0 }}>{step.page_path ?? '/'} ({step.x}, {step.y})</code>
                </div>
              );
            })}
          </div>
        </section>
        )}
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ProjectProvider apiUrl={apiUrl}>
      <Routes>
        <Route path="/analysis/:analysisId/live" element={<LiveBrowserSplitPage />} />
        <Route path="/ide/analysis/:analysisId" element={<IdePage apiUrl={apiUrl} mode="analysis" />} />
        <Route path="/ide/reference/:referenceId" element={<IdePage apiUrl={apiUrl} mode="reference" />} />
        <Route path="/ide/execution/:executionId" element={<IdePage apiUrl={apiUrl} mode="execution" />} />
        <Route path="/ide/harbor/:jobId" element={<IdePage apiUrl={apiUrl} mode="harbor" />} />
        <Route path="*" element={<Shell />} />
      </Routes>
    </ProjectProvider>
  );
}
