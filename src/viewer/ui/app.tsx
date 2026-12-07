import { render } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { StarMapSchema, TimelineSchema, ViewerProjectsSchema, type ViewerStarMap, type ViewerTimeline } from "../../schemas/viewer.ts";
import { projectHref } from "../routes.ts";
import { documentProject, getJson, projectApiUrl } from "./api.ts";
import { Inspector } from "./inspector.tsx";
import { StarMap } from "./star-map.tsx";
import { createTaskScope, initialTimelineTab, projectGraph, resolveSlotMember, selectDeliveries, type TimelineTab } from "./state.ts";
import { Timeline } from "./timeline.tsx";
import "./app.css";

type Load<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error"; message: string };
const NO_DELIVERY_SELECTION: readonly string[] = [];

function Viewer() {
  const [timelineLoad, setTimelineLoad] = useState<Load<ViewerTimeline>>({ status: "loading" });
  const [graphLoad, setGraphLoad] = useState<Load<ViewerStarMap>>({ status: "loading" });
  const [selection, setSelection] = useState<readonly string[]>([]);
  const [slotFocus, setSlotFocus] = useState<string | null>(null);
  const [tab, setTab] = useState<TimelineTab>("all");
  const [collapsed, setCollapsed] = useState(false);
  const [chapterLine, setChapterLine] = useState<number | null>(null);
  const [hoverDelivery, setHoverDelivery] = useState<string | null>(null);
  const [deliveryJump, setDeliveryJump] = useState<{ folder: string; focus?: true } | null>(null);
  const [activeNode, setActiveNode] = useState<string | null>(null);
  const [showTrials, setShowTrials] = useState(false);
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [timelineTasks] = useState(createTaskScope);
  const [graphTasks] = useState(createTaskScope);

  function loadGraph(focus: string | null, memberPkgId?: string) {
    setGraphLoad({ status: "loading" });
    const url = projectApiUrl(`star-map?${new URLSearchParams({ focus: focus ?? "" })}`);
    void graphTasks.run((signal) => getJson(url, StarMapSchema, signal)).then((graph) => {
      if (graph === undefined) return;
      const { focusedSlot } = graph;
      if (focusedSlot !== undefined) {
        setTimelineLoad((load) => load.status === "ready" ? {
          status: "ready", data: {
            ...load.data, slots: load.data.slots.map((slot) => slot.slot === focusedSlot.slot ? focusedSlot : slot),
          },
        } : load);
        setActiveNode(resolveSlotMember(graph, memberPkgId));
      }
      setGraphLoad({ status: "ready", data: graph });
    }, (error: unknown) => setGraphLoad({
      status: "error", message: error instanceof Error ? error.message : "Unable to read the Star-Map",
    }));
  }

  function loadTimeline() {
    setTimelineLoad({ status: "loading" });
    void timelineTasks.run((signal) => getJson(projectApiUrl("timeline"), TimelineSchema, signal)).then((timeline) => {
      if (timeline === undefined) return;
      const initialTab = initialTimelineTab(timeline);
      const delivery = initialTab === "dispatched"
        ? timeline.deliveries.find(({ dispatches }) => dispatches.length > 0)?.folder ?? null
        : timeline.focus;
      const slot = initialTab === "slots" ? timeline.slots.find(({ targetTitle }) => targetTitle !== null)?.slot ?? null : null;
      setTimelineLoad({ status: "ready", data: timeline });
      setTab(initialTab);
      setSelection(delivery === null ? NO_DELIVERY_SELECTION : [delivery]);
      setSlotFocus(slot);
      loadGraph(slot === null ? delivery : `slot:${slot}`);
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
    if (slotFocus === null && next.length === selection.length && next.every((id, index) => id === selection[index])) return;
    setSelection(next);
    setSlotFocus(null);
    setActiveNode(null);
    if (slotFocus !== null || next[0] !== selection[0]) loadGraph(next[0] ?? null);
  }

  function chooseTab(next: TimelineTab) {
    setTab(next);
    setDeliveryJump(null);
    setHoverDelivery(null);
    if (next !== "slots" && slotFocus !== null) {
      setSlotFocus(null);
      setActiveNode(null);
      loadGraph(selection[0] ?? null);
    }
  }

  function chooseSlot(slot: ViewerTimeline["slots"][number], memberPkgId?: string) {
    if (slot.targetTitle === null) return;
    if (slotFocus === slot.slot) {
      if (memberPkgId === undefined) return;
      if (graph !== null) {
        setActiveNode(resolveSlotMember(graph, memberPkgId));
        return;
      }
    }
    setSlotFocus(slot.slot);
    setActiveNode(null);
    setDeliveryJump(null);
    setHoverDelivery(null);
    loadGraph(`slot:${slot.slot}`, memberPkgId);
  }

  function openDispatchedDelivery(folder: string) {
    chooseDelivery(folder, false);
    setTab("dispatched");
    setDeliveryJump({ folder, focus: true });
  }

  function highlightDelivery(folder: string) {
    const sent = (timeline?.deliveries.find((delivery) => delivery.folder === folder)?.dispatches.length ?? 0) > 0;
    if (tab === "slots") setTab(sent ? "dispatched" : "all");
    else if (tab === "dispatched" && !sent) setTab("all");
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
  const graphFocus = slotFocus === null ? focusedDelivery : `slot:${slotFocus}`;
  const graph = graphLoad.status === "ready" && graphLoad.data.focus === graphFocus ? graphLoad.data : null;
  const focusedSlot = graph?.focusedSlot;
  const activeDeliveries = slotFocus === null ? selection : NO_DELIVERY_SELECTION;
  const projection = useMemo(() => {
    if (graph === null || timeline === null) return null;
    return projectGraph(graph, selection, expanded, showTrials, timeline.slots.filter(({ targetTitle }) => targetTitle !== null));
  }, [graph, selection, expanded, showTrials, timeline]);
  const node = activeNode === null ? undefined : graph?.nodes.find((item) => item.pkgId === activeNode);
  const deliveryTitles = useMemo(() => {
    const titles = new Map<string, string>();
    for (const item of timeline?.deliveries ?? []) if (activeDeliveries.includes(item.folder)) titles.set(item.folder, item.title);
    return titles;
  }, [timeline, activeDeliveries]);
  const deliveryTargets = useMemo(() => new Map(timeline?.deliveries.map((item) => [item.folder, item.pkgId])), [timeline]);
  const highlighted = useMemo(() => {
    if (slotFocus !== null) return new Set<string>();
    const chapter = tab === "all" ? timeline?.chapters.find((item) => item.lineNumber === chapterLine) : undefined;
    const folders = new Set(chapter?.deliveryRefs);
    if (deliveryJump !== null) folders.add(deliveryJump.folder);
    if (hoverDelivery !== null) folders.add(hoverDelivery);
    return folders;
  }, [timeline, tab, slotFocus, chapterLine, deliveryJump, hoverDelivery]);

  return (
    <>
      {timeline === null ? (
        <main class="viewer-message">
          {timelineLoad.status === "error" ? <div role="alert">
            <p>{timelineLoad.message}</p><button type="button" onClick={loadTimeline}>Retry Timeline</button>
          </div> : <p role="status">Loading Project Timeline…</p>}
        </main>
      ) : (
        <div class="viewer-workspace">
          <Timeline timeline={timeline} tab={tab} collapsed={collapsed} selection={activeDeliveries} highlighted={highlighted}
            jumpTo={deliveryJump} chapter={chapterLine} focusedSlot={slotFocus} activeNode={activeNode}
            onCollapse={() => { setCollapsed(!collapsed); setHoverDelivery(null); }}
            onTab={chooseTab} onDelivery={chooseDelivery} onChapter={setChapterLine} onHoverDelivery={setHoverDelivery}
            onSlot={chooseSlot} onDispatchedDelivery={openDispatchedDelivery} />
          <main class="viewer-graph" aria-labelledby="viewer-graph-title">
            <div class="viewer-graph-toolbar">
              <div>
                <h1 id="viewer-graph-title">Star-Map</h1>
                <p>{slotFocus !== null ? `Current Slot · ${slotFocus}${focusedSlot === undefined ? "" : ` · ${focusedSlot.targetTitle}`}`
                  : focusedDelivery === null ? "Project lineage" : selection.length === 1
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
                    <button type="button" onClick={() => loadGraph(graphFocus)}>Retry Star-Map</button>
                  </div> : <p role="status">Loading Star-Map…</p>}
                </div>
              ) : projection.nodes.length === 0 ? (
                <p class="viewer-message">{slotFocus !== null ? "No Packages found for the selected Current Slot."
                  : focusedDelivery === null ? "No Packages to display." : "No Packages found for the selected Deliveries."}</p>
              ) : (
                <StarMap {...projection} expanded={expanded} showTrials={showTrials} selected={activeNode}
                  highlightedDeliveries={highlighted} deliveryTitles={deliveryTitles} deliveryTargets={deliveryTargets}
                  onSelect={(item) => setActiveNode(item.pkgId)} onToggleTrial={toggleTrial} onDelivery={highlightDelivery} />
              )}
            </div>
          </main>
          {node !== undefined && <Inspector key={node.packagePath} node={node} selection={activeDeliveries}
            onClose={() => setActiveNode(null)} onInput={(pkgId) => {
              if (graph?.nodes.some((item) => item.pkgId === pkgId)) setActiveNode(pkgId);
            }} />}
        </div>
      )}
    </>
  );
}

function ProjectIndex({ load, onRetry }: { load: Load<string[]>; onRetry: () => void }) {
  return <main class="viewer-index">
    <h1>Projects</h1>
    {load.status === "loading" ? <p role="status">Loading Projects…</p>
      : load.status === "error" ? <div role="alert">
        <p>{load.message}</p><button type="button" onClick={onRetry}>Retry Projects</button>
      </div>
      : load.data.length === 0 ? <p>No Projects found.</p>
      : <ul>{load.data.map((project) => <li key={project}><a href={projectHref(project)}>{project}</a></li>)}</ul>}
  </main>;
}

function App() {
  const [projectsLoad, setProjectsLoad] = useState<Load<string[]>>({ status: "loading" });
  const [projectsTasks] = useState(createTaskScope);

  function loadProjects() {
    setProjectsLoad({ status: "loading" });
    void projectsTasks.run((signal) => getJson("/api/projects", ViewerProjectsSchema, signal)).then((result) => {
      if (result !== undefined) setProjectsLoad({ status: "ready", data: result.projects.sort() });
    }, (error: unknown) => setProjectsLoad({
      status: "error", message: error instanceof Error ? error.message : "Unable to list Projects",
    }));
  }

  useEffect(() => {
    loadProjects();
    return () => projectsTasks.cancel();
  }, []);

  const project = documentProject;
  const projects = projectsLoad.status === "ready" ? projectsLoad.data : undefined;
  return <div class="viewer-shell">
    <header class="viewer-header">
      <div class="viewer-identity">
        <span class="viewer-wordmark">WPKG <span>VIEWER</span></span>
        {project !== null && <nav class="viewer-project-nav" aria-label="Project navigation">
          <a href="/">All Projects</a>
          <select aria-label="Project" value={project} disabled={projects === undefined}
            title={projectsLoad.status === "error" ? projectsLoad.message : project}
            onChange={(event) => {
              const next = event.currentTarget.value;
              if (next !== project) window.location.assign(projectHref(next));
            }}>
            {!projects?.includes(project) && <option value={project}>{project}</option>}
            {projects?.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </nav>}
      </div>
      <span class="viewer-readonly">Read-only</span>
    </header>
    {project === null ? <ProjectIndex load={projectsLoad} onRetry={loadProjects} /> : <Viewer />}
  </div>;
}

const root = document.getElementById("viewer");
if (root === null) throw new Error("Missing Viewer root");
render(<App />, root);
