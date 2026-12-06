import { useMemo, useState } from "preact/hooks";
import type { ViewerEdge, ViewerNode } from "../../schemas/viewer.ts";
import "./star-map.css";

interface StarMapProps {
  nodes: readonly ViewerNode[];
  edges: readonly ViewerEdge[];
  shared: ReadonlySet<string>;
  folds: ReadonlyMap<string, number>;
  expanded: ReadonlySet<string>;
  showTrials: boolean;
  selected: string | null;
  highlightedDeliveries: ReadonlySet<string>;
  deliveryTitles: ReadonlyMap<string, string>;
  deliveryTargets: ReadonlyMap<string, string>;
  onSelect: (node: ViewerNode) => void;
  onToggleTrial: (pkgId: string) => void;
  onDelivery: (folder: string) => void;
}

const COLUMN_WIDTH = 312;
const LABEL_WIDTH = 204;
const PORT = 16;
const HEADER_Y = 30;
const FIRST_ROW = 54;
const ROW_HEIGHT = 125;
const BADGE_STEP = 34;
const ROLE_LABEL = { source: "Source", build: "Build", verify: "Verify" };

type DeliveryBadge = { folder: string; title: string };
interface PlacedNode {
  node: ViewerNode;
  x: number;
  y: number;
  label: string[];
  badges: readonly DeliveryBadge[];
}
interface Link {
  key: string;
  from: PlacedNode;
  to: PlacedNode;
  revision: boolean;
  slots: string[];
}

// Keep room for the halo and avoid scaling down labels, including wide-script titles.
function labelLines(text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = "";
  let width = 0;
  let lastSpace = -1;
  let spaceWidth = 0;
  for (const glyph of text.trim().replace(/\s+/g, " ")) {
    const size = glyph === " " ? 4 : /[MW@%]/.test(glyph) ? 12 : glyph.charCodeAt(0) < 128 ? 8 : 15;
    if (width + size > maxWidth - 12) {
      if (lines.length > 0) {
        lines.push(`${line.trimEnd()}…`);
        return lines;
      }
      if (lastSpace > 0) {
        lines.push(line.slice(0, lastSpace));
        line = line.slice(lastSpace + 1);
        width -= spaceWidth;
      } else {
        lines.push(line);
        line = "";
        width = 0;
      }
      lastSpace = -1;
    }
    if (glyph === " ") {
      if (!line) continue;
      lastSpace = line.length;
      spaceWidth = width + size;
    }
    line += glyph;
    width += size;
  }
  if (line) lines.push(line.trimEnd());
  return lines;
}

function routeLink({ key, from, to, revision, slots }: Link) {
  const sameColumn = from.x === to.x;
  const side = from.x <= to.x ? 1 : -1;
  const x1 = from.x + PORT * side;
  const x2 = to.x + PORT * (sameColumn ? 1 : -side);
  const y1 = from === to ? from.y - 5 : from.y;
  const y2 = from === to ? to.y + 5 : to.y;
  // A same-depth trial loops out to the side, still using horizontal ports.
  const controlX = sameColumn ? x1 + 75 : (x1 + x2) / 2;
  const text = revision ? "revised_from" : slots.join(" · ");
  return {
    key, to: to.node.pkgId, revision,
    path: `M ${x1} ${y1} C ${controlX} ${y1}, ${controlX} ${y2}, ${x2} ${y2}`,
    labelX: (x1 + 6 * controlX + x2) / 8,
    labelY: (y1 + y2) / 2 - 7,
    label: labelLines(text, 140),
    title: `${from.node.title} → ${to.node.title}: ${text}`,
  };
}

function arrangeGraph({ nodes, edges, deliveryTitles, deliveryTargets }: Pick<
  StarMapProps, "nodes" | "edges" | "deliveryTitles" | "deliveryTargets"
>) {
  const badgesByPkg = new Map<string, DeliveryBadge[]>();
  for (const [folder, title] of deliveryTitles) {
    const pkgId = deliveryTargets.get(folder);
    if (pkgId === undefined) continue;
    const badges = badgesByPkg.get(pkgId);
    if (badges) badges.push({ folder, title });
    else badgesByPkg.set(pkgId, [{ folder, title }]);
  }

  // Verify contributes no compute depth; put these terminal nodes to the right.
  const byDepth = new Map<number, PlacedNode[]>();
  const positions = new Map<string, PlacedNode>();
  for (const node of nodes) {
    const depth = node.role === "verify" ? Infinity : node.depth;
    const placed = { node, label: labelLines(node.title, LABEL_WIDTH), badges: badgesByPkg.get(node.pkgId) ?? [], x: 0, y: 0 };
    positions.set(node.pkgId, placed);
    const column = byDepth.get(depth);
    if (column) column.push(placed);
    else byDepth.set(depth, [placed]);
  }

  const incoming = new Map<string, PlacedNode[]>();
  const links = new Map<string, Link>();
  for (const edge of edges) {
    const from = positions.get(edge.from);
    const to = positions.get(edge.to);
    if (!from || !to) continue;
    const key = `${edge.from}|${edge.to}|${edge.kind}`;
    const link = links.get(key);
    if (link) {
      if (edge.kind === "input") link.slots.push(edge.slot);
      continue;
    }
    links.set(key, { key, from, to, revision: edge.kind === "revised_from", slots: edge.kind === "input" ? [edge.slot] : [] });
    if (edge.kind === "input") {
      const parents = incoming.get(edge.to);
      if (parents) parents.push(from);
      else incoming.set(edge.to, [from]);
    }
  }

  const columns = [...byDepth].sort(([a], [b]) => a - b).map(([depth, column], index) => ({
    depth,
    nodes: column,
    x: COLUMN_WIDTH * (index + 0.5),
    height: column.reduce((height, placed) => height + ROW_HEIGHT + placed.badges.length * BADGE_STEP, 0),
  }));
  let rowsHeight = 0;
  for (const column of columns) rowsHeight = Math.max(rowsHeight, column.height);
  for (const column of columns) {
    // Order each successive column by its upstream barycenters to reduce crossings.
    const ranks = new Map<PlacedNode, number>();
    for (const placed of column.nodes) {
      const parents = incoming.get(placed.node.pkgId);
      if (parents) ranks.set(placed, parents.reduce((sum, parent) => sum + parent.y, 0) / parents.length);
    }
    const center = FIRST_ROW + rowsHeight / 2;
    column.nodes.sort((a, b) => (ranks.get(a) ?? center) - (ranks.get(b) ?? center) || a.node.title.localeCompare(b.node.title));
    let top = FIRST_ROW + (rowsHeight - column.height) / 2;
    for (const placed of column.nodes) {
      placed.x = column.x;
      placed.y = top + 53;
      top += ROW_HEIGHT + placed.badges.length * BADGE_STEP;
    }
  }
  return {
    columns, positions, incoming,
    edges: Array.from(links.values(), routeLink),
    width: columns.length * COLUMN_WIDTH,
    height: FIRST_ROW + rowsHeight + 14,
  };
}

function upstream(pkgId: string, incoming: ReadonlyMap<string, PlacedNode[]>): Set<string> {
  const visited = new Set([pkgId]);
  const pending = [pkgId];
  for (const id of pending) {
    const parents = incoming.get(id);
    if (!parents) continue;
    for (const { node } of parents) {
      if (visited.has(node.pkgId)) continue;
      visited.add(node.pkgId);
      pending.push(node.pkgId);
    }
  }
  return visited;
}

export function StarMap({
  nodes, edges, shared, folds, expanded, showTrials, selected, highlightedDeliveries,
  deliveryTitles, deliveryTargets, onSelect, onToggleTrial, onDelivery,
}: StarMapProps) {
  const layout = useMemo(() => arrangeGraph({ nodes, edges, deliveryTitles, deliveryTargets }), [nodes, edges, deliveryTitles, deliveryTargets]);
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const active = hovered !== null && layout.positions.has(hovered) ? hovered : focused;
  const path = useMemo(() => active === null ? null : upstream(active, layout.incoming), [active, layout.incoming]);
  const timelinePath = useMemo(() => {
    const ids = new Set<string>();
    if (highlightedDeliveries.size > 0) {
      for (const node of nodes) {
        if (node.deliveryFolders.some((folder) => highlightedDeliveries.has(folder))) ids.add(node.pkgId);
      }
    }
    return ids;
  }, [nodes, highlightedDeliveries]);

  return (
    <section class="star-map" aria-label="Star-Map">
      <div class="star-map__legend">
        <span><span aria-hidden="true">□</span> Source</span>
        <span><span aria-hidden="true">○</span> Build</span>
        <span><span aria-hidden="true">◇</span> Verify</span>
        {shared.size > 0 && <span><i class="star-map__legend-ring" aria-hidden="true" /> Shared ancestor</span>}
      </div>
      {nodes.length === 0 ? <p class="star-map__empty">No packages in this view.</p> : (
        <div class="star-map__viewport" role="region" aria-label="Scrollable package lineage graph" tabIndex={0}>
          <svg class="star-map__svg" width={layout.width} height={layout.height} role="group" aria-label="Package lineage">
            {layout.columns.map(({ depth, x }) => (
              <text key={depth} class="star-map__column" x={x} y={HEADER_Y} text-anchor="middle">
                {depth === Infinity ? "Verify" : depth === 0 ? "D0 · Source" : `D${depth}`}
              </text>
            ))}
            <g aria-hidden="true">
              {layout.edges.map((edge) => {
                const lit = !edge.revision && (timelinePath.has(edge.to) || path?.has(edge.to) === true);
                return <path key={edge.key} class="star-map__edge" data-revision={edge.revision} data-lit={lit} d={edge.path} />;
              })}
              {layout.edges.map((edge) => (
                <text key={edge.key} class="star-map__edge-label star-map__halo" x={edge.labelX} y={edge.labelY} text-anchor="middle">
                  <title>{edge.title}</title>
                  {edge.label.map((line, index) => <tspan key={index} x={edge.labelX} dy={index === 0 ? 0 : 15}>{line}</tspan>)}
                </text>
              ))}
            </g>
            {layout.columns.map((column) => column.nodes.map(({ node, x, y, label, badges }) => {
              const { pkgId, title, role, depth } = node;
              const isShared = shared.has(pkgId);
              const isSelected = selected === pkgId;
              const isLit = path?.has(pkgId) === true || timelinePath.has(pkgId);
              const trialCount = folds.get(pkgId) ?? 0;
              const trialsOpen = showTrials || expanded.has(pkgId);
              const trialLabel = showTrials ? `Trials for ${title} are shown by the global toggle`
                : `${trialsOpen ? "Hide" : "Show"} ${trialCount} ${trialCount === 1 ? "trial" : "trials"} for ${title}`;
              return (
                <g key={pkgId} transform={`translate(${x}, ${y})`}
                  onPointerEnter={() => setHovered(pkgId)}
                  onPointerLeave={() => setHovered((previous) => previous === pkgId ? null : previous)}
                  onFocusIn={(event) => {
                    setFocused(event.target instanceof Element && event.target.matches(":focus-visible") ? pkgId : null);
                  }}
                  onFocusOut={(event) => {
                    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                    setFocused((previous) => previous === pkgId ? null : previous);
                  }}>
                  <g class="star-map__node" data-lit={isLit} data-selected={isSelected} role="button" tabIndex={0}
                    aria-label={`${ROLE_LABEL[role]}: ${title}, depth ${depth}${isShared ? ", shared ancestor" : ""}`}
                    aria-pressed={isSelected}
                    onClick={() => onSelect(node)}
                    onKeyDown={(event) => {
                      if (event.key === " " || event.key === "Enter") event.preventDefault();
                      if (event.key === "Enter" && !event.repeat) onSelect(node);
                    }}
                    onKeyUp={(event) => { if (event.key === " ") onSelect(node); }}>
                    <title>{title}</title>
                    <rect class="star-map__hit" x={-LABEL_WIDTH / 2 - 2} y={-26} width={LABEL_WIDTH + 4} height={87} rx={5} />
                    {isShared && <circle class="star-map__shared" r={23} />}
                    {isSelected && <circle class="star-map__selection" r={27} />}
                    {role === "source" ? <rect class="star-map__shape" x={-PORT} y={-PORT} width={PORT * 2} height={PORT * 2} rx={3} />
                      : role === "verify" ? <path class="star-map__shape" d={`M 0 ${-PORT} L ${PORT} 0 L 0 ${PORT} L ${-PORT} 0 Z`} />
                      : <circle class="star-map__shape" r={PORT} />}
                    <text class="star-map__node-label star-map__halo" y={38} text-anchor="middle" aria-hidden="true">
                      {label.map((line, index) => <tspan key={index} x={0} dy={index === 0 ? 0 : 17}>{line}</tspan>)}
                    </text>
                    {depth > 4 && <g class="star-map__depth" transform="translate(35, -12)">
                      <title>Depth {depth} exceeds the recommended four Build hops</title>
                      <rect width={38} height={24} rx={12} />
                      <text x={19} y={16} text-anchor="middle">D5+</text>
                    </g>}
                  </g>
                  {trialCount > 0 && (
                    <foreignObject x={-142} y={-41} width={112} height={BADGE_STEP}>
                      <button class="star-map__pill" type="button" aria-expanded={trialsOpen} aria-label={trialLabel}
                        disabled={showTrials} title={trialLabel} onClick={() => onToggleTrial(pkgId)}>
                        {showTrials ? `${trialCount} shown` : `${trialsOpen ? "−" : "+"}${trialCount} trials`}
                      </button>
                    </foreignObject>
                  )}
                  {badges.map((badge, index) => (
                    <foreignObject key={badge.folder} x={-LABEL_WIDTH / 2} y={61 + index * BADGE_STEP} width={LABEL_WIDTH} height={BADGE_STEP}>
                      <button class="star-map__pill star-map__delivery" type="button"
                        data-highlighted={highlightedDeliveries.has(badge.folder)} title={badge.title}
                        aria-label={`Highlight Delivery in Timeline: ${badge.title}`} onClick={() => onDelivery(badge.folder)}>
                        <span aria-hidden="true">↗ </span>{badge.title}
                      </button>
                    </foreignObject>
                  ))}
                </g>
              );
            }))}
          </svg>
        </div>
      )}
    </section>
  );
}
