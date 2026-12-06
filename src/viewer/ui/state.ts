import type { ViewerEdge, ViewerNode, ViewerStarMap, ViewerTimeline } from "../../schemas/viewer.ts";

export function selectDeliveries(current: readonly string[], folder: string, additive: boolean): string[] {
  if (!additive) return [folder];
  if (!current.includes(folder)) return [folder, ...current];
  return current.length === 1 ? [folder] : current.filter((active) => active !== folder);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareEdges(a: ViewerEdge, b: ViewerEdge): number {
  return compareText(a.to, b.to)
    || compareText(a.kind, b.kind)
    || (a.kind === "input" && b.kind === "input" ? compareText(a.slot, b.slot) : 0)
    || compareText(a.from, b.from);
}

export function projectGraph(
  graph: ViewerStarMap,
  selection: readonly string[],
  expanded: ReadonlySet<string>,
  showTrials: boolean,
  currentSlots: readonly Pick<ViewerTimeline["slots"][number], "pkg_id">[],
): { nodes: ViewerNode[]; edges: ViewerEdge[]; shared: ReadonlySet<string>; folds: ReadonlyMap<string, number> } {
  const selected = new Set(selection);
  if (selected.size === 0 && graph.focus !== null) selected.add(graph.focus);

  const packages = new Map<string, ViewerNode>();
  for (const node of graph.nodes) {
    if (!packages.has(node.pkgId)) packages.set(node.pkgId, node);
  }
  const inputs = new Map<string, string[]>();
  const nonTips = new Set<string>();
  for (const edge of graph.edges) {
    if (!packages.has(edge.from) || !packages.has(edge.to)) continue;
    nonTips.add(edge.from);
    if (edge.kind === "input") {
      const inputIds = inputs.get(edge.to);
      if (inputIds === undefined) inputs.set(edge.to, [edge.from]);
      else inputIds.push(edge.from);
    }
  }

  function addInputLineage(root: string, into: Set<string>): void {
    if (into.has(root)) return;
    const pending = [root];
    let id: string | undefined;
    while ((id = pending.pop()) !== undefined) {
      if (into.has(id)) continue;
      into.add(id);
      const upstream = inputs.get(id);
      if (upstream !== undefined) for (const input of upstream) pending.push(input);
    }
  }

  const base = new Set<string>();
  const shared = new Set<string>();
  for (const node of packages.values()) {
    let owner: string | undefined;
    for (const folder of node.deliveryFolders) {
      if (!selected.has(folder)) continue;
      if (owner !== undefined && owner !== folder) {
        shared.add(node.pkgId);
        break;
      }
      owner = folder;
    }
    if (owner !== undefined) addInputLineage(node.pkgId, base);
  }

  if (selected.size === 0) {
    // Inferred tips exclude consumed inputs and superseded revisions; Current Slots can point to either.
    for (const id of packages.keys()) {
      if (!nonTips.has(id)) addInputLineage(id, base);
    }
    for (const { pkg_id } of currentSlots) {
      if (packages.has(pkg_id)) addInputLineage(pkg_id, base);
    }
    // A cycle of revision hints need not make a Project disappear.
    if (base.size === 0) for (const id of packages.keys()) base.add(id);
  }

  const visible = showTrials || expanded.size > 0 ? new Set(base) : base;
  if (visible !== base) {
    // Global expansion also visits trial inputs newly discovered while unfolding.
    for (const id of showTrials ? visible : base) {
      const node = packages.get(id);
      if (node === undefined || (!showTrials && !expanded.has(id))) continue;
      for (const trial of node.trialPkgIds) {
        if (packages.has(trial)) addInputLineage(trial, visible);
      }
    }
  }

  const nodes = [...packages.values()].filter((node) => visible.has(node.pkgId))
    .sort((a, b) => a.depth - b.depth || compareText(a.pkgId, b.pkgId));
  const folds = new Map<string, number>();
  for (const { pkgId, trialPkgIds } of nodes) {
    if (!base.has(pkgId)) continue;
    // Count against the initial projection, so expanded pills can still be collapsed.
    let count = 0;
    for (const trial of trialPkgIds) {
      if (packages.has(trial) && !base.has(trial)) count += 1;
    }
    if (count > 0) folds.set(pkgId, count);
  }

  const edges = graph.edges.filter(({ from, to }) => visible.has(from) && visible.has(to)).sort(compareEdges);
  let uniqueCount = 0;
  let last: ViewerEdge | undefined;
  for (const edge of edges) {
    if (last !== undefined && compareEdges(last, edge) === 0) continue;
    edges[uniqueCount++] = edge;
    last = edge;
  }
  edges.length = uniqueCount;
  return { nodes, edges, shared, folds };
}

export const POPOVER_GRACE_MS = 220;

export type PopoverState = { folder: string | null; pinned: boolean; revision: number };

export type PopoverEvent =
  | { type: "enter" | "pin"; folder: string }
  | { type: "close" }
  | { type: "expire"; revision: number };

export const initialPopover: PopoverState = { folder: null, pinned: false, revision: 0 };

export function reducePopover(state: PopoverState, event: PopoverEvent): PopoverState {
  const revision = state.revision + 1;
  switch (event.type) {
    case "enter":
      return state.pinned ? state : { folder: event.folder, pinned: false, revision };
    case "pin":
      if (state.pinned && state.folder === event.folder) return { folder: null, pinned: false, revision };
      return { folder: event.folder, pinned: true, revision };
    case "expire":
      if (state.pinned || event.revision !== state.revision) return state;
      // fall through
    case "close":
      return state.folder === null ? state : { folder: null, pinned: false, revision };
  }
}

export function createTaskScope() {
  let cancelCurrent: (() => void) | undefined;

  function run<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs = 5000): Promise<T | undefined> {
    const { promise, resolve, reject } = Promise.withResolvers<T | undefined>();
    const controller = new AbortController();
    const previous = cancelCurrent;

    function abort(): void {
      clearTimeout(timer);
      controller.abort();
      resolve(undefined);
    }

    function finish(): boolean {
      if (cancelCurrent !== abort) return false;
      cancelCurrent = undefined;
      clearTimeout(timer);
      return true;
    }

    async function execute(): Promise<void> {
      try {
        const value = await work(controller.signal);
        if (finish()) resolve(value);
      } catch (error) {
        if (finish()) reject(error);
      }
    }

    const timer = setTimeout(() => {
      if (!finish()) return;
      const error = new DOMException(`Preview timed out after ${timeoutMs} ms`, "TimeoutError");
      controller.abort(error);
      reject(error);
    }, timeoutMs);

    // Publish the new task before aborting: an abort listener can cancel or start another task.
    cancelCurrent = abort;
    previous?.();
    if (cancelCurrent === abort) void execute();
    return promise;
  }

  function cancel(): void {
    const current = cancelCurrent;
    cancelCurrent = undefined;
    current?.();
  }

  return { run, cancel };
}
