import { render } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { StarMapSchema, TimelineSchema, type ViewerStarMap, type ViewerTimeline } from "../../schemas/viewer.ts";
import { getJson } from "./api.ts";
import { Inspector } from "./inspector.tsx";
import { StarMap } from "./star-map.tsx";
import { createTaskScope, projectGraph, selectDeliveries } from "./state.ts";
import { Timeline } from "./timeline.tsx";
import "./app.css";

type Load<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error"; message: string };

function Viewer() {
  const [timelineLoad, setTimelineLoad] = useState<Load<ViewerTimeline>>({ status: "loading" });
  const [graphLoad, setGraphLoad] = useState<Load<ViewerStarMap>>({ status: "loading" });
  const [selection, setSelection] = useState<readonly string[]>([]);
  const [collapsed, setCollapsed] = useState(false);
  const [chapterLine, setChapterLine] = useState<number | null>(null);
  const [hoverDelivery, setHoverDelivery] = useState<string | null>(null);
  const [deliveryJump, setDeliveryJump] = useState<{ folder: string } | null>(null);
  const [activeNode, setActiveNode] = useState<string | null>(null);
  const [showTrials, setShowTrials] = useState(false);
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [timelineTasks] = useState(createTaskScope);
  const [graphTasks] = useState(createTaskScope);

  function loadGraph(focus: string | null) {
    setGraphLoad({ status: "loading" });
    const url = `/api/star-map?${new URLSearchParams({ focus: focus ?? "" })}`;
    void graphTasks.run((signal) => getJson(url, StarMapSchema, signal)).then((graph) => {
      if (graph !== undefined) setGraphLoad({ status: "ready", data: graph });
    }, (error: unknown) => setGraphLoad({
      status: "error", message: error instanceof Error ? error.message : "Unable to read the Star-Map",
    }));
  }

  function loadTimeline() {
    setTimelineLoad({ status: "loading" });
    void timelineTasks.run((signal) => getJson("/api/timeline", TimelineSchema, signal)).then((timeline) => {
      if (timeline === undefined) return;
      setTimelineLoad({ status: "ready", data: timeline });
      setSelection(timeline.focus === null ? [] : [timeline.focus]);
      loadGraph(timeline.focus);
    }, (error: unknown) => setTimelineLoad({
      status: "error", message: error instanceof Error ? error.message : "Unable to read the Timeline",
    }));
  }

  useEffect(() => {
    loadTimeline();
    return () => {
      timelineTasks.cancel();
      graphTasks.cancel();
    };
  }, []);

  function chooseDelivery(folder: string, additive: boolean) {
    setDeliveryJump(null);
    const next = selectDeliveries(selection, folder, additive);
    if (next.length === selection.length && next.every((id, index) => id === selection[index])) return;
    setSelection(next);
    setActiveNode(null);
    if (next[0] !== selection[0]) loadGraph(next[0] ?? null);
  }

  function highlightDelivery(folder: string) {
    setDeliveryJump({ folder });
    setCollapsed(false);
  }

  function toggleTrial(pkgId: string) {
    setExpanded((old) => {
      const next = new Set(old);
      if (!next.delete(pkgId)) next.add(pkgId);
      return next;
    });
  }

  const timeline = timelineLoad.status === "ready" ? timelineLoad.data : null;
  const focusedDelivery = selection[0] ?? null;
  const graph = graphLoad.status === "ready" && graphLoad.data.focus === focusedDelivery ? graphLoad.data : null;
  const projection = useMemo(() => {
    if (graph === null || timeline === null) return null;
    return projectGraph(graph, selection, expanded, showTrials, timeline.slots);
  }, [graph, selection, expanded, showTrials, timeline]);
  const node = activeNode === null ? undefined : graph?.nodes.find((item) => item.pkgId === activeNode);
  const deliveryTitles = useMemo(() => {
    const titles = new Map<string, string>();
    for (const item of timeline?.deliveries ?? []) if (selection.includes(item.folder)) titles.set(item.folder, item.title);
    return titles;
  }, [timeline, selection]);
  const deliveryTargets = useMemo(() => new Map(timeline?.deliveries.map((item) => [item.folder, item.pkgId])), [timeline]);
  const highlighted = useMemo(() => {
    const chapter = timeline?.chapters.find((item) => item.lineNumber === chapterLine);
    const folders = new Set(chapter?.deliveryRefs);
    if (deliveryJump !== null) folders.add(deliveryJump.folder);
    if (hoverDelivery !== null) folders.add(hoverDelivery);
    return folders;
  }, [timeline, chapterLine, deliveryJump, hoverDelivery]);

  return (
    <div class="viewer-shell">
      <header class="viewer-header">
        <div class="viewer-identity">
          <span class="viewer-wordmark">WPKG <span>VIEWER</span></span>
          <span class="viewer-project-name" title={timeline?.project}>{timeline?.project ?? "Work Package"}</span>
        </div>
        <span class="viewer-readonly">Read-only</span>
      </header>
      {timeline === null ? (
        <main class="viewer-message">
          {timelineLoad.status === "error" ? <div role="alert">
            <p>{timelineLoad.message}</p><button type="button" onClick={loadTimeline}>Retry Timeline</button>
          </div> : <p role="status">Loading Project Timeline…</p>}
        </main>
      ) : (
        <div class="viewer-workspace">
          <Timeline timeline={timeline} collapsed={collapsed} selection={selection} highlighted={highlighted} jumpTo={deliveryJump}
            chapter={chapterLine} onCollapse={() => { setCollapsed(!collapsed); setHoverDelivery(null); }}
            onDelivery={chooseDelivery} onChapter={setChapterLine} onHoverDelivery={setHoverDelivery} />
          <main class="viewer-graph" aria-labelledby="viewer-graph-title">
            <div class="viewer-graph-toolbar">
              <div>
                <h1 id="viewer-graph-title">Star-Map</h1>
                <p>{focusedDelivery === null ? "Project lineage" : selection.length === 1
                  ? deliveryTitles.get(focusedDelivery) : `${selection.length} Deliveries overlaid`}</p>
              </div>
              <label class="viewer-trials-toggle">
                <input type="checkbox" checked={showTrials} onChange={(event) => setShowTrials(event.currentTarget.checked)} />
                Show trials
              </label>
            </div>
            <div class="viewer-graph-surface">
              {projection === null ? (
                <div class="viewer-message">
                  {graphLoad.status === "error" ? <div role="alert">
                    <p>{graphLoad.message}</p>
                    <button type="button" onClick={() => loadGraph(focusedDelivery)}>Retry Star-Map</button>
                  </div> : <p role="status">Loading Star-Map…</p>}
                </div>
              ) : projection.nodes.length === 0 ? (
                <p class="viewer-message">{focusedDelivery === null ? "No Packages to display." : "No Packages found for the selected Deliveries."}</p>
              ) : (
                <StarMap {...projection} expanded={expanded} showTrials={showTrials} selected={activeNode}
                  highlightedDeliveries={highlighted} deliveryTitles={deliveryTitles} deliveryTargets={deliveryTargets}
                  onSelect={(item) => setActiveNode(item.pkgId)} onToggleTrial={toggleTrial} onDelivery={highlightDelivery} />
              )}
            </div>
          </main>
          {node !== undefined && <Inspector key={node.packagePath} node={node} selection={selection}
            onClose={() => setActiveNode(null)} onInput={(pkgId) => {
              if (graph?.nodes.some((item) => item.pkgId === pkgId)) setActiveNode(pkgId);
            }} />}
        </div>
      )}
    </div>
  );
}

const root = document.getElementById("viewer");
if (root === null) throw new Error("Missing Viewer root");
render(<Viewer />, root);
