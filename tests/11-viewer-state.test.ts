import { expect, test } from "bun:test";
import type { ViewerEdge, ViewerNode, ViewerStarMap } from "../src/schemas/viewer.ts";
import { createTaskScope, initialPopover, projectGraph, reducePopover, selectDeliveries } from "../src/viewer/ui/state.ts";

test("Delivery selection keeps the newest active folder primary without toggling away the last one", () => {
  const focused = selectDeliveries([], "first", false);
  const overlay = selectDeliveries(selectDeliveries(focused, "second", true), "third", true);

  expect(focused).toEqual(["first"]);
  expect(overlay).toEqual(["third", "second", "first"]);
  expect(selectDeliveries(overlay, "second", true)).toEqual(["third", "first"]);
  expect(selectDeliveries(overlay, "third", true)).toEqual(["second", "first"]);
  expect(selectDeliveries(overlay, "second", false)).toEqual(["second"]);
  expect(selectDeliveries(focused, "first", true)).toEqual(["first"]);
});

const id = (hex: string) => `sha256:${hex.repeat(64)}`;

function node(hex: string, depth: number, deliveryFolders: string[] = [], trials: string[] = []): ViewerNode {
  const packagePath = `case/store/${hex}`;
  return {
    pkgId: id(hex), title: hex, slug: hex, caseName: "case", cases: ["case"],
    role: depth === 0 ? "source" : "build",
    packagePath, specPath: null, manifestPath: `${packagePath}/manifest.json`, readmePath: null,
    inputs: {}, outputs: [], depth, deep: false, hermeticity: "pure", dehydrated: false,
    deliveryFolders, trialPkgIds: trials.map(id), foldedTrialCount: trials.length, verifications: [],
  };
}

const input = (from: string, to: string, slot: string): ViewerEdge =>
  ({ from: id(from), to: id(to), kind: "input", slot });
const revision = (from: string, to: string): ViewerEdge =>
  ({ from: id(from), to: id(to), kind: "revised_from" });

const leftInput = input("a", "e", "primary");
const overlayGraph: ViewerStarMap = {
  focus: "left",
  nodes: [
    node("f", 2, ["right"], ["9"]), node("b", 0), node("d", 1, ["right", "other"], ["c"]),
    node("1", 2, ["other"]), node("e", 2, ["left"], ["c"]), node("c", 1), node("2", 1, [], ["c"]),
    node("a", 0, ["left", "right", "other"]), node("9", 1),
  ],
  edges: [
    revision("d", "e"), input("b", "c", "older-data"), input("d", "f", "accepted-trial"),
    input("a", "e", "alternate"), leftInput, input("a", "d", "baseline"), input("d", "1", "trial"),
    revision("2", "d"), revision("c", "2"), input("a", "f", "baseline"),
    input("b", "9", "trial-data"), revision("9", "f"),
  ],
};

const packageIds = (graph: Pick<ViewerStarMap, "nodes">) => graph.nodes.map(({ pkgId }) => pkgId);

test("the focused Delivery folds only unreferenced trials, not other Deliveries or Current Slots", () => {
  const focused = projectGraph(overlayGraph, [], new Set(), false, [{ pkg_id: id("2") }]);
  expect(packageIds(focused)).toEqual(["a", "e"].map(id));
  expect(focused.shared.size).toBe(0);
  expect([...focused.folds]).toEqual([[id("e"), 1]]);
  expect(focused.edges).toEqual([input("a", "e", "alternate"), leftInput]);
});

test("an explicit overlay converges once per Package and includes the previously delivered revision", () => {
  const graph: ViewerStarMap = {
    ...overlayGraph,
    nodes: [...overlayGraph.nodes, node("a", 0, ["left", "right", "other"])].reverse(),
    edges: [...overlayGraph.edges, leftInput, input("0", "e", "missing")].reverse(),
  };
  const overlay = projectGraph(graph, ["right", "left", "left"], new Set(), false, []);
  expect(packageIds(overlay)).toEqual(["a", "d", "e", "f"].map(id));
  expect([...overlay.shared]).toEqual([id("a")]);
  expect(overlay.folds.get(id("e"))).toBe(1);
  expect(overlay.edges).toEqual([
    input("a", "d", "baseline"), input("a", "e", "alternate"), leftInput, revision("d", "e"),
    input("d", "f", "accepted-trial"), input("a", "f", "baseline"),
  ]);
  expect(overlay).toEqual(projectGraph(overlayGraph, ["left", "right"], new Set(), false, []));
});

test("a per-Package expansion restores the transitive prior trials and their actual input lineage", () => {
  const expanded = projectGraph(overlayGraph, ["left", "right"], new Set([id("e")]), false, []);
  expect(packageIds(expanded)).toEqual(["a", "b", "c", "d", "e", "f"].map(id));
  expect([...expanded.shared]).toEqual([id("a")]);
  expect(expanded.folds.get(id("e"))).toBe(1);
  expect(expanded.edges).toContainEqual(input("b", "c", "older-data"));
  expect(expanded.edges).not.toContainEqual(revision("2", "d"));
  const expandedLeftOnly = projectGraph(overlayGraph, ["left"], new Set([id("e")]), false, []);
  expect(packageIds(expandedLeftOnly)).toEqual(["a", "b", "c", "e"].map(id));
  expect(expandedLeftOnly.edges).not.toContainEqual(revision("d", "e"));
});

test("global expansion adds every selected branch's trials without adding an unrelated Delivery", () => {
  const slots = [{ pkg_id: id("2") }];
  const expanded = projectGraph(overlayGraph, ["left", "right"], new Set(), true, slots);
  expect(packageIds(expanded)).toEqual(["a", "b", "9", "c", "d", "e", "f"].map(id));
  expect(expanded.edges).toContainEqual(input("b", "9", "trial-data"));
  expect(expanded.edges).toContainEqual(revision("9", "f"));
  expect([...expanded.shared]).toEqual([id("a")]);
  expect(packageIds(projectGraph(overlayGraph, ["left"], new Set(), true, slots))).toEqual(["a", "b", "c", "e"].map(id));
});

test("a selected Delivery with no available Packages does not fall back to other Deliveries or Current Slots", () => {
  const graph = { ...overlayGraph, focus: "unavailable" };
  const focused = projectGraph(graph, ["unavailable"], new Set(), true, [{ pkg_id: id("2") }]);
  expect(focused.nodes).toEqual([]);
  expect(focused.edges).toEqual([]);
});

test("a Project without Deliveries starts at its inferred tips and folds unreferenced revision history", () => {
  const graph: ViewerStarMap = {
    focus: null,
    nodes: [node("d", 1, [], ["c"]), node("c", 1), node("b", 0), node("a", 0), node("1", 0)],
    edges: [input("a", "d", "current-data"), input("b", "c", "historical-data"), revision("c", "d")],
  };
  const current = projectGraph(graph, [], new Set(), false, []);
  expect(packageIds(current)).toEqual(["1", "a", "d"].map(id));
  expect([...current.folds]).toEqual([[id("d"), 1]]);
  expect(current.shared.size).toBe(0);
  expect(current.edges).toEqual([input("a", "d", "current-data")]);
  expect(packageIds(projectGraph(graph, [], new Set(), true, []))).toEqual(["1", "a", "b", "c", "d"].map(id));
});

test("without Deliveries, a superseded Current Slot target and its inputs are visible without unfolding trials", () => {
  const graph: ViewerStarMap = {
    focus: null,
    nodes: [node("d", 1), node("c", 2), node("b", 1), node("a", 0), node("1", 0)],
    edges: [
      input("1", "d", "new-data"), revision("c", "d"),
      input("b", "c", "baseline"), input("a", "b", "original-data"),
    ],
  };
  const slots = [{ pkg_id: id("c") }];
  const current = projectGraph(graph, [], new Set(), false, slots);
  expect(packageIds(current)).toEqual(["1", "a", "b", "d", "c"].map(id));
  expect(current.edges).toEqual([
    input("a", "b", "original-data"), input("b", "c", "baseline"),
    input("1", "d", "new-data"), revision("c", "d"),
  ]);
  expect(current.folds.size).toBe(0);
  expect(projectGraph(graph, [], new Set(), true, slots)).toEqual(current);
});

test("re-entering a dispatch popover renews its leave grace and supersedes old timers", () => {
  const first = reducePopover(initialPopover, { type: "enter", folder: "left" });
  const returned = reducePopover(first, { type: "enter", folder: "left" });
  expect(reducePopover(returned, { type: "expire", revision: first.revision })).toEqual(returned);

  const next = reducePopover(returned, { type: "enter", folder: "right" });
  expect(reducePopover(next, { type: "expire", revision: returned.revision })).toEqual(next);
  expect(reducePopover(next, { type: "expire", revision: next.revision })).toMatchObject({
    folder: null, pinned: false,
  });
});

test("pinned dispatch history ignores hover and expiry; a second click on the same pin closes it", () => {
  const hover = reducePopover(initialPopover, { type: "enter", folder: "left" });
  const pin = reducePopover(hover, { type: "pin", folder: "left" });
  expect(pin).toMatchObject({ folder: "left", pinned: true });
  expect(reducePopover(pin, { type: "enter", folder: "right" })).toEqual(pin);
  expect(reducePopover(pin, { type: "expire", revision: pin.revision })).toEqual(pin);
  expect(reducePopover(pin, { type: "pin", folder: "left" })).toMatchObject({
    folder: null, pinned: false,
  });

  const otherPin = reducePopover(pin, { type: "pin", folder: "right" });
  expect(otherPin).toMatchObject({ folder: "right", pinned: true });
  expect(reducePopover(otherPin, { type: "close" })).toMatchObject({ folder: null, pinned: false });
});

test("a newer preview aborts the previous one and suppresses its stale rejection", async () => {
  const scope = createTaskScope();
  const started = Promise.withResolvers<AbortSignal>();
  const stale = Promise.withResolvers<string>();
  const previous = scope.run((signal) => {
    started.resolve(signal);
    return stale.promise;
  });
  const signal = await started.promise;

  const current = scope.run(async () => "selected preview");
  expect(signal.aborted).toBe(true);
  stale.reject(new Error("Previous preview failed during shutdown"));
  expect(await previous).toBeUndefined();
  expect(await current).toBe("selected preview");
});

test("cancel settles obsolete work even if it ignores abort and eventually returns a response", async () => {
  const scope = createTaskScope();
  const started = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<string>();
  const obsolete = scope.run((signal) => {
    started.resolve(signal);
    return late.promise;
  });
  const signal = await started.promise;

  scope.cancel();
  expect(signal.aborted).toBe(true);
  expect(await obsolete).toBeUndefined();
  late.resolve("obsolete preview");
  expect(await scope.run(async () => "new preview")).toBe("new preview");
});

test("a preview deadline aborts and rejects distinctly even when work never settles", async () => {
  const scope = createTaskScope();
  const started = Promise.withResolvers<AbortSignal>();
  const pending = scope.run((signal) => {
    started.resolve(signal);
    return Promise.withResolvers<string>().promise;
  }, 10);

  const failure = await pending.catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(DOMException);
  expect(failure).toHaveProperty("name", "TimeoutError");
  expect((await started.promise).aborted).toBe(true);

  const cause = new Error("Preview could not parse the file");
  await expect(scope.run(async () => { throw cause; })).rejects.toBe(cause);
});
