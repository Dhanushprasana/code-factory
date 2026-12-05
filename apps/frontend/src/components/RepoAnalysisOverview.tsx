import { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Code2,
  Copy,
  Database,
  FileCode2,
  FlaskConical,
  FolderGit2,
  Layers,
  Package,
  Route,
  Sparkles,
  Terminal,
} from 'lucide-react';
import type { ReactNode } from 'react';

export type OverviewFeatureArea = {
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

type DependencyItem = {
  ecosystem: string;
  name: string;
  version?: string;
};

type RepoAnalysisOverviewProps = {
  summary: Record<string, any>;
  report: Record<string, any>;
  repositoryProfile: Record<string, any> | null;
  nicheDetails: Record<string, any> | null;
  aiRepositoryOverview: string;
  featureAreas: OverviewFeatureArea[];
  activeExistingFeatures: Array<Record<string, any>>;
  features: any[];
  dependencies: DependencyItem[];
  apiRoutes: any[];
  databaseEntities: any[];
  testFiles: string[];
  renderInlineMarkdown: (text: string) => ReactNode;
  onSwitchTab: (tab: 'overview' | 'existing_features' | 'structure' | 'tests' | 'modules') => void;
  onOpenFile: (filePath: string) => void;
  onOpenModule: (moduleId: string) => void;
};

const LANGUAGE_COLORS = [
  '#4f46e5',
  '#0d9488',
  '#f59e0b',
  '#ec4899',
  '#3b82f6',
  '#8b5cf6',
  '#10b981',
  '#64748b',
];

function CopyCommandPill({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard?.writeText(command).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  };

  return (
    <button
      type="button"
      className={`overview-cmd-pill ${copied ? 'copied' : ''}`}
      onClick={handleCopy}
      title="Copy command"
    >
      <code>{command}</code>
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
}

export function RepoAnalysisOverview({
  summary,
  report,
  repositoryProfile,
  nicheDetails,
  aiRepositoryOverview,
  featureAreas,
  activeExistingFeatures,
  features,
  dependencies,
  apiRoutes,
  databaseEntities,
  testFiles,
  renderInlineMarkdown,
  onSwitchTab,
  onOpenFile,
  onOpenModule,
}: RepoAnalysisOverviewProps) {
  const [depQuery, setDepQuery] = useState('');
  const [depEcosystem, setDepEcosystem] = useState('all');
  const [interfaceTab, setInterfaceTab] = useState<'routes' | 'entities'>(
    apiRoutes.length > 0 || databaseEntities.length === 0 ? 'routes' : 'entities',
  );

  const fileStats = (report?.file_statistics ?? {}) as Record<string, any>;
  const totalFiles = Number(summary.file_count ?? fileStats.files_discovered ?? 0);
  const analyzedSourceFiles = Number(
    summary.analyzed_source_file_count ?? fileStats.source_files_analyzed ?? 0,
  );
  const symbolCount = Array.isArray(report?.symbols) ? report.symbols.length : 0;
  const totalRoutes = Number(summary.api_route_count ?? apiRoutes.length);
  const totalEntities = Number(summary.database_entity_count ?? databaseEntities.length);
  const sourceModules = useMemo(
    () => featureAreas.filter(area => !area.documented),
    [featureAreas],
  );
  const topModules = useMemo(
    () => [...sourceModules]
      .sort((a, b) => (b.fileCount + b.routeCount * 2 + b.entityCount * 2) - (a.fileCount + a.routeCount * 2 + a.entityCount * 2))
      .slice(0, 6),
    [sourceModules],
  );

  const languageBreakdown = useMemo(() => {
    const counts = (summary.language_file_counts ?? {}) as Record<string, number>;
    const languages = Array.isArray(summary.language) ? summary.language : Object.keys(counts);
    const entries = languages
      .map((lang: string, index: number) => ({
        name: lang,
        count: Number(counts[lang] ?? 0),
        color: LANGUAGE_COLORS[index % LANGUAGE_COLORS.length],
      }))
      .filter(item => item.count > 0 || languages.length > 0)
      .sort((a, b) => b.count - a.count);
    const total = entries.reduce((sum, item) => sum + item.count, 0);
    return entries.map(item => ({
      ...item,
      pct: total > 0 ? Math.round((item.count / total) * 100) : 0,
    }));
  }, [summary]);

  const ecosystems = useMemo(
    () => Array.from(new Set(dependencies.map(dep => dep.ecosystem))),
    [dependencies],
  );

  const filteredDependencies = useMemo(() => {
    const q = depQuery.trim().toLowerCase();
    return dependencies.filter(dep => {
      if (depEcosystem !== 'all' && dep.ecosystem !== depEcosystem) return false;
      if (!q) return true;
      return `${dep.name} ${dep.version ?? ''} ${dep.ecosystem}`.toLowerCase().includes(q);
    });
  }, [dependencies, depQuery, depEcosystem]);

  const entryPoints: string[] = Array.isArray(summary.entry_points) ? summary.entry_points : [];
  const frameworks: string[] = Array.isArray(summary.frameworks) ? summary.frameworks : [];
  const databases: string[] = Array.isArray(summary.database) ? summary.database : [];
  const orms: string[] = Array.isArray(summary.orm) ? summary.orm : [];
  const packageManagers: string[] = Array.isArray(summary.package_managers) ? summary.package_managers : [];
  const buildCommands: string[] = Array.isArray(summary.build_commands) ? summary.build_commands : [];
  const testCommands: string[] = Array.isArray(summary.test_commands) ? summary.test_commands : [];
  const configFiles: string[] = Array.isArray(nicheDetails?.config_and_tooling)
    ? nicheDetails.config_and_tooling
    : [];
  const archPatterns: string[] = Array.isArray(nicheDetails?.architecture_patterns)
    ? nicheDetails.architecture_patterns
    : [];
  const keywords: string[] = Array.isArray(repositoryProfile?.keywords)
    ? repositoryProfile.keywords
    : [];
  const potentialAreas: string[] = Array.isArray(report?.potential_development_areas)
    ? report.potential_development_areas
    : [];

  const testRatio = analyzedSourceFiles > 0
    ? `${Math.round((testFiles.length / analyzedSourceFiles) * 100)}%`
    : null;

  const overviewDescription = aiRepositoryOverview
    || repositoryProfile?.about
    || (sourceModules.length
      ? `Repository organized into ${sourceModules.length} source ${sourceModules.length === 1 ? 'module' : 'modules'} across ${totalFiles.toLocaleString()} discovered files.`
      : 'Static snapshot summary of discovered files, stack, and interfaces.');

  return (
    <div id="analysis-panel-overview" role="tabpanel" aria-labelledby="analysis-tab-overview" className="overview-shell">
      {/* Executive Summary Card */}
      <section className="panel overview-hero-card">
        <div className="panel-head">
          <div>
            <h2>Repository overview</h2>
          </div>
          <div className="overview-hero-badges">
            {repositoryProfile?.repository_kind && (
              <span className="status indigo">{repositoryProfile.repository_kind}</span>
            )}
            {repositoryProfile?.primary_language && (
              <span className="status gray">{repositoryProfile.primary_language}</span>
            )}
            {repositoryProfile?.license && (
              <span className="status gray">{repositoryProfile.license}</span>
            )}
          </div>
        </div>
        <div className="analysis-card-body">
          <p className="analysis-summary-copy analysis-summary-markdown">
            {renderInlineMarkdown(overviewDescription)}
          </p>
          {(archPatterns.length > 0 || keywords.length > 0) && (
            <div className="tag-list">
              {archPatterns.map(pattern => (
                <span className="analysis-tag overview-tag-pattern" key={`pat-${pattern}`}>{pattern}</span>
              ))}
              {keywords.map(kw => (
                <span className="analysis-tag" key={`kw-${kw}`}>{kw}</span>
              ))}
            </div>
          )}
        </div>

        {/* Interactive KPI Strip */}
        <div className="overview-kpi-strip">
          <button
            type="button"
            className="overview-kpi-tile"
            onClick={() => onSwitchTab('structure')}
            title="Browse files in File structure"
          >
            <div className="overview-kpi-icon"><FileCode2 size={15} /></div>
            <div>
              <strong>{totalFiles.toLocaleString()}</strong>
              <span>Files ({analyzedSourceFiles.toLocaleString()} parsed · {symbolCount.toLocaleString()} symbols)</span>
            </div>
            <ArrowUpRight size={14} className="overview-kpi-arrow" />
          </button>

          <button
            type="button"
            className="overview-kpi-tile"
            onClick={() => onSwitchTab('modules')}
            title="Inspect dependency graph in Module map"
          >
            <div className="overview-kpi-icon"><Layers size={15} /></div>
            <div>
              <strong>{sourceModules.length || featureAreas.length}</strong>
              <span>{sourceModules.length ? 'Source modules' : 'Documented areas'}</span>
            </div>
            <ArrowUpRight size={14} className="overview-kpi-arrow" />
          </button>

          <button
            type="button"
            className="overview-kpi-tile"
            onClick={() => onSwitchTab('existing_features')}
            title="Browse detected capabilities"
          >
            <div className="overview-kpi-icon"><Sparkles size={15} /></div>
            <div>
              <strong>{activeExistingFeatures.length}</strong>
              <span>Detected features</span>
            </div>
            <ArrowUpRight size={14} className="overview-kpi-arrow" />
          </button>

          <button
            type="button"
            className="overview-kpi-tile"
            onClick={() => onSwitchTab('tests')}
            title="Inspect test files"
          >
            <div className="overview-kpi-icon"><FlaskConical size={15} /></div>
            <div>
              <strong>{testFiles.length}</strong>
              <span>Test files{testRatio ? ` (${testRatio} of src)` : ''}</span>
            </div>
            <ArrowUpRight size={14} className="overview-kpi-arrow" />
          </button>
        </div>
      </section>

      <div className="analysis-view-grid">
        {/* Language & Tech Stack */}
        <section className="panel analysis-card">
          <div className="panel-head">
            <div><h2>Tech stack &amp; tooling</h2></div>
            {packageManagers.length > 0 && (
              <span className="status gray">{packageManagers.join(' · ')}</span>
            )}
          </div>
          <div className="analysis-card-body">
            {languageBreakdown.length > 0 && (
              <div className="overview-lang-block">
                <div className="overview-lang-bar" role="img" aria-label="Language composition">
                  {languageBreakdown.filter(l => l.count > 0).map(lang => (
                    <span
                      key={lang.name}
                      style={{ width: `${Math.max(lang.pct, 3)}%`, backgroundColor: lang.color }}
                      title={`${lang.name}: ${lang.count} files (${lang.pct}%)`}
                    />
                  ))}
                </div>
                <div className="overview-lang-legend">
                  {languageBreakdown.map(lang => (
                    <span key={lang.name} className="overview-lang-item">
                      <i style={{ backgroundColor: lang.color }} />
                      <strong>{lang.name}</strong>
                      <span>{lang.count > 0 ? `${lang.count} (${lang.pct}%)` : 'detected'}</span>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {(frameworks.length > 0 || databases.length > 0 || orms.length > 0) && (
              <>
                <h3>Frameworks &amp; data layer</h3>
                <div className="tag-list">
                  {frameworks.map(item => (
                    <span className="analysis-tag overview-tag-framework" key={`fw-${item}`}>{item}</span>
                  ))}
                  {databases.map(item => (
                    <span className="analysis-tag overview-tag-data" key={`db-${item}`}>{item}</span>
                  ))}
                  {orms.map(item => (
                    <span className="analysis-tag overview-tag-data" key={`orm-${item}`}>{item}</span>
                  ))}
                </div>
              </>
            )}

            {(buildCommands.length > 0 || testCommands.length > 0) && (
              <div className="overview-commands-grid">
                {buildCommands.length > 0 && (
                  <div>
                    <h3><Terminal size={12} /> Build commands</h3>
                    <div className="overview-cmd-list">
                      {buildCommands.map(cmd => <CopyCommandPill key={`b-${cmd}`} command={cmd} />)}
                    </div>
                  </div>
                )}
                {testCommands.length > 0 && (
                  <div>
                    <h3><FlaskConical size={12} /> Test commands</h3>
                    <div className="overview-cmd-list">
                      {testCommands.map(cmd => <CopyCommandPill key={`t-${cmd}`} command={cmd} />)}
                    </div>
                  </div>
                )}
              </div>
            )}

            {configFiles.length > 0 && (
              <>
                <h3>Config &amp; CI files</h3>
                <div className="tag-list">
                  {configFiles.slice(0, 10).map(filePath => (
                    <button
                      type="button"
                      key={filePath}
                      className="analysis-tag overview-link-tag"
                      onClick={() => onOpenFile(filePath)}
                      title={`Open ${filePath} in File structure`}
                    >
                      <code>{filePath}</code>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </section>

        {/* Entry Points & Key Modules */}
        <section className="panel analysis-card">
          <div className="panel-head">
            <div><h2>Entry points &amp; key modules</h2></div>
            {sourceModules.length > 0 && (
              <button
                type="button"
                className="overview-head-link"
                onClick={() => onSwitchTab('modules')}
              >
                Open module map <ArrowUpRight size={13} />
              </button>
            )}
          </div>
          <div className="analysis-card-body">
            <h3>Entry points ({entryPoints.length})</h3>
            {entryPoints.length > 0 ? (
              <div className="tag-list">
                {entryPoints.map(ep => (
                  <button
                    type="button"
                    key={ep}
                    className="analysis-tag overview-link-tag"
                    onClick={() => onOpenFile(ep)}
                    title={`Inspect ${ep} in File structure`}
                  >
                    <Code2 size={11} />
                    <code>{ep}</code>
                  </button>
                ))}
              </div>
            ) : (
              <p className="analysis-hint" style={{ marginTop: 4 }}>No standard entry point files detected.</p>
            )}

            <h3>Largest source modules</h3>
            {topModules.length > 0 ? (
              <div className="overview-module-list">
                {topModules.map(mod => (
                  <button
                    type="button"
                    key={mod.id}
                    className="overview-module-row"
                    onClick={() => onOpenModule(mod.id)}
                  >
                    <div className="overview-module-info">
                      <FolderGit2 size={14} />
                      <div>
                        <strong>{mod.name}</strong>
                        <code>{mod.path}</code>
                      </div>
                    </div>
                    <div className="overview-module-counts">
                      <span>{mod.fileCount} files</span>
                      {mod.testFileCount > 0 && <span>{mod.testFileCount} tests</span>}
                      {mod.routeCount > 0 && <span>{mod.routeCount} routes</span>}
                      {mod.entityCount > 0 && <span>{mod.entityCount} entities</span>}
                    </div>
                  </button>
                ))}
              </div>
            ) : (
              <p className="analysis-hint" style={{ marginTop: 4 }}>No source module directories were grouped.</p>
            )}
          </div>
        </section>

        {/* Detected Interfaces (API Routes & Database Entities) */}
        <section className="panel analysis-card">
          <div className="panel-head">
            <div><h2>Detected interfaces</h2></div>
            <div className="overview-segmented">
              <button
                type="button"
                className={interfaceTab === 'routes' ? 'active' : ''}
                onClick={() => setInterfaceTab('routes')}
              >
                <Route size={12} /> API routes ({totalRoutes})
              </button>
              <button
                type="button"
                className={interfaceTab === 'entities' ? 'active' : ''}
                onClick={() => setInterfaceTab('entities')}
              >
                <Database size={12} /> DB entities ({totalEntities})
              </button>
            </div>
          </div>
          <div className="analysis-card-body">
            {interfaceTab === 'routes' ? (
              apiRoutes.length > 0 ? (
                <div className="overview-interface-list">
                  {apiRoutes.slice(0, 14).map((route: any, index: number) => (
                    <button
                      type="button"
                      className="overview-interface-row"
                      key={`${route.file_path}-${route.line}-${index}`}
                      onClick={() => route.file_path && onOpenFile(route.file_path)}
                      title={`Open ${route.file_path}`}
                    >
                      <span className={`overview-method-badge method-${String(route.method ?? 'GET').toLowerCase()}`}>
                        {route.method ?? 'ROUTE'}
                      </span>
                      <strong className="overview-interface-name">{route.path || '(dynamic path)'}</strong>
                      <code>{route.file_path}:{route.line}</code>
                    </button>
                  ))}
                  {totalRoutes > 14 && (
                    <p className="analysis-hint">Showing 14 of {totalRoutes} detected routes. Browse files for full details.</p>
                  )}
                </div>
              ) : (
                <div className="empty-state compact">No API route declarations were detected in this snapshot.</div>
              )
            ) : (
              databaseEntities.length > 0 ? (
                <div className="overview-interface-list">
                  {databaseEntities.slice(0, 14).map((entity: any, index: number) => (
                    <button
                      type="button"
                      className="overview-interface-row"
                      key={`${entity.file_path}-${entity.line}-${index}`}
                      onClick={() => entity.file_path && onOpenFile(entity.file_path)}
                      title={`Open ${entity.file_path}`}
                    >
                      <span className="overview-method-badge entity">MODEL</span>
                      <strong className="overview-interface-name">{entity.name}</strong>
                      <code>{entity.file_path}:{entity.line}</code>
                    </button>
                  ))}
                  {totalEntities > 14 && (
                    <p className="analysis-hint">Showing 14 of {totalEntities} detected entities.</p>
                  )}
                </div>
              ) : (
                <div className="empty-state compact">No database entity declarations were detected in this snapshot.</div>
              )
            )}
          </div>
        </section>

        {/* Capabilities & Observations */}
        <section className="panel analysis-card">
          <div className="panel-head">
            <div><h2>Capabilities &amp; notes</h2></div>
            {activeExistingFeatures.length > 0 && (
              <button
                type="button"
                className="overview-head-link"
                onClick={() => onSwitchTab('existing_features')}
              >
                All {activeExistingFeatures.length} features <ArrowUpRight size={13} />
              </button>
            )}
          </div>
          <div className="analysis-card-body">
            {activeExistingFeatures.length > 0 ? (
              <div className="overview-capability-list">
                {activeExistingFeatures.slice(0, 5).map((item, idx) => (
                  <div key={`${item.name ?? idx}`} className="overview-capability-item">
                    <div className="overview-capability-head">
                      <strong>{item.name}</strong>
                      {item.category && <span className="status gray">{item.category}</span>}
                    </div>
                    {(item.description || item.summary) && (
                      <p>{String(item.description || item.summary).slice(0, 160)}{String(item.description || item.summary).length > 160 ? '…' : ''}</p>
                    )}
                  </div>
                ))}
              </div>
            ) : features.length > 0 ? (
              <>
                <h3>Documented README sections</h3>
                <div className="tag-list">
                  {features.slice(0, 14).map((item: any, index: number) => (
                    <span className="analysis-tag" key={`${item.name ?? item}-${index}`}>{item.name ?? item}</span>
                  ))}
                </div>
              </>
            ) : (
              <p className="analysis-hint">No feature inventory or README sections were extracted.</p>
            )}

            {potentialAreas.length > 0 && (
              <div className="overview-notes-box">
                <strong>Analyzer observations</strong>
                <ul>
                  {potentialAreas.map((note, idx) => <li key={idx}>{note}</li>)}
                </ul>
              </div>
            )}
          </div>
        </section>

        {/* Dependencies */}
        <section className="panel analysis-card analysis-card-wide">
          <div className="panel-head">
            <div><h2><Package size={15} style={{ verticalAlign: '-2px', marginRight: 6 }} />Dependencies</h2></div>
            <div className="overview-dep-controls">
              {ecosystems.length > 1 && (
                <div className="overview-segmented">
                  <button
                    type="button"
                    className={depEcosystem === 'all' ? 'active' : ''}
                    onClick={() => setDepEcosystem('all')}
                  >
                    All ({dependencies.length})
                  </button>
                  {ecosystems.map(eco => (
                    <button
                      type="button"
                      key={eco}
                      className={depEcosystem === eco ? 'active' : ''}
                      onClick={() => setDepEcosystem(eco)}
                    >
                      {eco}
                    </button>
                  ))}
                </div>
              )}
              <input
                type="search"
                className="overview-dep-search"
                placeholder="Filter packages…"
                aria-label="Filter dependencies"
                value={depQuery}
                onChange={e => setDepQuery(e.target.value)}
              />
            </div>
          </div>
          <div className="analysis-table overview-dep-table">
            {filteredDependencies.length > 0 ? (
              filteredDependencies.map(item => (
                <div className="analysis-table-row" key={`${item.ecosystem}-${item.name}`}>
                  <strong>{item.name}</strong>
                  <code>{item.version || '—'}</code>
                  <span className="status gray">{item.ecosystem}</span>
                </div>
              ))
            ) : (
              <div className="empty-state compact">
                {dependencies.length ? 'No dependencies match this filter.' : 'No supported dependency manifests found.'}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
