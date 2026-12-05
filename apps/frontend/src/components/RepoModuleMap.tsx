import { useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  Eye,
  FileCode2,
  FlaskConical,
  FolderOpen,
  GitFork,
  Package,
  Search,
} from 'lucide-react';
import type { OverviewFeatureArea } from './RepoAnalysisOverview';

export type RichModuleConnection = {
  source: string;
  target: string;
  calls: number;
  imports: number;
  total: number;
};

type EdgeFilterMode = 'all' | 'calls' | 'imports';

type RepoModuleMapProps = {
  areas: OverviewFeatureArea[];
  graph?: { nodes?: any[]; edges?: any[] };
  directoryTree: any[];
  apiRoutes: any[];
  databaseEntities: any[];
  selectedAreaId: string;
  onSelectArea: (id: string) => void;
  onOpenFile: (filePath: string) => void;
  onOpenTestFile: (filePath: string) => void;
};

function normalizeImportToken(raw: string): string {
  return raw
    .replace(/^module:/, '')
    .replace(/^[./]+/, '')
    .replace(/\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cpp|hpp|h|c)$/i, '')
    .replace(/\./g, '/')
    .toLowerCase();
}

function resolveModuleForFile(filePath: string | undefined, areas: OverviewFeatureArea[]): string | undefined {
  if (!filePath) return undefined;
  let best: OverviewFeatureArea | undefined;
  for (const area of areas) {
    if (area.documented) continue;
    if (filePath === area.path || filePath.startsWith(`${area.path}/`)) {
      if (!best || area.path.length > best.path.length) {
        best = area;
      }
    }
  }
  return best?.id;
}

function resolveInternalModuleForImport(
  importSpec: string,
  sourceFile: string | undefined,
  areas: OverviewFeatureArea[],
): string | undefined {
  const cleaned = importSpec.replace(/^module:/, '').trim();
  if (!cleaned) return undefined;

  // Handle relative imports like ./foo or ../bar/baz
  if (cleaned.startsWith('.') && sourceFile) {
    const baseParts = sourceFile.split('/').slice(0, -1);
    for (const seg of cleaned.split('/')) {
      if (seg === '.' || seg === '') continue;
      if (seg === '..') baseParts.pop();
      else baseParts.push(seg);
    }
    const resolvedPath = baseParts.join('/');
    const match = resolveModuleForFile(resolvedPath, areas);
    if (match) return match;
  }

  const normalized = normalizeImportToken(cleaned);
  if (!normalized) return undefined;

  const sourceAreas = areas.filter(a => !a.documented);
  // Exact or prefix match against module path
  let bestMatch: OverviewFeatureArea | undefined;
  for (const area of sourceAreas) {
    const modNorm = area.path.toLowerCase();
    const modName = area.name.toLowerCase();
    if (
      normalized === modNorm
      || normalized.startsWith(`${modNorm}/`)
      || modNorm.endsWith(`/${normalized}`)
      || (normalized.includes('/') && modNorm.endsWith(normalized))
      || (normalized === modName && modName.length > 2)
    ) {
      if (!bestMatch || area.path.length > bestMatch.path.length) {
        bestMatch = area;
      }
    }
  }
  return bestMatch?.id;
}

type PositionedNode = {
  area: OverviewFeatureArea;
  layer: number;
  x: number;
  y: number;
  inWeight: number;
  outWeight: number;
};

const NODE_W = 224;
const NODE_H = 74;
const COL_GAP = 108;
const ROW_GAP = 22;
const PAD_X = 28;
const PAD_Y = 52;

function computeLayeredLayout(
  nodes: OverviewFeatureArea[],
  edges: RichModuleConnection[],
) {
  const inWeight = new Map<string, number>();
  const outWeight = new Map<string, number>();
  const neighbors = new Map<string, Set<string>>();

  for (const n of nodes) {
    inWeight.set(n.id, 0);
    outWeight.set(n.id, 0);
    neighbors.set(n.id, new Set());
  }

  for (const e of edges) {
    outWeight.set(e.source, (outWeight.get(e.source) ?? 0) + e.total);
    inWeight.set(e.target, (inWeight.get(e.target) ?? 0) + e.total);
    neighbors.get(e.source)?.add(e.target);
    neighbors.get(e.target)?.add(e.source);
  }

  // Assign architectural layer (0 = Consumers/Entry, 1 = Core/Domain, 2 = Shared/Data)
  const layerBuckets: OverviewFeatureArea[][] = [[], [], []];
  for (const area of nodes) {
    const inn = inWeight.get(area.id) ?? 0;
    const out = outWeight.get(area.id) ?? 0;
    let layer = 1;
    if (inn === 0 && out > 0) {
      layer = 0;
    } else if (out === 0 && inn > 0) {
      layer = 2;
    } else if (out > inn * 1.4 || area.routeCount > 0) {
      layer = 0;
    } else if (inn > out * 1.4 || area.entityCount > 0) {
      layer = 2;
    } else {
      layer = 1;
    }
    layerBuckets[layer].push(area);
  }

  // Collapse empty buckets so we don't leave giant blank columns
  const nonEmptyLayers = layerBuckets
    .map((bucket, idx) => ({
      bucket,
      label: idx === 0 ? 'Entry & Consumers' : idx === 1 ? 'Core & Domain' : 'Shared & Data',
    }))
    .filter(item => item.bucket.length > 0);

  if (nonEmptyLayers.length === 0) {
    return { positioned: [] as PositionedNode[], layerHeaders: [] as { x: number; label: string }[], width: 800, height: 240 };
  }

  // Initial sort inside each bucket by total degree + file count
  for (const { bucket } of nonEmptyLayers) {
    bucket.sort((a, b) => {
      const degA = (inWeight.get(a.id) ?? 0) + (outWeight.get(a.id) ?? 0);
      const degB = (inWeight.get(b.id) ?? 0) + (outWeight.get(b.id) ?? 0);
      if (degB !== degA) return degB - degA;
      return b.fileCount - a.fileCount;
    });
  }

  // Barycenter pass to reduce edge crossings between adjacent columns
  const indexInLayer = new Map<string, number>();
  const refreshIndices = () => {
    for (const { bucket } of nonEmptyLayers) {
      bucket.forEach((n, idx) => indexInLayer.set(n.id, idx));
    }
  };
  refreshIndices();

  for (let pass = 0; pass < 2; pass += 1) {
    for (let col = 1; col < nonEmptyLayers.length; col += 1) {
      nonEmptyLayers[col].bucket.sort((a, b) => {
        const avg = (id: string) => {
          const prevIds = [...(neighbors.get(id) ?? [])].filter(nid =>
            nonEmptyLayers[col - 1].bucket.some(x => x.id === nid),
          );
          if (!prevIds.length) return indexInLayer.get(id) ?? 0;
          return prevIds.reduce((s, nid) => s + (indexInLayer.get(nid) ?? 0), 0) / prevIds.length;
        };
        return avg(a.id) - avg(b.id);
      });
      refreshIndices();
    }
  }

  const maxRows = Math.max(...nonEmptyLayers.map(l => l.bucket.length), 1);
  const contentHeight = maxRows * (NODE_H + ROW_GAP) - ROW_GAP;
  const height = Math.max(240, PAD_Y + contentHeight + 36);
  const width = Math.max(760, PAD_X * 2 + nonEmptyLayers.length * NODE_W + (nonEmptyLayers.length - 1) * COL_GAP);

  const positioned: PositionedNode[] = [];
  const layerHeaders: { x: number; label: string }[] = [];

  nonEmptyLayers.forEach((layerObj, colIdx) => {
    const x = PAD_X + colIdx * (NODE_W + COL_GAP);
    layerHeaders.push({ x, label: layerObj.label });
    const colHeight = layerObj.bucket.length * (NODE_H + ROW_GAP) - ROW_GAP;
    const startY = PAD_Y + Math.max(0, (contentHeight - colHeight) / 2);

    layerObj.bucket.forEach((area, rowIdx) => {
      positioned.push({
        area,
        layer: colIdx,
        x,
        y: startY + rowIdx * (NODE_H + ROW_GAP),
        inWeight: inWeight.get(area.id) ?? 0,
        outWeight: outWeight.get(area.id) ?? 0,
      });
    });
  });

  return { positioned, layerHeaders, width, height };
}

export function RepoModuleMap({
  areas,
  graph,
  directoryTree,
  apiRoutes,
  databaseEntities,
  selectedAreaId,
  onSelectArea,
  onOpenFile,
  onOpenTestFile,
}: RepoModuleMapProps) {
  const [query, setQuery] = useState('');
  const [edgeMode, setEdgeMode] = useState<EdgeFilterMode>('all');
  const [hideIsolated, setHideIsolated] = useState(true);
  const [focusConnectedOnly, setFocusConnectedOnly] = useState(false);

  const sourceAreas = useMemo(() => areas.filter(a => !a.documented), [areas]);

  // Compute rich connections (calls + internal imports) AND external imports per module
  const { allConnections, externalImportsByModule } = useMemo(() => {
    const nodeById = new Map((graph?.nodes ?? []).map((n: any) => [n.id, n]));
    const edgeMap = new Map<string, RichModuleConnection>();
    const externalMap = new Map<string, Map<string, number>>();

    for (const edge of graph?.edges ?? []) {
      const sourceNode = nodeById.get(edge.source);
      const targetNode = nodeById.get(edge.target);

      if (edge.type === 'calls') {
        const srcMod = resolveModuleForFile(sourceNode?.file_path, sourceAreas);
        const tgtMod = resolveModuleForFile(targetNode?.file_path, sourceAreas);
        if (!srcMod || !tgtMod || srcMod === tgtMod) continue;
        const key = `${srcMod}\u0000${tgtMod}`;
        const cur = edgeMap.get(key) ?? { source: srcMod, target: tgtMod, calls: 0, imports: 0, total: 0 };
        cur.calls += 1;
        cur.total += 1;
        edgeMap.set(key, cur);
      } else if (edge.type === 'imports') {
        const srcMod = resolveModuleForFile(sourceNode?.file_path, sourceAreas);
        if (!srcMod) continue;
        const rawTarget = String(targetNode?.name ?? edge.target ?? '').replace(/^module:/, '');
        const tgtMod = resolveInternalModuleForImport(rawTarget, sourceNode?.file_path, sourceAreas);
        if (tgtMod && tgtMod !== srcMod) {
          const key = `${srcMod}\u0000${tgtMod}`;
          const cur = edgeMap.get(key) ?? { source: srcMod, target: tgtMod, calls: 0, imports: 0, total: 0 };
          cur.imports += 1;
          cur.total += 1;
          edgeMap.set(key, cur);
        } else if (!tgtMod && rawTarget) {
          const modExt = externalMap.get(srcMod) ?? new Map<string, number>();
          modExt.set(rawTarget, (modExt.get(rawTarget) ?? 0) + 1);
          externalMap.set(srcMod, modExt);
        }
      }
    }

    return {
      allConnections: [...edgeMap.values()],
      externalImportsByModule: externalMap,
    };
  }, [graph, sourceAreas]);

  // Filter connections by selected edge mode
  const modeConnections = useMemo(() => {
    return allConnections
      .map(c => {
        const count = edgeMode === 'calls' ? c.calls : edgeMode === 'imports' ? c.imports : c.total;
        return { ...c, total: count };
      })
      .filter(c => c.total > 0);
  }, [allConnections, edgeMode]);

  const connectedNodeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const e of modeConnections) {
      ids.add(e.source);
      ids.add(e.target);
    }
    return ids;
  }, [modeConnections]);

  // Determine which modules appear in the graph canvas
  const { visibleNodes, isolatedNodes } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matching = sourceAreas.filter(area =>
      !q || area.name.toLowerCase().includes(q) || area.path.toLowerCase().includes(q),
    );

    let graphNodes = matching;
    if (focusConnectedOnly && selectedAreaId) {
      const ego = new Set<string>([selectedAreaId]);
      for (const e of modeConnections) {
        if (e.source === selectedAreaId) ego.add(e.target);
        if (e.target === selectedAreaId) ego.add(e.source);
      }
      graphNodes = matching.filter(n => ego.has(n.id));
    } else if (hideIsolated && connectedNodeIds.size > 0) {
      graphNodes = matching.filter(n => connectedNodeIds.has(n.id) || n.id === selectedAreaId);
    }

    const isolated = matching.filter(n => !connectedNodeIds.has(n.id));
    return {
      visibleNodes: graphNodes.slice(0, 30),
      isolatedNodes: isolated,
    };
  }, [sourceAreas, query, focusConnectedOnly, selectedAreaId, hideIsolated, connectedNodeIds, modeConnections]);

  const visibleNodeIdSet = useMemo(() => new Set(visibleNodes.map(n => n.id)), [visibleNodes]);

  const visibleEdges = useMemo(
    () => modeConnections.filter(e => visibleNodeIdSet.has(e.source) && visibleNodeIdSet.has(e.target)),
    [modeConnections, visibleNodeIdSet],
  );

  const layout = useMemo(
    () => computeLayeredLayout(visibleNodes, visibleEdges),
    [visibleNodes, visibleEdges],
  );

  const posById = useMemo(
    () => new Map(layout.positioned.map(p => [p.area.id, p])),
    [layout.positioned],
  );

  const selectedArea = useMemo(
    () => sourceAreas.find(a => a.id === selectedAreaId) ?? visibleNodes[0] ?? sourceAreas[0] ?? areas[0],
    [sourceAreas, visibleNodes, areas, selectedAreaId],
  );

  const selectedNeighbors = useMemo(() => {
    const set = new Set<string>();
    if (!selectedArea) return set;
    set.add(selectedArea.id);
    for (const e of visibleEdges) {
      if (e.source === selectedArea.id) set.add(e.target);
      if (e.target === selectedArea.id) set.add(e.source);
    }
    return set;
  }, [selectedArea, visibleEdges]);

  const selectedModuleFiles = useMemo(() => {
    if (!selectedArea || selectedArea.documented) return [];
    const prefix = `${selectedArea.path}/`;
    return directoryTree
      .filter((entry: any) => entry.type === 'file' && (entry.path === selectedArea.path || String(entry.path).startsWith(prefix)))
      .map((entry: any) => String(entry.path))
      .slice(0, 30);
  }, [selectedArea, directoryTree]);

  const selectedModuleRoutes = useMemo(() => {
    if (!selectedArea || selectedArea.documented) return [];
    const prefix = `${selectedArea.path}/`;
    return apiRoutes.filter((r: any) => r.file_path === selectedArea.path || String(r.file_path).startsWith(prefix));
  }, [selectedArea, apiRoutes]);

  const selectedModuleEntities = useMemo(() => {
    if (!selectedArea || selectedArea.documented) return [];
    const prefix = `${selectedArea.path}/`;
    return databaseEntities.filter((e: any) => e.file_path === selectedArea.path || String(e.file_path).startsWith(prefix));
  }, [selectedArea, databaseEntities]);

  const selectedExternalImports = useMemo(() => {
    if (!selectedArea) return [];
    const map = externalImportsByModule.get(selectedArea.id);
    if (!map) return [];
    return [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12);
  }, [selectedArea, externalImportsByModule]);

  const outboundEdges = useMemo(
    () => modeConnections.filter(e => e.source === selectedArea?.id).sort((a, b) => b.total - a.total),
    [modeConnections, selectedArea],
  );
  const inboundEdges = useMemo(
    () => modeConnections.filter(e => e.target === selectedArea?.id).sort((a, b) => b.total - a.total),
    [modeConnections, selectedArea],
  );

  const shortenPath = (fullPath: string) => {
    if (fullPath.length <= 28) return fullPath;
    const parts = fullPath.split('/');
    if (parts.length <= 2) return `…${fullPath.slice(-26)}`;
    return `${parts[0]}/…/${parts[parts.length - 1]}`.slice(0, 28);
  };

  if (sourceAreas.length === 0) {
    return (
      <section id="analysis-panel-modules" role="tabpanel" aria-labelledby="analysis-tab-modules" className="analysis-module-view">
        <div className="empty-state compact">
          No source module directories were detected in this repository snapshot. Browse files in the File structure tab.
        </div>
      </section>
    );
  }

  return (
    <section id="analysis-panel-modules" role="tabpanel" aria-labelledby="analysis-tab-modules" className="analysis-module-view">
      {/* Header & Controls */}
      <div className="module-map-toolbar panel">
        <div className="module-map-toolbar-left">
          <div className="module-map-search-box">
            <Search size={14} />
            <input
              type="search"
              aria-label="Filter modules"
              placeholder="Filter modules by name or path…"
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          </div>
          <div className="overview-segmented" role="group" aria-label="Edge type filter">
            <button type="button" className={edgeMode === 'all' ? 'active' : ''} onClick={() => setEdgeMode('all')}>
              All ({allConnections.length})
            </button>
            <button type="button" className={edgeMode === 'calls' ? 'active' : ''} onClick={() => setEdgeMode('calls')}>
              Calls
            </button>
            <button type="button" className={edgeMode === 'imports' ? 'active' : ''} onClick={() => setEdgeMode('imports')}>
              Imports
            </button>
          </div>
        </div>
        <div className="module-map-toolbar-right">
          <label className="module-map-toggle">
            <input
              type="checkbox"
              checked={hideIsolated}
              onChange={e => setHideIsolated(e.target.checked)}
              disabled={connectedNodeIds.size === 0}
            />
            <span>Hide isolated ({isolatedNodes.length})</span>
          </label>
          <label className="module-map-toggle">
            <input
              type="checkbox"
              checked={focusConnectedOnly}
              onChange={e => setFocusConnectedOnly(e.target.checked)}
              disabled={!selectedArea}
            />
            <span><Eye size={12} /> Focus selected</span>
          </label>
        </div>
      </div>

      <div className="module-map-layout">
        {/* Main Graph Canvas */}
        <div className="panel module-map-canvas">
          {layout.positioned.length > 0 ? (
            <svg
              className="module-map-svg"
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              role="img"
              aria-label="Layered repository module dependency map"
            >
              <defs>
                <marker id="mm-arrow" markerWidth="8" markerHeight="7" refX="7" refY="3.5" orient="auto">
                  <path d="M0,0 L8,3.5 L0,7 z" fill="#94a3b8" />
                </marker>
                <marker id="mm-arrow-out" markerWidth="8" markerHeight="7" refX="7" refY="3.5" orient="auto">
                  <path d="M0,0 L8,3.5 L0,7 z" fill="#4f46e5" />
                </marker>
                <marker id="mm-arrow-in" markerWidth="8" markerHeight="7" refX="7" refY="3.5" orient="auto">
                  <path d="M0,0 L8,3.5 L0,7 z" fill="#0d9488" />
                </marker>
              </defs>

              {/* Layer Column Headers */}
              {layout.layerHeaders.map(header => (
                <g key={header.label} transform={`translate(${header.x}, 24)`}>
                  <text className="module-map-layer-title" x={NODE_W / 2} y={0} textAnchor="middle">
                    {header.label}
                  </text>
                  <line x1={8} y1={10} x2={NODE_W - 8} y2={10} stroke="#e2e8f0" strokeWidth="1" />
                </g>
              ))}

              {/* Edges */}
              {visibleEdges.map(edge => {
                const src = posById.get(edge.source);
                const tgt = posById.get(edge.target);
                if (!src || !tgt) return null;

                const isOutgoing = selectedArea?.id === edge.source;
                const isIncoming = selectedArea?.id === edge.target;
                const isDimmed = Boolean(selectedArea) && !isOutgoing && !isIncoming;

                const stroke = isOutgoing ? '#4f46e5' : isIncoming ? '#0d9488' : '#94a3b8';
                const marker = isOutgoing ? 'url(#mm-arrow-out)' : isIncoming ? 'url(#mm-arrow-in)' : 'url(#mm-arrow)';

                let pathD = '';
                let labelX = 0;
                let labelY = 0;

                if (src.layer < tgt.layer) {
                  // Forward left-to-right cubic bezier
                  const x1 = src.x + NODE_W;
                  const y1 = src.y + NODE_H / 2;
                  const x2 = tgt.x - 4;
                  const y2 = tgt.y + NODE_H / 2;
                  const dx = Math.max(40, (x2 - x1) * 0.5);
                  pathD = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                  labelX = (x1 + x2) / 2;
                  labelY = (y1 + y2) / 2;
                } else if (src.layer > tgt.layer) {
                  // Backward right-to-left arc routed slightly above/below
                  const x1 = src.x;
                  const y1 = src.y + NODE_H * 0.35;
                  const x2 = tgt.x + NODE_W + 4;
                  const y2 = tgt.y + NODE_H * 0.35;
                  const arcLift = -Math.min(70, 26 + Math.abs(src.x - tgt.x) * 0.08);
                  const mx = (x1 + x2) / 2;
                  const my = Math.min(y1, y2) + arcLift;
                  pathD = `M ${x1} ${y1} Q ${mx} ${my}, ${x2} ${y2}`;
                  labelX = mx;
                  labelY = (y1 + y2) / 4 + my / 2;
                } else {
                  // Same column: curve cleanly along the left/right gutter
                  const x1 = src.x + NODE_W;
                  const y1 = src.y + NODE_H / 2;
                  const x2 = tgt.x + NODE_W + 4;
                  const y2 = tgt.y + NODE_H / 2;
                  const bulge = 36 + Math.min(36, Math.abs(y2 - y1) * 0.15);
                  pathD = `M ${x1} ${y1} C ${x1 + bulge} ${y1}, ${x2 + bulge} ${y2}, ${x2} ${y2}`;
                  labelX = x1 + bulge * 0.78;
                  labelY = (y1 + y2) / 2;
                }

                return (
                  <g
                    key={`${edge.source}-${edge.target}`}
                    style={{ opacity: isDimmed ? 0.12 : isOutgoing || isIncoming ? 1 : 0.65 }}
                  >
                    <path
                      className="module-map-edge"
                      style={{
                        stroke,
                        strokeWidth: isOutgoing || isIncoming ? 2.2 : 1.4,
                        strokeDasharray: edge.calls === 0 ? '4 3' : undefined,
                      }}
                      d={pathD}
                      markerEnd={marker}
                    />
                    {(isOutgoing || isIncoming) && (
                      <g transform={`translate(${labelX}, ${labelY})`}>
                        <rect x="-15" y="-9" width="30" height="18" rx="9" fill="#fff" stroke={stroke} strokeWidth="1.2" />
                        <text className="module-map-edge-label" x="0" y="3.5" style={{ fill: stroke, fontWeight: 700 }}>
                          {edge.total}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}

              {/* Nodes */}
              {layout.positioned.map(({ area, x, y, inWeight, outWeight }) => {
                const isSelected = selectedArea?.id === area.id;
                const isRelated = !selectedArea || selectedNeighbors.has(area.id);
                const metaText = [
                  `${area.fileCount} files`,
                  area.testFileCount > 0 ? `${area.testFileCount} tests` : null,
                  area.routeCount > 0 ? `${area.routeCount} routes` : null,
                ].filter(Boolean).join(' · ');

                return (
                  <g
                    key={area.id}
                    className={`module-map-node ${isSelected ? 'selected' : ''}`}
                    style={{ opacity: isRelated ? 1 : 0.35 }}
                    transform={`translate(${x},${y})`}
                    role="button"
                    tabIndex={0}
                    aria-label={`${area.path} module, ${area.fileCount} files`}
                    onClick={() => onSelectArea(area.id)}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelectArea(area.id);
                      }
                    }}
                  >
                    <rect width={NODE_W} height={NODE_H} rx="8" />
                    <text className="module-map-title" x="12" y="22">
                      {area.name.length > 23 ? `${area.name.slice(0, 20)}…` : area.name}
                    </text>
                    <text className="module-map-meta" x="12" y="39" style={{ fill: '#475467' }}>
                      {shortenPath(area.path)}
                    </text>
                    <text className="module-map-meta" x="12" y="57">
                      {metaText}
                    </text>
                    {(inWeight > 0 || outWeight > 0) && (
                      <text className="module-map-meta" x={NODE_W - 10} y="22" textAnchor="end" style={{ fill: '#64748b' }}>
                        {inWeight}↓ {outWeight}↑
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
          ) : (
            <div className="empty-state compact">No modules match the current filter.</div>
          )}

          <div className="module-map-legend">
            <span><i style={{ borderColor: '#4f46e5' }} />Depends on (outbound)</span>
            <span><i style={{ borderColor: '#0d9488' }} />Used by (inbound)</span>
            <span><i style={{ borderStyle: 'dashed' }} />Import-only link</span>
            <span><i />Call + import link</span>
          </div>

          {hideIsolated && isolatedNodes.length > 0 && (
            <div className="module-map-isolated-strip">
              <strong>Isolated modules ({isolatedNodes.length}):</strong>
              <div className="tag-list">
                {isolatedNodes.slice(0, 16).map(mod => (
                  <button
                    type="button"
                    key={mod.id}
                    className={`analysis-tag overview-link-tag ${selectedArea?.id === mod.id ? 'selected' : ''}`}
                    onClick={() => onSelectArea(mod.id)}
                  >
                    {mod.name} ({mod.fileCount})
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Rich Inspector Sidebar */}
        <aside className="panel module-map-details">
          {selectedArea ? (
            <>
              <div className="module-inspector-head">
                <span className="status indigo">{selectedArea.documented ? 'README area' : 'Source module'}</span>
                <span className="module-inspector-degree">
                  <ArrowLeftRight size={12} /> {inboundEdges.length} in · {outboundEdges.length} out
                </span>
              </div>
              <h3>{selectedArea.name}</h3>
              <code className="module-inspector-path">{selectedArea.path}</code>

              <div className="module-detail-metrics">
                <span><b>{selectedArea.fileCount}</b> files</span>
                <span><b>{selectedArea.testFileCount}</b> tests</span>
                <span><b>{selectedArea.routeCount}</b> routes</span>
                <span><b>{selectedArea.entityCount}</b> entities</span>
              </div>

              <h4><GitFork size={12} /> Dependencies ({outboundEdges.length})</h4>
              {outboundEdges.length > 0 ? (
                <div className="module-inspector-links">
                  {outboundEdges.map(edge => (
                    <button
                      type="button"
                      key={`out-${edge.target}`}
                      className="module-inspector-link-row"
                      onClick={() => onSelectArea(edge.target)}
                    >
                      <strong style={{ color: '#4f46e5' }}>→ {edge.target.split('/').pop()}</strong>
                      <span>
                        {edge.calls > 0 ? `${edge.calls} calls` : ''}
                        {edge.calls > 0 && edge.imports > 0 ? ' · ' : ''}
                        {edge.imports > 0 ? `${edge.imports} imports` : ''}
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="analysis-hint">No outbound internal dependencies detected.</p>
              )}

              <h4><GitFork size={12} /> Dependents ({inboundEdges.length})</h4>
              {inboundEdges.length > 0 ? (
                <div className="module-inspector-links">
                  {inboundEdges.map(edge => (
                    <button
                      type="button"
                      key={`in-${edge.source}`}
                      className="module-inspector-link-row"
                      onClick={() => onSelectArea(edge.source)}
                    >
                      <strong style={{ color: '#0d9488' }}>← {edge.source.split('/').pop()}</strong>
                      <span>
                        {edge.calls > 0 ? `${edge.calls} calls` : ''}
                        {edge.calls > 0 && edge.imports > 0 ? ' · ' : ''}
                        {edge.imports > 0 ? `${edge.imports} imports` : ''}
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="analysis-hint">No inbound internal dependents detected.</p>
              )}

              {selectedModuleFiles.length > 0 && (
                <>
                  <h4><FileCode2 size={12} /> Files ({selectedModuleFiles.length}{selectedArea.fileCount > selectedModuleFiles.length ? ` of ${selectedArea.fileCount}` : ''})</h4>
                  <div className="module-inspector-files">
                    {selectedModuleFiles.slice(0, 10).map(filePath => (
                      <button
                        type="button"
                        key={filePath}
                        className="module-inspector-file-btn"
                        onClick={() => onOpenFile(filePath)}
                        title={`Open ${filePath}`}
                      >
                        <FolderOpen size={12} />
                        <span>{filePath.slice(selectedArea.path.length + 1) || filePath}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}

              {selectedArea.testFiles.length > 0 && (
                <>
                  <h4><FlaskConical size={12} /> Test files ({selectedArea.testFiles.length})</h4>
                  <div className="module-inspector-files">
                    {selectedArea.testFiles.slice(0, 6).map(tf => (
                      <button
                        type="button"
                        key={tf}
                        className="module-inspector-file-btn"
                        onClick={() => onOpenTestFile(tf)}
                      >
                        <FlaskConical size={12} />
                        <span>{tf.split('/').pop()}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}

              {(selectedModuleRoutes.length > 0 || selectedModuleEntities.length > 0) && (
                <>
                  <h4>Interfaces in module</h4>
                  <div className="tag-list">
                    {selectedModuleRoutes.slice(0, 6).map((r: any, idx: number) => (
                      <span className="analysis-tag" key={`mr-${idx}`}>{r.method} {r.path}</span>
                    ))}
                    {selectedModuleEntities.slice(0, 6).map((e: any, idx: number) => (
                      <span className="analysis-tag" key={`me-${idx}`}>{e.name}</span>
                    ))}
                  </div>
                </>
              )}

              {selectedExternalImports.length > 0 && (
                <>
                  <h4><Package size={12} /> External imports</h4>
                  <div className="tag-list">
                    {selectedExternalImports.map(([mod, count]) => (
                      <span className="analysis-tag" key={mod}>{mod} ({count})</span>
                    ))}
                  </div>
                </>
              )}
            </>
          ) : (
            <p>Select a module node to inspect its dependencies and files.</p>
          )}
        </aside>
      </div>
    </section>
  );
}
