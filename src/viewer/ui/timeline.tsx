import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";
import type { ViewerTimeline } from "../../schemas/viewer.ts";
import { handoff } from "./api.ts";
import { CurrentSlots } from "./current-slots.tsx";
import {
  deliveryStatus, filterTimelineDeliveries, initialPopover, POPOVER_GRACE_MS, reducePopover,
  type AllDeliveryFilter, type DispatchFilter, type TimelineTab,
} from "./state.ts";
import "./timeline.css";

type Delivery = ViewerTimeline["deliveries"][number];
type Chapter = ViewerTimeline["chapters"][number];
type Slot = ViewerTimeline["slots"][number];

interface TimelineProps {
  timeline: ViewerTimeline;
  tab: TimelineTab;
  collapsed: boolean;
  selection: readonly string[];
  highlighted: ReadonlySet<string>;
  jumpTo: { readonly folder: string; readonly focus?: true } | null;
  chapter: number | null;
  focusedSlot: string | null;
  activeNode: string | null;
  onCollapse: () => void;
  onTab: (tab: TimelineTab) => void;
  onDelivery: (folder: string, additive: boolean) => void;
  onChapter: (line: number | null) => void;
  onHoverDelivery: (folder: string | null) => void;
  onSlot: (slot: Slot, memberPkgId?: string) => void;
  onDispatchedDelivery: (folder: string) => void;
}

type TimelineEntry =
  | { kind: "chapter"; date: string; chapter: Chapter }
  | { kind: "delivery"; date: string; timestamp: number; delivery: Delivery };

type DispatchPosition = {
  left: string;
  top: string;
  bottom: string;
  "--dispatch-available-height": string | undefined;
};

const naturalOrder = new Intl.Collator("en", { numeric: true });
const TABS: readonly { id: TimelineTab; label: string }[] = [
  { id: "dispatched", label: "已发送" }, { id: "slots", label: "当前基线" }, { id: "all", label: "全部" },
];
const ALL_FILTERS: readonly { id: AllDeliveryFilter; label: string }[] = [
  { id: "all", label: "全部" }, { id: "hide-do-not-send", label: "隐藏明确不发送" }, { id: "pending", label: "仅待发" },
];
const STATUS_LABEL = { dispatched: "已发送", pending: "待发", "do-not-send": "明确不发送" };
const NO_DISPATCH_FILTER: DispatchFilter = { recipient: "", channel: "", query: "" };
const NO_DELIVERIES: readonly Delivery[] = [];

function orderTimeline(deliveries: readonly Delivery[], chapters: readonly Chapter[]): TimelineEntry[] {
  const entries: TimelineEntry[] = chapters.map((chapter) => ({
    kind: "chapter", date: chapter.headingDate, chapter,
  }));
  for (const delivery of deliveries) {
    const timestamp = Date.parse(delivery.createdAt);
    entries.push({ kind: "delivery", date: new Date(timestamp).toISOString().slice(0, 10), timestamp, delivery });
  }
  return entries.sort((a, b) => {
    if (a.date !== b.date) {
      // Month-only headings introduce their month; day headings introduce their day.
      if (b.date.startsWith(a.date)) return -1;
      if (a.date.startsWith(b.date)) return 1;
      return a.date > b.date ? -1 : 1;
    }
    if (a.kind === "chapter") return b.kind === "chapter" ? a.chapter.lineNumber - b.chapter.lineNumber : -1;
    if (b.kind === "chapter") return 1;
    return b.timestamp - a.timestamp || naturalOrder.compare(a.delivery.folder, b.delivery.folder);
  });
}

function DeliveryChoice({ delivery, checked, onDelivery }: {
  delivery: Delivery;
  checked: boolean;
  onDelivery: TimelineProps["onDelivery"];
}) {
  const status = deliveryStatus(delivery);
  return (
    <div class="timeline-choice">
      <input
        type="checkbox"
        aria-label={`Include ${delivery.title} in comparison`}
        checked={checked}
        onChange={() => onDelivery(delivery.folder, true)}
      />
      <button
        class="timeline-delivery-title"
        type="button"
        title={delivery.title}
        onClick={(event) => onDelivery(delivery.folder, event.ctrlKey || event.metaKey)}
      >
        {delivery.title}
      </button>
      <span class="timeline-status" data-status={status}>{STATUS_LABEL[status]}</span>
    </div>
  );
}

function DispatchRecords({ delivery, openExplorer }: { delivery: Delivery; openExplorer: (path: string) => void }) {
  return (
    <ol class="timeline-dispatch-records">
      {delivery.dispatches.map((record) => {
        const bundleName = record.bundle_file?.split(/[/\\]/).at(-1);
        const label = record.time_basis === undefined ? "Registered " : record.time_basis === "approximate" ? "≈ " : "";
        return (
          <li key={record.id}>
            <strong>{record.recipient}</strong>
            <div class="timeline-dispatch-meta">
              {record.channel} · {record.sent_at === null ? "Send time unknown" : (
                <time dateTime={record.sent_at}>{label}{new Date(record.sent_at).toISOString().slice(0, 16).replace("T", " ")} UTC</time>
              )} · {record.operator}
            </div>
            {record.note && <p class="timeline-dispatch-note">{record.note}</p>}
            {bundleName && (
              record.pruned ? (
                <div class="timeline-pruned">
                  <span><s>{bundleName}</s> (pruned)</span>
                  <button type="button" onClick={() => openExplorer(record.explorerPath)}>Open deliverable/ instead</button>
                </div>
              ) : (
                <button class="timeline-bundle" type="button" onClick={() => openExplorer(record.explorerPath)}>
                  Locate {bundleName}{record.included_verify ? " (+ Verify)" : ""}
                </button>
              )
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function Timeline({
  timeline, tab, collapsed, selection, highlighted, jumpTo, chapter, focusedSlot, activeNode,
  onCollapse, onTab, onDelivery, onChapter, onHoverDelivery, onSlot, onDispatchedDelivery,
}: TimelineProps) {
  const [allFilter, setAllFilter] = useState<AllDeliveryFilter>("all");
  const [dispatchFilter, setDispatchFilter] = useState(NO_DISPATCH_FILTER);
  const dispatchOptions = useMemo(() => {
    const recipients = new Set<string>();
    const channels = new Set<string>();
    for (const { dispatches } of timeline.deliveries) {
      for (const { recipient, channel } of dispatches) {
        recipients.add(recipient);
        channels.add(channel);
      }
    }
    return { recipients: [...recipients].sort(naturalOrder.compare), channels: [...channels].sort(naturalOrder.compare) };
  }, [timeline]);
  const visibleDeliveries = useMemo(() => tab === "slots" ? NO_DELIVERIES : filterTimelineDeliveries(
    timeline.deliveries,
    tab === "all" ? { tab, mode: allFilter } : { tab, dispatch: dispatchFilter },
  ), [timeline, tab, allFilter, dispatchFilter]);
  const entries = useMemo(() => orderTimeline(visibleDeliveries, tab === "all" ? timeline.chapters : []),
    [timeline, tab, visibleDeliveries]);
  const visibleFolders = useMemo(() => new Set(visibleDeliveries.map((delivery) => delivery.folder)), [visibleDeliveries]);
  const deliveryByFolder = useMemo(() => new Map(timeline.deliveries.map((delivery) => [delivery.folder, delivery])), [timeline]);
  const slotsByPackage = useMemo(() => {
    const byPackage = new Map<string, Slot[]>();
    for (const slot of timeline.slots) {
      const slots = byPackage.get(slot.pkg_id);
      if (slots) slots.push(slot);
      else byPackage.set(slot.pkg_id, [slot]);
    }
    return byPackage;
  }, [timeline]);
  const selected = useMemo(() => new Set(selection), [selection]);
  const bodyId = useId();
  const chapterId = useId();
  const dialogId = useId();
  const dialogTitleId = useId();
  const hovered = useRef<string | null>(null);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [popover, sendPopover] = useReducer(reducePopover, initialPopover);
  const [position, setPosition] = useState<DispatchPosition>();
  const expiry = useRef<number | null>(null);
  const rail = useRef<HTMLElement>(null);
  const lastJump = useRef<TimelineProps["jumpTo"]>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const pointer = useRef<{
    x: number;
    y: number;
    dismissed: boolean;
    badge: HTMLButtonElement | null;
    bubble: HTMLDivElement | null;
  }>({ x: NaN, y: NaN, dismissed: false, badge: null, bubble: null });
  const openFolder = collapsed || popover.folder === null || !visibleFolders.has(popover.folder) ? null : popover.folder;

  const cancelExpiry = useCallback(() => {
    if (expiry.current !== null) window.clearTimeout(expiry.current);
    expiry.current = null;
  }, []);

  function scheduleExpiry(focusTarget: EventTarget | null = document.activeElement) {
    if (openFolder === null || popover.pinned || expiry.current !== null) return;
    const badge = trigger.current;
    const bubble = dialog.current;
    if (badge && pointer.current.badge === badge) return;
    if (bubble && (pointer.current.bubble === bubble || (focusTarget instanceof Node && bubble.contains(focusTarget)))) return;
    const { revision } = popover;
    expiry.current = window.setTimeout(() => {
      expiry.current = null;
      sendPopover({ type: "expire", revision });
    }, POPOVER_GRACE_MS);
  }

  function trackPointer(event: PointerEvent) {
    if (event.pointerType === "touch") return;
    const last = pointer.current;
    if (last.x !== event.clientX || last.y !== event.clientY) {
      last.x = event.clientX;
      last.y = event.clientY;
      last.dismissed = false;
    }
  }

  const closePopover = useCallback((returnFocus: boolean) => {
    // Removing the bubble can expose a badge under the stationary pointer.
    pointer.current.dismissed = true;
    pointer.current.bubble = null;
    if (returnFocus) trigger.current?.focus({ preventScroll: true });
    cancelExpiry();
    sendPopover({ type: "close" });
  }, [cancelExpiry, sendPopover]);

  function hoverDelivery(folder: string | null) {
    if (hovered.current === folder) return;
    hovered.current = folder;
    onHoverDelivery(folder);
  }

  function openExplorer(path: string) {
    setHandoffError(null);
    void handoff("open-explorer", path).catch((error: unknown) => {
      setHandoffError(error instanceof Error ? error.message : String(error));
    });
  }

  useEffect(() => cancelExpiry, [cancelExpiry]);

  useEffect(() => {
    if (openFolder === null && popover.folder !== null) closePopover(false);
    if (hovered.current !== null && (collapsed || !visibleFolders.has(hovered.current))) {
      hovered.current = null;
      onHoverDelivery(null);
    }
  }, [collapsed, openFolder, popover.folder, visibleFolders, closePopover, onHoverDelivery]);

  useEffect(() => {
    if (openFolder === null) return;
    function onEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closePopover(dialog.current?.contains(document.activeElement) === true);
    }
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, [openFolder, closePopover]);

  useLayoutEffect(() => {
    if (openFolder === null) return;
    const badge = trigger.current;
    const bubble = dialog.current;
    if (!badge || !bubble) return;
    const place = () => {
      const rect = badge.getBoundingClientRect();
      const margin = 8;
      const gap = 4;
      const width = bubble.offsetWidth;
      const viewportHeight = window.innerHeight;
      const maxLeft = window.innerWidth - margin - width;
      const right = rect.right + gap;
      const left = rect.left - gap - width;
      const side = right <= maxLeft ? right : left >= margin ? left : undefined;
      const x = `${side ?? Math.max(margin, Math.min(rect.left, maxLeft))}px`;
      const belowStart = Math.max(margin, rect.bottom + gap);
      const aboveEnd = Math.min(viewportHeight - margin, rect.top - gap);
      const above = aboveEnd - margin;
      const below = viewportHeight - margin - belowStart;
      const placeBelow = below >= above;
      const top = side !== undefined
        ? `${Math.max(margin, Math.min(rect.top, viewportHeight - margin - bubble.offsetHeight))}px`
        : placeBelow ? `${belowStart}px` : "auto";
      const bottom = side !== undefined || placeBelow ? "auto" : `${viewportHeight - aboveEnd}px`;
      const available = side !== undefined ? undefined : `${Math.max(0, placeBelow ? below : above)}px`;
      setPosition((last) => last?.left === x && last.top === top && last.bottom === bottom &&
          last["--dispatch-available-height"] === available
        ? last : { left: x, top, bottom, "--dispatch-available-height": available });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(bubble);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [openFolder, chapter, entries]);

  useLayoutEffect(() => {
    if (openFolder !== null && popover.pinned) dialog.current?.focus({ preventScroll: true });
  }, [openFolder, popover.pinned]);

  useLayoutEffect(() => {
    if (collapsed || jumpTo === null || jumpTo === lastJump.current || tab === "slots") return;
    const row = rail.current?.querySelector(`[data-delivery-folder="${CSS.escape(jumpTo.folder)}"]`);
    if (row !== null && row !== undefined) {
      lastJump.current = jumpTo;
      row.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (jumpTo.focus === true) row.querySelector<HTMLButtonElement>(".timeline-delivery-title")?.focus({ preventScroll: true });
    } else if (tab === "all") {
      setAllFilter("all");
    } else {
      setDispatchFilter(NO_DISPATCH_FILTER);
    }
  }, [collapsed, jumpTo, tab, visibleFolders]);

  return (
    <aside class="viewer-timeline" ref={rail} data-collapsed={collapsed} aria-label="Project Timeline"
      onPointerMove={trackPointer} onPointerLeave={trackPointer}>
      <header class="timeline-header">
        {!collapsed && <h2>Timeline</h2>}
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          aria-label={collapsed ? "Expand Timeline" : "Collapse Timeline"}
          onClick={onCollapse}
        >
          {collapsed ? "»" : "«"}
        </button>
      </header>
      {collapsed && <span class="timeline-collapsed-label" aria-hidden="true">Timeline</span>}
      {!collapsed && handoffError !== null && <p class="timeline-handoff-error" role="alert">Could not open in Explorer: {handoffError}</p>}
      <div id={bodyId} class="timeline-body" hidden={collapsed}>
        {!collapsed && <>
          <div class="timeline-tabs" role="tablist" aria-label="Timeline views" onKeyDown={(event) => {
            let next: number;
            const index = TABS.findIndex(({ id }) => id === tab);
            if (event.key === "ArrowLeft") next = (index + TABS.length - 1) % TABS.length;
            else if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
            else if (event.key === "Home") next = 0;
            else if (event.key === "End") next = TABS.length - 1;
            else return;
            const view = TABS[next];
            if (view === undefined) return;
            event.preventDefault();
            closePopover(false);
            onTab(view.id);
            document.getElementById(`${bodyId}-${view.id}-tab`)?.focus();
          }}>
            {TABS.map(({ id, label }) => <button key={id} type="button" role="tab" id={`${bodyId}-${id}-tab`}
              aria-selected={tab === id} aria-controls={`${bodyId}-${id}-panel`} tabIndex={tab === id ? 0 : -1}
              onClick={() => { if (tab !== id) { closePopover(false); onTab(id); } }}>{label}</button>)}
          </div>
          {TABS.filter(({ id }) => id !== tab).map(({ id }) => <div key={id} id={`${bodyId}-${id}-panel`} role="tabpanel"
            aria-labelledby={`${bodyId}-${id}-tab`} hidden />)}
          <div id={`${bodyId}-${tab}-panel`} class="timeline-scroll" role="tabpanel" aria-labelledby={`${bodyId}-${tab}-tab`} tabIndex={0}>
            {tab === "slots" ? <CurrentSlots slots={timeline.slots} focusedSlot={focusedSlot} activeNode={activeNode}
              onSlot={onSlot} onDispatchedDelivery={onDispatchedDelivery} openExplorer={openExplorer} /> : <>
            {tab === "dispatched" ? (
              <div class="timeline-dispatch-filter" role="group" aria-label="Filter dispatched Deliveries">
                <label>Recipient
                  <select value={dispatchFilter.recipient} onChange={(event) => setDispatchFilter({ ...dispatchFilter, recipient: event.currentTarget.value })}>
                    <option value="">Any recipient</option>
                    {dispatchOptions.recipients.map((value) => <option key={value}>{value}</option>)}
                  </select>
                </label>
                <label>Channel
                  <select value={dispatchFilter.channel} onChange={(event) => setDispatchFilter({ ...dispatchFilter, channel: event.currentTarget.value })}>
                    <option value="">Any channel</option>
                    {dispatchOptions.channels.map((value) => <option key={value}>{value}</option>)}
                  </select>
                </label>
                <label>Search
                  <input type="search" value={dispatchFilter.query} onInput={(event) => setDispatchFilter({ ...dispatchFilter, query: event.currentTarget.value })} />
                </label>
              </div>
            ) : (
              <div class="timeline-all-filter" role="group" aria-label="Filter All Deliveries">
                {ALL_FILTERS.map(({ id, label }) => <button key={id} type="button" aria-pressed={allFilter === id}
                  onClick={() => setAllFilter(id)}>{label}</button>)}
              </div>
            )}
            {visibleDeliveries.length > 0 && <p class="timeline-hint">Click to focus. Check or Ctrl/⌘-click to compare.</p>}
            {visibleDeliveries.length === 0 && <p class="timeline-hint" role="status">{tab === "dispatched"
              ? "No dispatched Deliveries match the filters." : "No Deliveries to display."}</p>}
            <ol class="timeline-entries">
              {entries.map((entry) => {
                if (entry.kind === "chapter") {
                  const item = entry.chapter;
                  const expanded = chapter === item.lineNumber;
                  const related = item.deliveryRefs.some((folder) => highlighted.has(folder) || selected.has(folder));
                  return (
                    <li key={`chapter:${item.lineNumber}`} class="timeline-chapter" data-highlighted={related}>
                      <button
                        class="timeline-chapter-heading"
                        type="button"
                        aria-expanded={expanded}
                        aria-controls={expanded ? chapterId : undefined}
                        onClick={() => onChapter(expanded ? null : item.lineNumber)}
                      >
                        <span aria-hidden="true" class="timeline-chapter-mark">◇</span>
                        <span><time dateTime={item.headingDate}>{item.headingDate}</time> · {item.title}</span>
                      </button>
                      {expanded && (
                        <div class="timeline-chapter-content" id={chapterId}>
                          {item.bodyMarkdown && <div class="timeline-chapter-prose">{item.bodyMarkdown}</div>}
                          {item.deliveryRefs.some((folder) => visibleFolders.has(folder)) && (
                            <ul class="timeline-chapter-deliveries" aria-label="Linked Deliveries">
                              {item.deliveryRefs.map((folder) => {
                                const delivery = deliveryByFolder.get(folder);
                                if (!delivery || !visibleFolders.has(folder)) return null;
                                return (
                                  <li key={folder} data-highlighted={highlighted.has(folder)} onPointerEnter={(event) => {
                                    if (event.pointerType !== "touch") hoverDelivery(folder);
                                  }} onPointerLeave={(event) => {
                                    if (event.pointerType !== "touch") hoverDelivery(null);
                                  }}>
                                    <DeliveryChoice delivery={delivery} checked={selected.has(folder)} onDelivery={onDelivery} />
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </div>
                      )}
                    </li>
                  );
                }
                const { delivery, date } = entry;
                const { folder, dispatches } = delivery;
                const currentSlots = slotsByPackage.get(delivery.pkgId);
                const checked = selected.has(folder);
                const open = openFolder === folder;
                return (
                  <li
                    key={`delivery:${folder}`}
                    class="timeline-delivery"
                    data-delivery-folder={folder}
                    data-selected={checked}
                    data-highlighted={highlighted.has(folder)}
                    onPointerEnter={(event) => {
                      if (event.pointerType === "touch") return;
                      hoverDelivery(folder);
                    }}
                    onPointerLeave={(event) => {
                      if (event.pointerType === "touch") return;
                      hoverDelivery(null);
                    }}
                  >
                    <DeliveryChoice delivery={delivery} checked={checked} onDelivery={onDelivery} />
                    <div class="timeline-delivery-meta">
                      <time dateTime={delivery.createdAt} title={delivery.createdAt}>{date}</time>
                      {currentSlots !== undefined && <span class="timeline-current" title={currentSlots.map((slot) => slot.slot).join(", ")}>Current Slot</span>}
                      {dispatches.length > 0 ? (
                        <button
                          type="button"
                          ref={open ? trigger : null}
                          aria-label={`Dispatch history for ${delivery.title}`}
                          aria-haspopup="dialog"
                          aria-controls={open ? dialogId : undefined}
                          aria-expanded={open}
                          aria-pressed={open && popover.pinned}
                          title="Click to pin dispatch history"
                          onPointerEnter={(event) => {
                            if (event.pointerType === "touch") return;
                            trackPointer(event);
                            pointer.current.badge = event.currentTarget;
                            if (pointer.current.dismissed || popover.pinned) return;
                            cancelExpiry();
                            sendPopover({ type: "enter", folder });
                          }}
                          onPointerLeave={(event) => {
                            if (event.pointerType === "touch") return;
                            trackPointer(event);
                            if (pointer.current.badge === event.currentTarget) pointer.current.badge = null;
                            if (open) scheduleExpiry();
                          }}
                          onClick={() => {
                            if (open && popover.pinned) {
                              closePopover(false);
                              return;
                            }
                            cancelExpiry();
                            sendPopover({ type: "pin", folder });
                          }}
                        >
                          {dispatches.length} {dispatches.length === 1 ? "dispatch" : "dispatches"} ▾
                        </button>
                      ) : <button type="button" onClick={() => openExplorer(delivery.deliverablePath)}>Open deliverable/</button>}
                    </div>
                    {delivery.doNotSend !== null && <p class="timeline-do-not-send">
                      {delivery.doNotSend.reason} · <time dateTime={delivery.doNotSend.markedAt}>{new Date(delivery.doNotSend.markedAt).toISOString().slice(0, 10)}</time>
                    </p>}
                    {open && (
                      <div
                        ref={dialog}
                        id={dialogId}
                        class="timeline-dispatch"
                        style={position}
                        role="dialog"
                        aria-labelledby={dialogTitleId}
                        tabIndex={-1}
                        onPointerEnter={(event) => {
                          if (event.pointerType === "touch") return;
                          trackPointer(event);
                          pointer.current.bubble = event.currentTarget;
                          cancelExpiry();
                        }}
                        onPointerLeave={(event) => {
                          if (event.pointerType === "touch") return;
                          trackPointer(event);
                          if (pointer.current.bubble === event.currentTarget) pointer.current.bubble = null;
                          scheduleExpiry();
                        }}
                        onFocusIn={cancelExpiry}
                        onFocusOut={(event) => scheduleExpiry(event.relatedTarget)}
                      >
                        <header class="timeline-dispatch-header">
                          <strong id={dialogTitleId}>Dispatch history · {delivery.title}</strong>
                          <button type="button" onClick={() => closePopover(true)}>Collapse</button>
                        </header>
                        <button type="button" onClick={() => openExplorer(delivery.deliverablePath)}>Open deliverable/</button>
                        <DispatchRecords delivery={delivery} openExplorer={openExplorer} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
            </>}
          </div>
        </>}
      </div>
    </aside>
  );
}
