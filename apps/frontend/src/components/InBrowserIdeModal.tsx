import { useEffect, useMemo, useState } from 'react';
import Editor, { DiffEditor } from '@monaco-editor/react';
import {
  ArrowLeft,
  Check,
  Code2,
  Columns2,
  Copy,
  Download,
  ExternalLink,
  GitCompare,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCcw,
  Rows2,
  Sun,
  Moon,
  WrapText,
  X,
} from 'lucide-react';
import {
  FileTreeRows,
  filterFileTree,
  getFilePreviewKind,
  type FileTreeNode,
} from './FileTreeHelpers';
import { CopyPathButton } from './CopyPathButton';

export type WorkspaceChange = {
  path: string;
  relativePath: string;
  repositoryId: string;
  repositoryName: string;
  status: 'added' | 'modified' | 'deleted';
};

type IdeTab = {
  path: string;
  name: string;
  loading: boolean;
  error: string;
  baselineContent?: string | null;
  originalContent: string | null;
  content: string | null;
  changeStatus?: 'added' | 'modified' | 'deleted';
  viewMode: 'code' | 'diff';
  binary: boolean;
  truncated: boolean;
  size: number;
};

function inferMonacoLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot) : '';
  const map: Record<string, string> = {
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.mts': 'typescript',
    '.cts': 'typescript',
    '.js': 'javascript',
    '.jsx': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.json': 'json',
    '.jsonc': 'json',
    '.py': 'python',
    '.md': 'markdown',
    '.mdx': 'markdown',
    '.css': 'css',
    '.scss': 'scss',
    '.less': 'less',
    '.html': 'html',
    '.htm': 'html',
    '.xml': 'xml',
    '.svg': 'xml',
    '.yml': 'yaml',
    '.yaml': 'yaml',
    '.sh': 'shell',
    '.bash': 'shell',
    '.zsh': 'shell',
    '.ps1': 'powershell',
    '.sql': 'sql',
    '.rs': 'rust',
    '.go': 'go',
    '.java': 'java',
    '.kt': 'kotlin',
    '.c': 'c',
    '.h': 'c',
    '.cpp': 'cpp',
    '.hpp': 'cpp',
    '.cs': 'csharp',
    '.rb': 'ruby',
    '.php': 'php',
    '.toml': 'ini',
    '.ini': 'ini',
    '.env': 'ini',
    '.graphql': 'graphql',
    '.gql': 'graphql',
  };
  return map[ext] ?? 'plaintext';
}

export function InBrowserIdeModal({
  apiUrl,
  analysisId,
  repoFullName,
  commitSha,
  githubUrl,
  fileTree,
  initialFilePath,
  fileEndpoint,
  rawFileEndpoint,
  diffEndpoint,
  changes,
  subtitleBadge,
  statusbarLabel,
  onClose,
  onBack,
  backLabel,
}: {
  apiUrl?: string;
  analysisId?: string;
  repoFullName: string;
  commitSha?: string;
  githubUrl?: string;
  fileTree: FileTreeNode[];
  initialFilePath?: string;
  fileEndpoint?: string;
  rawFileEndpoint?: string;
  diffEndpoint?: string;
  changes?: WorkspaceChange[];
  subtitleBadge?: string;
  statusbarLabel?: string;
  onClose?: () => void;
  onBack?: () => void;
  backLabel?: string;
}) {
  const hasChanges = Boolean(changes && changes.length > 0 && diffEndpoint);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarTab, setSidebarTab] = useState<'changes' | 'explorer'>(hasChanges ? 'changes' : 'explorer');
  const [fileQuery, setFileQuery] = useState('');
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set());
  const [tabs, setTabs] = useState<IdeTab[]>([]);
  const [activePath, setActivePath] = useState('');
  const [theme, setTheme] = useState<'vs-dark' | 'light'>('vs-dark');
  const [wordWrap, setWordWrap] = useState<'off' | 'on'>('off');
  const [diffSideBySide, setDiffSideBySide] = useState(true);
  const [copied, setCopied] = useState(false);

  const resolvedFileEndpoint = fileEndpoint ?? `${apiUrl}/analyses/${analysisId}/file`;
  const resolvedRawEndpoint = rawFileEndpoint ?? `${apiUrl}/analyses/${analysisId}/file/raw`;
  const badgeText = subtitleBadge ?? (commitSha ? commitSha.slice(0, 12) : 'workspace');
  const footerStatusText = statusbarLabel ?? (commitSha ? `Snapshot ${commitSha.slice(0, 8)} (local scratchpad)` : 'Workspace (local scratchpad)');

  const changesByPath = useMemo(
    () => new Map((changes ?? []).map(change => [change.path, change])),
    [changes],
  );

  const filteredChanges = useMemo(() => {
    const query = fileQuery.trim().toLowerCase();
    if (!query) return changes ?? [];
    return (changes ?? []).filter(
      change =>
        change.relativePath.toLowerCase().includes(query)
        || change.path.toLowerCase().includes(query)
        || change.repositoryName.toLowerCase().includes(query),
    );
  }, [changes, fileQuery]);

  const filteredTree = useMemo(
    () => filterFileTree(fileTree, fileQuery.trim().toLowerCase()),
    [fileTree, fileQuery],
  );

  const openFile = (filePath: string, preferDiff?: boolean) => {
    const change = changesByPath.get(filePath);
    const shouldOpenDiff = Boolean(diffEndpoint && (preferDiff ?? Boolean(change)));
    setActivePath(filePath);

    const existing = tabs.find(tab => tab.path === filePath);
    if (existing) {
      if (preferDiff !== undefined && existing.baselineContent !== undefined) {
        setTabs(current =>
          current.map(tab =>
            tab.path === filePath
              ? { ...tab, viewMode: preferDiff ? 'diff' : 'code' }
              : tab,
          ),
        );
      }
      return;
    }

    const name = filePath.split('/').pop() ?? filePath;
    setTabs(current => {
      if (current.some(tab => tab.path === filePath)) {
        return current;
      }
      return [
        ...current,
        {
          path: filePath,
          name,
          loading: true,
          error: '',
          baselineContent: undefined,
          originalContent: null,
          content: null,
          changeStatus: change?.status,
          viewMode: shouldOpenDiff ? 'diff' : 'code',
          binary: false,
          truncated: false,
          size: 0,
        },
      ];
    });

    if (shouldOpenDiff && diffEndpoint) {
      fetch(`${diffEndpoint}?path=${encodeURIComponent(filePath)}`)
        .then(async response => {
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
          return JSON.parse(text) as {
            path: string;
            status: 'added' | 'modified' | 'deleted';
            size: number;
            truncated: boolean;
            binary: boolean;
            originalContent: string | null;
            modifiedContent: string | null;
          };
        })
        .then(result => {
          setTabs(current =>
            current.map(tab =>
              tab.path === filePath
                ? {
                  ...tab,
                  loading: false,
                  error: '',
                  baselineContent: result.originalContent,
                  originalContent: result.modifiedContent,
                  content: result.modifiedContent,
                  changeStatus: result.status,
                  binary: result.binary,
                  truncated: result.truncated,
                  size: result.size,
                }
                : tab,
            ),
          );
        })
        .catch(reason => {
          setTabs(current =>
            current.map(tab =>
              tab.path === filePath
                ? {
                  ...tab,
                  loading: false,
                  error: reason instanceof Error ? reason.message : 'Could not load file diff.',
                }
                : tab,
            ),
          );
        });
      return;
    }

    fetch(`${resolvedFileEndpoint}?path=${encodeURIComponent(filePath)}`)
      .then(async response => {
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
        return JSON.parse(text) as {
          path: string;
          size: number;
          truncated: boolean;
          binary: boolean;
          content: string | null;
        };
      })
      .then(result => {
        setTabs(current =>
          current.map(tab =>
            tab.path === filePath
              ? {
                ...tab,
                loading: false,
                error: '',
                originalContent: result.content,
                content: result.content,
                binary: result.binary,
                truncated: result.truncated,
                size: result.size,
              }
              : tab,
          ),
        );
      })
      .catch(reason => {
        setTabs(current =>
          current.map(tab =>
            tab.path === filePath
              ? {
                ...tab,
                loading: false,
                error: reason instanceof Error ? reason.message : 'Could not load file.',
              }
              : tab,
          ),
        );
      });
  };

  useEffect(() => {
    if (initialFilePath) {
      openFile(initialFilePath);
      return;
    }
    if (changes && changes.length > 0 && diffEndpoint) {
      openFile(changes[0].path, true);
      return;
    }
    const findFirstFile = (nodes: FileTreeNode[]): string | undefined => {
      for (const node of nodes) {
        if (node.type === 'file') return node.path;
        const found = findFirstFile(node.children);
        if (found) return found;
      }
      return undefined;
    };
    const readme = findFirstFile(fileTree.filter(n => n.name.toLowerCase().startsWith('readme')));
    const first = readme ?? findFirstFile(fileTree);
    if (first) openFile(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!onClose) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const toggleDirectory = (path: string) => {
    setExpandedPaths(current => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const closeTab = (pathToClose: string, event: React.MouseEvent) => {
    event.stopPropagation();
    setTabs(current => {
      const next = current.filter(tab => tab.path !== pathToClose);
      if (activePath === pathToClose) {
        const idx = current.findIndex(tab => tab.path === pathToClose);
        const fallback = next[Math.min(idx, next.length - 1)]?.path ?? '';
        setActivePath(fallback);
      }
      return next;
    });
  };

  const activeTab = tabs.find(tab => tab.path === activePath) ?? null;
  const activeLanguage = activeTab ? inferMonacoLanguage(activeTab.path) : 'plaintext';
  const activePreviewKind = activeTab ? getFilePreviewKind(activeTab.path) : null;
  const isModified = Boolean(
    activeTab &&
    activeTab.content !== null &&
    activeTab.originalContent !== null &&
    activeTab.content !== activeTab.originalContent,
  );
  const rawUrl = activeTab
    ? `${resolvedRawEndpoint}?path=${encodeURIComponent(activeTab.path)}`
    : '';

  const copyContent = async () => {
    if (!activeTab?.content) return;
    try {
      await navigator.clipboard.writeText(activeTab.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const resetActiveFile = () => {
    if (!activeTab || activeTab.originalContent === null) return;
    setTabs(current =>
      current.map(tab =>
        tab.path === activeTab.path ? { ...tab, content: tab.originalContent } : tab,
      ),
    );
  };

  const shell = (
      <div className={`ide-shell ${onClose ? '' : 'ide-fullwindow'} ${theme === 'light' ? 'ide-light' : ''}`}>
        <header className="ide-topbar">
          <div className="ide-topbar-left">
            {onBack && (
              <button
                type="button"
                className="ide-icon-btn"
                onClick={onBack}
                title={backLabel || 'Back'}
              >
                <ArrowLeft size={14} /> {backLabel || 'Back'}
              </button>
            )}
            <button
              type="button"
              className="ide-icon-btn"
              onClick={() => setSidebarOpen(open => !open)}
              title={sidebarOpen ? 'Hide file explorer' : 'Show file explorer'}
            >
              {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
            </button>
            <span className="ide-brand">
              <Code2 size={16} />
              <strong>{repoFullName}</strong>
            </span>
            <code className="ide-commit-pill">{badgeText}</code>
            {githubUrl && (
              <a
                href={githubUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="ide-top-link"
                title="Open repository on GitHub"
              >
                GitHub <ExternalLink size={12} />
              </a>
            )}
          </div>
          <div className="ide-topbar-right">
            {activeTab && activeTab.baselineContent !== undefined && !activeTab.binary && activePreviewKind === null && (
              <>
                <button
                  type="button"
                  className={`ide-action-btn ${activeTab.viewMode === 'diff' ? 'active' : ''}`}
                  onClick={() => {
                    setTabs(current =>
                      current.map(tab =>
                        tab.path === activeTab.path
                          ? { ...tab, viewMode: tab.viewMode === 'diff' ? 'code' : 'diff' }
                          : tab,
                      ),
                    );
                  }}
                  title={activeTab.viewMode === 'diff' ? 'Switch to code editor' : 'View git diff against pinned snapshot'}
                >
                  {activeTab.viewMode === 'diff' ? <Code2 size={14} /> : <GitCompare size={14} />}
                  {activeTab.viewMode === 'diff' ? 'Code view' : 'Git diff'}
                </button>
                {activeTab.viewMode === 'diff' && (
                  <button
                    type="button"
                    className="ide-action-btn"
                    onClick={() => setDiffSideBySide(v => !v)}
                    title={diffSideBySide ? 'Switch to inline diff' : 'Switch to side-by-side diff'}
                  >
                    {diffSideBySide ? <Rows2 size={14} /> : <Columns2 size={14} />}
                    {diffSideBySide ? 'Inline' : 'Side-by-side'}
                  </button>
                )}
              </>
            )}
            {isModified && (
              <button type="button" className="ide-action-btn" onClick={resetActiveFile} title="Reset edits to snapshot">
                <RotateCcw size={14} /> Reset
              </button>
            )}
            {activeTab?.content !== null && activeTab?.content !== undefined && (
              <button type="button" className="ide-action-btn" onClick={copyContent} title="Copy file contents">
                {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Copied' : 'Copy'}
              </button>
            )}
            {activeTab && activeTab.changeStatus !== 'deleted' && (
              <a href={rawUrl} download={activeTab.name} className="ide-action-btn" title="Download file">
                <Download size={14} /> Download
              </a>
            )}
            <button
              type="button"
              className="ide-icon-btn"
              onClick={() => setWordWrap(w => (w === 'off' ? 'on' : 'off'))}
              title={`Word wrap: ${wordWrap}`}
            >
              <WrapText size={16} />
            </button>
            <button
              type="button"
              className="ide-icon-btn"
              onClick={() => setTheme(t => (t === 'vs-dark' ? 'light' : 'vs-dark'))}
              title={theme === 'vs-dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            >
              {theme === 'vs-dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            {onClose && (
              <button type="button" className="ide-close-btn" onClick={onClose} aria-label="Close IDE">
                <X size={16} /> Close IDE
              </button>
            )}
          </div>
        </header>

        <div className="ide-workspace">
          {sidebarOpen && (
            <aside className="ide-sidebar">
              {hasChanges ? (
                <div className="ide-sidebar-tabs" role="tablist" aria-label="Sidebar views">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sidebarTab === 'changes'}
                    className={`ide-sidebar-tab ${sidebarTab === 'changes' ? 'active' : ''}`}
                    onClick={() => setSidebarTab('changes')}
                  >
                    <GitCompare size={13} /> Changes ({changes?.length ?? 0})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sidebarTab === 'explorer'}
                    className={`ide-sidebar-tab ${sidebarTab === 'explorer' ? 'active' : ''}`}
                    onClick={() => setSidebarTab('explorer')}
                  >
                    Explorer
                  </button>
                </div>
              ) : (
                <div className="ide-sidebar-head">Explorer</div>
              )}
              <div className="ide-sidebar-search">
                <input
                  type="search"
                  placeholder={sidebarTab === 'changes' ? 'Filter changed files…' : 'Filter files…'}
                  value={fileQuery}
                  onChange={event => setFileQuery(event.target.value)}
                  aria-label="Filter IDE files"
                />
              </div>
              <div className="ide-sidebar-tree" role="tree" aria-label="IDE file explorer">
                {sidebarTab === 'changes' && hasChanges ? (
                  filteredChanges.length ? (
                    <div className="ide-changes-list">
                      {filteredChanges.map(change => {
                        const parts = change.relativePath.split('/');
                        const fileName = parts.pop() ?? change.relativePath;
                        const dirPath = parts.join('/');
                        const statusLetter = change.status === 'added' ? 'A' : change.status === 'deleted' ? 'D' : 'M';
                        return (
                          <button
                            key={change.path}
                            type="button"
                            className={`ide-change-item ${activePath === change.path ? 'selected' : ''}`}
                            onClick={() => openFile(change.path, true)}
                            title={`${change.repositoryName}: ${change.relativePath} (${change.status})`}
                          >
                            <div className="ide-change-main">
                              <span className="ide-change-name">{fileName}</span>
                              {dirPath && <span className="ide-change-dir">{dirPath}</span>}
                            </div>
                            <span className={`ide-change-badge ${change.status}`} aria-label={change.status}>
                              {statusLetter}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="ide-empty-tree">No changed files match this filter.</div>
                  )
                ) : filteredTree.length ? (
                  <FileTreeRows
                    nodes={filteredTree}
                    depth={0}
                    query={fileQuery.trim()}
                    expandedPaths={expandedPaths}
                    selectedPath={activePath}
                    onToggle={toggleDirectory}
                    onSelect={node => {
                      if (node.type === 'file') openFile(node.path);
                    }}
                  />
                ) : (
                  <div className="ide-empty-tree">No files match this filter.</div>
                )}
              </div>
            </aside>
          )}

          <main className="ide-editor-area">
            <div className="ide-tabs" role="tablist">
              {tabs.map(tab => {
                const dirty =
                  tab.content !== null &&
                  tab.originalContent !== null &&
                  tab.content !== tab.originalContent;
                return (
                  <div
                    key={tab.path}
                    role="tab"
                    aria-selected={tab.path === activePath}
                    className={`ide-tab ${tab.path === activePath ? 'active' : ''}`}
                    onClick={() => setActivePath(tab.path)}
                    title={tab.path}
                  >
                    <span className="ide-tab-name">{tab.name}</span>
                    {tab.changeStatus && (
                      <span className={`ide-change-badge ${tab.changeStatus}`} title={`Git ${tab.changeStatus}`}>
                        {tab.changeStatus === 'added' ? 'A' : tab.changeStatus === 'deleted' ? 'D' : 'M'}
                      </span>
                    )}
                    {dirty && <span className="ide-tab-dirty" title="Modified in browser" />}
                    <button
                      type="button"
                      className="ide-tab-close"
                      onClick={event => closeTab(tab.path, event)}
                      aria-label={`Close ${tab.name}`}
                    >
                      <X size={12} />
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="ide-editor-body">
              {!activeTab ? (
                <div className="ide-placeholder">
                  <Code2 size={36} />
                  <p>Select a file from the explorer to open it in the IDE.</p>
                </div>
              ) : activeTab.loading ? (
                <div className="ide-placeholder"><p>Loading {activeTab.path}…</p></div>
              ) : activeTab.error ? (
                <div className="ide-placeholder"><p className="ide-error">{activeTab.error}</p></div>
              ) : activePreviewKind === 'image' ? (
                <div className="ide-media-preview">
                  <img src={rawUrl} alt={activeTab.path} />
                </div>
              ) : activePreviewKind === 'pdf' ? (
                <iframe className="ide-pdf-preview" src={rawUrl} title={activeTab.path} />
              ) : activeTab.binary ? (
                <div className="ide-placeholder">
                  <p>Binary file ({activeTab.size.toLocaleString()} bytes) — text editing is unavailable.</p>
                  <a href={rawUrl} download={activeTab.name} className="ide-action-btn">
                    <Download size={14} /> Download file
                  </a>
                </div>
              ) : activeTab.viewMode === 'diff' ? (
                <DiffEditor
                  key={`diff-${activeTab.path}`}
                  height="100%"
                  original={activeTab.baselineContent ?? ''}
                  modified={activeTab.content ?? ''}
                  language={activeLanguage}
                  theme={theme}
                  keepCurrentOriginalModel={false}
                  keepCurrentModifiedModel={false}
                  options={{
                    readOnly: true,
                    renderSideBySide: diffSideBySide,
                    minimap: { enabled: false },
                    fontSize: 13,
                    wordWrap,
                    scrollBeyondLastLine: false,
                    automaticLayout: true,
                  }}
                />
              ) : (
                <Editor
                  height="100%"
                  path={activeTab.path}
                  language={activeLanguage}
                  theme={theme}
                  value={activeTab.content ?? ''}
                  onChange={value => {
                    setTabs(current =>
                      current.map(tab =>
                        tab.path === activeTab.path ? { ...tab, content: value ?? '' } : tab,
                      ),
                    );
                  }}
                  options={{
                    minimap: { enabled: true },
                    fontSize: 13,
                    wordWrap,
                    scrollBeyondLastLine: false,
                    automaticLayout: true,
                    tabSize: 2,
                  }}
                />
              )}
            </div>
          </main>
        </div>

        <footer className="ide-statusbar">
          <div className="ide-statusbar-left">
            <span>{activeTab ? activeTab.path : 'No file selected'}</span>
            {activeTab && <CopyPathButton value={activeTab.path} className="ide-statusbar-copy" />}
          </div>
          <div className="ide-statusbar-right">
            {activeTab && <span>{activeTab.size.toLocaleString()} bytes</span>}
            <span>{activeLanguage}</span>
            <span>{footerStatusText}</span>
          </div>
        </footer>
      </div>
  );

  if (onClose) {
    return (
      <div className="ide-backdrop" role="dialog" aria-modal="true" aria-label={`In-browser IDE for ${repoFullName}`}>
        {shell}
      </div>
    );
  }
  return shell;
}
