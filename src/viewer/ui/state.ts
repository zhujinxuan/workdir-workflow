import type { ViewerEdge, ViewerNode, ViewerStarMap } from "../../schemas/viewer.ts";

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
): { nodes: ViewerNode[]; edges: ViewerEdge[]; shared: ReadonlySet<string>; folds: ReadonlyMap<string, number> } {
  const selected = new Set(selection);
  if (selected.size === 0 && graph.focus !== null) selected.add(graph.focus);

  const packages = new Map<string, ViewerNode>();
  for (const node of graph.nodes) {
    if (!packages.has(node.pkgId)) packages.set(node.pkgId, node);
  }
  const inputs = new Map<string, string[]>();
  const previous = new Map<string, string>();
  for (const edge of graph.edges) {
    if (!packages.has(edge.from) || !packages.has(edge.to)) continue;
    if (edge.kind === "revised_from") {
      previous.set(edge.to, edge.from);
    } else {
      const upstream = inputs.get(edge.to);
      if (upstream === undefined) inputs.set(edge.to, [edge.from]);
      else upstream.push(edge.from);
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

  if (base.size === 0) {
    // Current tips are neither consumed as inputs nor superseded by a revision.
    const upstream = new Set(previous.values());
    for (const inputIds of inputs.values()) for (const id of inputIds) upstream.add(id);
    for (const id of packages.keys()) {
      if (!upstream.has(id)) addInputLineage(id, base);
    }
    // A cycle of revision hints need not make a Project disappear.
    if (base.size === 0) for (const id of packages.keys()) base.add(id);
  }

  const visible = showTrials || expanded.size > 0 ? new Set(base) : base;
  if (showTrials) {
    // The Set also visits lineage newly discovered while unfolding the selected branches.
    for (const id of visible) {
      const prior = previous.get(id);
      if (prior !== undefined) addInputLineage(prior, visible);
    }
  } else if (expanded.size > 0) {
    const traced = new Set<string>();
    for (const id of visible) {
      if (!expanded.has(id)) continue;
      for (let prior = previous.get(id); prior !== undefined && !traced.has(prior); prior = previous.get(prior)) {
        traced.add(prior);
        addInputLineage(prior, visible);
      }
    }
  }

  const nodes = [...packages.values()].filter((node) => visible.has(node.pkgId))
    .sort((a, b) => a.depth - b.depth || compareText(a.pkgId, b.pkgId));
  const folds = new Map<string, number>();
  const scannedTrials = new Set<string>();
  for (const { pkgId } of nodes) {
    if (!base.has(pkgId) || !previous.has(pkgId)) continue;
    scannedTrials.clear();
    scannedTrials.add(pkgId);
    // Count against the active Delivery graph, so expanded pills can still be collapsed.
    let count = 0;
    for (let prior = previous.get(pkgId); prior !== undefined && !scannedTrials.has(prior); prior = previous.get(prior)) {
      scannedTrials.add(prior);
      if (!base.has(prior)) count += 1;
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
