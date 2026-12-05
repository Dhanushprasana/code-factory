export type FileTreeNode = {
  name: string;
  path: string;
  type: 'directory' | 'file';
  children: FileTreeNode[];
};

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.ico',
  '.bmp',
  '.avif',
]);

export function getFilePreviewKind(filePath: string): 'image' | 'pdf' | null {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = lower.slice(dot);
  if (ext === '.pdf') return 'pdf';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  return null;
}

export function buildFileTree(entries: any[]): FileTreeNode[] {
  type MutableNode = { name: string; path: string; type: 'directory' | 'file'; children: Map<string, MutableNode> };
  const root = new Map<string, MutableNode>();
  for (const entry of entries) {
    const parts = String(entry.path ?? '').split('/').filter(Boolean);
    let siblings = root;
    let parentPath = '';
    parts.forEach((name: string, index: number) => {
      const path = parentPath ? `${parentPath}/${name}` : name;
      const isFile = index === parts.length - 1 && entry.type === 'file';
      let node = siblings.get(name);
      if (!node) {
        node = { name, path, type: isFile ? 'file' : 'directory', children: new Map() };
        siblings.set(name, node);
      }
      if (!isFile) {
        siblings = node.children;
        parentPath = path;
      }
    });
  }
  const sortNodes = (nodes: FileTreeNode[]) => {
    nodes.sort((left, right) => left.type === right.type
      ? left.name.localeCompare(right.name)
      : left.type === 'directory' ? -1 : 1);
    nodes.forEach(node => sortNodes(node.children));
    return nodes;
  };
  const convert = (nodes: Map<string, MutableNode>): FileTreeNode[] => sortNodes(
    [...nodes.values()].map(node => ({
      name: node.name,
      path: node.path,
      type: node.type,
      children: convert(node.children),
    })),
  );
  return convert(root);
}

export function filterFileTree(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  if (!query) return nodes;
  return nodes.flatMap(node => {
    if (node.path.toLowerCase().includes(query)) return [node];
    const children = filterFileTree(node.children, query);
    return children.length ? [{ ...node, children }] : [];
  });
}

export function countTreeFiles(node: FileTreeNode): number {
  return node.type === 'file' ? 1 : node.children.reduce((sum, child) => sum + countTreeFiles(child), 0);
}

export function findFileTreeNode(nodes: FileTreeNode[], path: string): FileTreeNode | undefined {
  for (const node of nodes) {
    if (node.path === path) return node;
    const child = findFileTreeNode(node.children, path);
    if (child) return child;
  }
  return undefined;
}

export function FileTreeRows({
  nodes,
  depth,
  query,
  expandedPaths,
  selectedPath,
  onToggle,
  onSelect,
}: {
  nodes: FileTreeNode[];
  depth: number;
  query: string;
  expandedPaths: Set<string>;
  selectedPath: string;
  onToggle: (path: string) => void;
  onSelect: (node: FileTreeNode) => void;
}) {
  return <>{nodes.map(node => {
    const isExpanded = query ? true : expandedPaths.has(node.path);
    return <div key={node.path}>
      <button
        type="button"
        role="treeitem"
        className={`tree-node ${node.type} ${selectedPath === node.path ? 'selected' : ''}`}
        style={{ paddingLeft: `${10 + depth * 15}px` }}
        title={node.name}
        aria-level={depth + 1}
        aria-selected={selectedPath === node.path}
        aria-expanded={node.type === 'directory' ? isExpanded : undefined}
        onClick={() => {
          onSelect(node);
          if (node.type === 'directory') onToggle(node.path);
        }}
      >
        <span className="tree-caret">{node.type === 'directory' ? (isExpanded ? '▾' : '›') : '·'}</span>
        <span className="tree-name">{node.name}</span>
        {node.type === 'directory' && <span className="tree-count">{countTreeFiles(node)}</span>}
      </button>
      {node.type === 'directory' && isExpanded && node.children.length > 0 &&
        <FileTreeRows
          nodes={node.children}
          depth={depth + 1}
          query={query}
          expandedPaths={expandedPaths}
          selectedPath={selectedPath}
          onToggle={onToggle}
          onSelect={onSelect}
        />}
    </div>;
  })}</>;
}
