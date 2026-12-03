import { useEffect, useMemo, useRef, useState } from 'react';
import Editor, { type OnMount } from '@monaco-editor/react';
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  File,
  FileCode2,
  Folder,
  FolderOpen,
  RotateCcw,
  Sun,
  Moon,
  WrapText,
  X,
} from 'lucide-react';

type DirectoryEntry = {
  path: string;
  type: 'directory' | 'file' | string;
};

type IdeTreeNode = {
  name: string;
  path: string;
  type: 'directory' | 'file';
  children: IdeTreeNode[];
};

type IdeSymbol = {
  name: string;
  kind: string;
  file_path: string;
  start_line?: number;
};

type OpenTab = {
  path: string;
  loading: boolean;
  error: string;
  binary: boolean;
  truncated: boolean;
  size: number;
  originalContent: string;
  content: string;
};

type RepoIdeModalProps = {
  open: boolean;
  onClose: () => void;
  analysisId: string;
  apiUrl: string;
  repoFullName: string;
  commitSha: string;
  directoryTree: DirectoryEntry[];
  symbols?: IdeSymbol[];
  initialFilePath?: string;
};

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']);

export function getFileExtension(filePath: string): string {
  const base = filePath.split('/').pop() ?? '';
  const idx = base.lastIndexOf('.');
  return idx >= 0 ? base.slice(idx + 1).toLowerCase() : '';
}

export function isImageFile(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(getFileExtension(filePath));
}

export function isPdfFile(filePath: string): boolean {
  return getFileExtension(filePath) === 'pdf';
}

function detectMonacoLanguage(filePath: string): string {
  const ext = getFileExtension(filePath);
  const name = (filePath.split('/').pop() ?? '').toLowerCase();
  if (name === 'dockerfile' || name.startsWith('dockerfile.')) return 'dockerfile';
  if (name === 'makefile') return 'makefile';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    py: 'python',
    json: 'json',
    jsonc: 'json',
    md: 'markdown',
    mdx: 'markdown',
    css: 'css',
    scss: 'scss',
    less: 'less',
    html: 'html',
    htm: 'html',
    xml: 'xml',
    svg: 'xml',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'ini',
    ini: 'ini',
    sh: 'shell',
    bash: 'shell',
    zsh: 'shell',
    ps1: 'powershell',
    sql: 'sql',
    rs: 'rust',
    go: 'go',
    java: 'java',
    kt: 'kotlin',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    cc: 'cpp',
    hpp: 'cpp',
    cs: 'csharp',
    rb: 'ruby',
    php: 'php',
    graphql: 'graphql',
    gql: 'graphql',
  };
  return map[ext] ?? 'plaintext';
}

function buildIdeTree(entries: DirectoryEntry[]): IdeTreeNode[] {
  const root: IdeTreeNode = { name: '', path: '', type: 'directory', children: [] };
  const byPath = new Map<string, IdeTreeNode>([['', root]]);
  const ensureDir = (dirPath: string): IdeTreeNode => {
    const existing = byPath.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split('/');
    const parentPath = parts.slice(0, -1).join('/');
    const parent = ensureDir(parentPath);
    const node: IdeTreeNode = {
      name: parts[parts.length - 1],
      path: dirPath,
      type: 'directory',
      children: [],
    };
    parent.children.push(node);
    byPath.set(dirPath, node);
    return node;
  };
  for (const entry of entries) {
    const clean = String(entry.path ?? '').replace(/^\/+/, '');
    if (!clean) continue;
    if (entry.type === 'directory') {
      ensureDir(clean);
    } else {
      const parts = clean.split('/');
      const parent = ensureDir(parts.slice(0, -1).join('/'));
      if (!byPath.has(clean)) {
        const node: IdeTreeNode = {
          name: parts[parts.length - 1],
          path: clean,
          type: 'file',
          children: [],
        };
        parent.children.push(node);
        byPath.set(clean, node);
      }
    }
  }
  const sortNodes = (nodes: IdeTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) {
      if (n.children.length) sortNodes(n.children);
    }
  };
  sortNodes(root.children);
  return root.children;
}

function filterIdeTree(nodes: IdeTreeNode[], query: string): IdeTreeNode[] {
  if (!query) return nodes;
  const q = query.toLowerCase();
  const result: IdeTreeNode[] = [];
  for (const node of nodes) {
    if (node.type === 'directory') {
      const filteredChildren = filterIdeTree(node.children, q);
      if (filteredChildren.length > 0 || node.name.toLowerCase().includes(q)) {
        result.push({ ...node, children: filteredChildren });
      }
    } else if (node.path.toLowerCase().includes(q)) {
      result.push(node);
    }
  }
  return result;
}

export function RepoIdeModal({
  open,
  onClose,
  analysisId,
  apiUrl,
  repoFullName,
  commitSha,
  directoryTree,
  symbols = [],
  initialFilePath,
}: RepoIdeModalProps) {
  const [treeQuery, setTreeQuery] = useState('');
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activePath, setActivePath] = useState<string>('');
  const [theme, setTheme] = useState<'vs-dark' | 'light'>('vs-dark');
  const [wordWrap, setWordWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);

  const tree = useMemo(() => buildIdeTree(directoryTree), [directoryTree]);
  const filteredTree = useMemo(() => filterIdeTree(tree, treeQuery.trim()), [tree, treeQuery]);

  const openFile = (filePath: string) => {
    if (!filePath) return;
    setActivePath(filePath);
    const parts = filePath.split('/');
    if (parts.length > 1) {
      setExpandedDirs(prev => {
        const next = new Set(prev);
        for (let i = 1; i < parts.length; i += 1) {
          next.add(parts.slice(0, i).join('/'));
        }
        return next;
      });
    }
    setTabs(prev => {
      if (prev.some(t => t.path === filePath)) return prev;
      return [
        ...prev,
        {
          path: filePath,
          loading: !(isImageFile(filePath) || isPdfFile(filePath)),
          error: '',
          binary: isImageFile(filePath) || isPdfFile(filePath),
          truncated: false,
          size: 0,
          originalContent: '',
          content: '',
        },
      ];
    });

    if (isImageFile(filePath) || isPdfFile(filePath)) {
      return;
    }

    fetch(`${apiUrl}/analyses/${analysisId}/file?path=${encodeURIComponent(filePath)}`)
      .then(async res => {
        if (!res.ok) {
          throw new Error(`Failed to load file (${res.status})`);
        }
        return res.json() as Promise<{
          path: string;
          size: number;
          truncated: boolean;
          binary: boolean;
          content: string | null;
        }>;
      })
      .then(data => {
        setTabs(prev =>
          prev.map(t =>
            t.path === filePath
              ? {
                ...t,
                loading: false,
                error: '',
                binary: data.binary,
                truncated: data.truncated,
                size: data.size,
                originalContent: data.content ?? '',
                content: data.content ?? '',
              }
              : t,
          ),
        );
      })
      .catch(err => {
        setTabs(prev =>
          prev.map(t =>
            t.path === filePath
              ? {
                ...t,
                loading: false,
                error: err instanceof Error ? err.message : 'Could not load file.',
              }
              : t,
          ),
        );
      });
  };

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    if (tabs.length === 0) {
      const preferred =
        initialFilePath
        || directoryTree.find(e => e.type === 'file' && /^readme\.md$/i.test(e.path))?.path
        || directoryTree.find(e => e.type === 'file' && /package\.json$/i.test(e.path))?.path
        || directoryTree.find(e => e.type === 'file')?.path;
      if (preferred) {
        openFile(preferred);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, analysisId]);

  if (!open) return null;

  const activeTab = tabs.find(t => t.path === activePath) ?? null;
  const activeSymbols = activeTab
    ? symbols.filter(s => s.file_path === activeTab.path)
    : [];
  const isDirty = Boolean(activeTab && !activeTab.binary && activeTab.content !== activeTab.originalContent);
  const rawUrl = activeTab
    ? `${apiUrl}/analyses/${analysisId}/file/raw?path=${encodeURIComponent(activeTab.path)}`
    : '';

  const closeTab = (filePath: string) => {
    setTabs(prev => {
      const idx = prev.findIndex(t => t.path === filePath);
      const next = prev.filter(t => t.path !== filePath);
      if (activePath === filePath) {
        const fallback = next[Math.max(0, idx - 1)]?.path ?? '';
        setActivePath(fallback);
      }
      return next;
    });
  };

  const toggleDir = (dirPath: string) => {
    setExpandedDirs(prev => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const handleCopy = async () => {
    if (!activeTab || activeTab.binary) return;
    try {
      await navigator.clipboard.writeText(activeTab.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleReset = () => {
    if (!activeTab) return;
    setTabs(prev =>
      prev.map(t => (t.path === activeTab.path ? { ...t, content: t.originalContent } : t)),
    );
  };

  const jumpToLine = (line?: number) => {
    if (!line || !editorRef.current) return;
    editorRef.current.revealLineInCenter(line);
    editorRef.current.setPosition({ lineNumber: line, column: 1 });
    editorRef.current.focus();
  };

  const renderNodes = (nodes: IdeTreeNode[], depth = 0) =>
    nodes.map(node => {
      const isDir = node.type === 'directory';
      const isExpanded = treeQuery.trim().length > 0 || expandedDirs.has(node.path);
      const isSelected = activePath === node.path;
      return (
        <div key={node.path}>
          <button
            type="button"
            className={`ide-tree-item ${isSelected ? 'selected' : ''}`}
            style={{ paddingLeft: 10 + depth * 14 }}
            onClick={() => (isDir ? toggleDir(node.path) : openFile(node.path))}
            title={node.path}
          >
            {isDir ? (
              <>
                {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {isExpanded ? <FolderOpen size={14} className="ide-folder-icon" /> : <Folder size={14} className="ide-folder-icon" />}
              </>
            ) : (
              <>
                <span style={{ width: 13 }} />
                <File size={13} className="ide-file-icon" />
              </>
            )}
            <span className="ide-tree-label">{node.name}</span>
          </button>
          {isDir && isExpanded && node.children.length > 0 && (
            <div>{renderNodes(node.children, depth + 1)}</div>
          )}
        </div>
      );
    });

  return (
    <div className="ide-modal-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className={`ide-modal ${theme === 'light' ? 'ide-light' : 'ide-dark'}`}
        role="dialog"
        aria-modal="true"
        aria-label={`In-browser IDE for ${repoFullName}`}
        onMouseDown={e => e.stopPropagation()}
      >
        <header className="ide-header">
          <div className="ide-header-title">
            <Code2 size={16} />
            <strong>{repoFullName}</strong>
            <span className="ide-commit-badge">{commitSha.slice(0, 12)}</span>
            {activeTab && (
              <span className="ide-active-path">
                {activeTab.path}
                {isDirty ? ' ●' : ''}
              </span>
            )}
          </div>
          <div className="ide-header-actions">
            {isDirty && (
              <button type="button" className="ide-tool-btn" onClick={handleReset} title="Reset file to snapshot original">
                <RotateCcw size={14} />
                <span>Reset</span>
              </button>
            )}
            {activeTab && !activeTab.binary && (
              <button type="button" className="ide-tool-btn" onClick={handleCopy} title="Copy file contents">
                <Copy size={14} />
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
            )}
            {activeTab && (
              <a
                className="ide-tool-btn"
                href={rawUrl}
                download={activeTab.path.split('/').pop() ?? 'file'}
                title="Download file"
              >
                <Download size={14} />
                <span>Download</span>
              </a>
            )}
            <button
              type="button"
              className="ide-tool-btn"
              onClick={() => setWordWrap(w => !w)}
              title="Toggle word wrap"
              aria-pressed={wordWrap}
            >
              <WrapText size={14} />
            </button>
            <button
              type="button"
              className="ide-tool-btn"
              onClick={() => setTheme(t => (t === 'vs-dark' ? 'light' : 'vs-dark'))}
              title="Toggle editor theme"
            >
              {theme === 'vs-dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>
            <button type="button" className="ide-close-btn" onClick={onClose} aria-label="Close IDE">
              <X size={16} />
            </button>
          </div>
        </header>

        <div className="ide-workspace">
          <aside className="ide-sidebar">
            <div className="ide-sidebar-head">
              <span>EXPLORER</span>
              <span>{directoryTree.filter(d => d.type === 'file').length} files</span>
            </div>
            <div className="ide-sidebar-search">
              <input
                type="search"
                placeholder="Filter files..."
                aria-label="Filter IDE files"
                value={treeQuery}
                onChange={e => setTreeQuery(e.target.value)}
              />
            </div>
            <div className="ide-tree-scroll">
              {filteredTree.length > 0 ? renderNodes(filteredTree) : <div className="ide-empty-note">No files match filter.</div>}
            </div>
          </aside>

          <main className="ide-editor-pane">
            {tabs.length > 0 && (
              <div className="ide-tabs-bar" role="tablist">
                {tabs.map(tab => {
                  const dirty = !tab.binary && tab.content !== tab.originalContent;
                  const fileName = tab.path.split('/').pop() ?? tab.path;
                  return (
                    <div
                      key={tab.path}
                      role="tab"
                      aria-selected={tab.path === activePath}
                      className={`ide-tab ${tab.path === activePath ? 'active' : ''}`}
                      onClick={() => setActivePath(tab.path)}
                      title={tab.path}
                    >
                      <FileCode2 size={13} />
                      <span>{fileName}{dirty ? ' •' : ''}</span>
                      <button
                        type="button"
                        className="ide-tab-close"
                        aria-label={`Close ${fileName}`}
                        onClick={e => {
                          e.stopPropagation();
                          closeTab(tab.path);
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="ide-editor-body">
              {!activeTab ? (
                <div className="ide-placeholder">
                  <Code2 size={36} />
                  <h3>Select a file from the explorer</h3>
                  <p>Browse, inspect, and edit files in-memory from commit <code>{commitSha.slice(0, 12)}</code>.</p>
                </div>
              ) : activeTab.loading ? (
                <div className="ide-placeholder">Loading {activeTab.path}…</div>
              ) : activeTab.error ? (
                <div className="ide-placeholder ide-error">{activeTab.error}</div>
              ) : isImageFile(activeTab.path) ? (
                <div className="ide-media-preview">
                  <img src={rawUrl} alt={activeTab.path} />
                </div>
              ) : isPdfFile(activeTab.path) ? (
                <iframe src={rawUrl} title={activeTab.path} className="ide-pdf-preview" />
              ) : activeTab.binary ? (
                <div className="ide-placeholder">
                  <p>Binary file ({activeTab.size.toLocaleString()} bytes) cannot be edited in the text editor.</p>
                  <a className="ide-tool-btn" href={rawUrl} download={activeTab.path.split('/').pop() ?? 'file'}>
                    <Download size={14} />
                    <span>Download file</span>
                  </a>
                </div>
              ) : (
                <Editor
                  height="100%"
                  path={activeTab.path}
                  language={detectMonacoLanguage(activeTab.path)}
                  theme={theme}
                  value={activeTab.content}
                  onMount={editor => {
                    editorRef.current = editor;
                  }}
                  onChange={value => {
                    const nextVal = value ?? '';
                    setTabs(prev =>
                      prev.map(t => (t.path === activeTab.path ? { ...t, content: nextVal } : t)),
                    );
                  }}
                  options={{
                    minimap: { enabled: true },
                    fontSize: 13,
                    wordWrap: wordWrap ? 'on' : 'off',
                    automaticLayout: true,
                    scrollBeyondLastLine: false,
                    tabSize: 2,
                  }}
                />
              )}
            </div>
          </main>

          {activeSymbols.length > 0 && (
            <aside className="ide-outline">
              <div className="ide-sidebar-head">
                <span>SYMBOLS</span>
                <span>{activeSymbols.length}</span>
              </div>
              <div className="ide-outline-list">
                {activeSymbols.map((sym, idx) => (
                  <button
                    type="button"
                    key={`${sym.name}-${sym.start_line ?? idx}-${idx}`}
                    className="ide-outline-item"
                    onClick={() => jumpToLine(sym.start_line)}
                    title={sym.start_line ? `Jump to line ${sym.start_line}` : sym.name}
                  >
                    <span className="ide-sym-kind">{sym.kind}</span>
                    <span className="ide-sym-name">{sym.name}</span>
                    {sym.start_line && <span className="ide-sym-line">:{sym.start_line}</span>}
                  </button>
                ))}
              </div>
            </aside>
          )}
        </div>

        <footer className="ide-statusbar">
          <span>{repoFullName} @ {commitSha.slice(0, 12)}</span>
          <span>
            {activeTab
              ? `${detectMonacoLanguage(activeTab.path)} · ${activeTab.size ? `${activeTab.size.toLocaleString()} bytes · ` : ''}UTF-8`
              : 'Ready'}
          </span>
        </footer>
      </div>
    </div>
  );
}
