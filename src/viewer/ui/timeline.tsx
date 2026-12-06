import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";
import type { ViewerTimeline } from "../../schemas/viewer.ts";
import { handoff } from "./api.ts";
import { initialPopover, POPOVER_GRACE_MS, reducePopover } from "./state.ts";
import "./timeline.css";

type Delivery = ViewerTimeline["deliveries"][number];
type Chapter = ViewerTimeline["chapters"][number];
type Slot = ViewerTimeline["slots"][number];

interface TimelineProps {
  timeline: ViewerTimeline;
  collapsed: boolean;
  selection: readonly string[];
  highlighted: ReadonlySet<string>;
  jumpTo: { readonly folder: string } | null;
  chapter: number | null;
  onCollapse: () => void;
  onDelivery: (folder: string, additive: boolean) => void;
  onChapter: (line: number | null) => void;
  onHoverDelivery: (folder: string | null) => void;
}

type TimelineEntry =
  | { kind: "chapter"; date: string; chapter: Chapter }
  | { kind: "delivery"; date: string; timestamp: number; delivery: Delivery };

const naturalOrder = new Intl.Collator("en", { numeric: true });

function orderTimeline(timeline: ViewerTimeline): TimelineEntry[] {
  const entries: TimelineEntry[] = timeline.chapters.map((chapter) => ({
    kind: "chapter", date: chapter.headingDate, chapter,
  }));
  for (const delivery of timeline.deliveries) {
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

function DeliveryChoice({ delivery, checked, slots, onDelivery }: {
  delivery: Delivery;
  checked: boolean;
  slots?: readonly Slot[] | undefined;
  onDelivery: TimelineProps["onDelivery"];
}) {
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
      {slots && slots.length > 0 && (
        <span class="timeline-current" title={slots.map((slot) => slot.slot).join(", ")}>Current Slot</span>
      )}
    </div>
  );
}

function DispatchRecords({ delivery, openExplorer }: { delivery: Delivery; openExplorer: (path: string) => void }) {
  return (
    <ol class="timeline-dispatch-records">
      {delivery.dispatches.map((record) => {
        const bundleName = record.bundle_file?.split(/[/\\]/).at(-1);
        const sent = new Date(record.sent_at).toISOString().slice(0, 16).replace("T", " ");
        return (
          <li key={record.id}>
            <strong>{record.recipient}</strong>
            <div class="timeline-dispatch-meta">
              {record.channel} · <time dateTime={record.sent_at}>{sent} UTC</time> · {record.operator}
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
  timeline, collapsed, selection, highlighted, jumpTo, chapter, onCollapse, onDelivery, onChapter, onHoverDelivery,
}: TimelineProps) {
  const entries = useMemo(() => orderTimeline(timeline), [timeline]);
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
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const expiry = useRef<number | null>(null);
  const rail = useRef<HTMLElement>(null);
  const anchor = useRef<HTMLLIElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const openFolder = collapsed ? null : popover.folder;

  const cancelExpiry = useCallback(() => {
    if (expiry.current !== null) window.clearTimeout(expiry.current);
    expiry.current = null;
  }, []);

  function scheduleExpiry() {
    if (openFolder === null || popover.pinned) return;
    cancelExpiry();
    const { revision } = popover;
    expiry.current = window.setTimeout(() => {
      expiry.current = null;
      sendPopover({ type: "expire", revision });
    }, POPOVER_GRACE_MS);
  }

  const closePopover = useCallback((returnFocus: boolean) => {
    cancelExpiry();
    if (returnFocus) trigger.current?.focus({ preventScroll: true });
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
    if (!collapsed) return;
    if (popover.folder !== null) closePopover(false);
    if (hovered.current !== null) {
      hovered.current = null;
      onHoverDelivery(null);
    }
  }, [collapsed, popover.folder, closePopover, onHoverDelivery]);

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
    function placeDialog() {
      if (!anchor.current || !dialog.current) return;
      const row = anchor.current.getBoundingClientRect();
      const width = dialog.current.offsetWidth;
      const height = dialog.current.offsetHeight;
      const gap = 8;
      const maxLeft = window.innerWidth - gap - width;
      const maxTop = window.innerHeight - gap - height;
      const beside = row.right + gap <= maxLeft || row.left - gap - width >= gap;
      const left = beside
        ? row.right + gap <= maxLeft ? row.right + gap : row.left - gap - width
        : row.left;
      const top = beside ? row.top : row.bottom + gap <= maxTop ? row.bottom + gap : row.top - gap - height;
      const x = Math.max(gap, Math.min(left, maxLeft));
      const y = Math.max(gap, Math.min(top, maxTop));
      setPosition((last) => last?.left === x && last.top === y ? last : { left: x, top: y });
    }
    placeDialog();
    window.addEventListener("resize", placeDialog);
    window.addEventListener("scroll", placeDialog, true);
    return () => {
      window.removeEventListener("resize", placeDialog);
      window.removeEventListener("scroll", placeDialog, true);
    };
  }, [openFolder, chapter]);

  useLayoutEffect(() => {
    if (openFolder !== null && popover.pinned) dialog.current?.focus({ preventScroll: true });
  }, [openFolder, popover.pinned]);

  useLayoutEffect(() => {
    if (collapsed || jumpTo === null) return;
    rail.current?.querySelector(`[data-delivery-folder="${CSS.escape(jumpTo.folder)}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [collapsed, jumpTo]);

  return (
    <aside class="viewer-timeline" ref={rail} data-collapsed={collapsed} aria-label="Project Timeline">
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
      <div id={bodyId} class="timeline-scroll" hidden={collapsed}>
        {!collapsed && (
          <>
            {timeline.slots.length > 0 && (
              <section class="timeline-slots" aria-label="Current Slots">
                <h3>Current Slots</h3>
                <ul>
                  {timeline.slots.map((slot) => (
                    <li key={slot.slot}>
                      <strong>{slot.slot}</strong>
                      <p>{slot.note}</p>
                      {slot.linkHealthy
                        ? <button type="button" onClick={() => openExplorer(slot.outPath)}>Open in Explorer</button>
                        : <span class="timeline-dispatch-meta">Slot link unavailable</span>}
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {timeline.deliveries.length > 0 && <p class="timeline-hint">Click to focus. Check or Ctrl/⌘-click to compare.</p>}
            {entries.length === 0 && <p class="timeline-hint">No Deliveries or chapters yet.</p>}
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
                          {item.deliveryRefs.length > 0 && (
                            <ul class="timeline-chapter-deliveries" aria-label="Linked Deliveries">
                              {item.deliveryRefs.map((folder) => {
                                const delivery = deliveryByFolder.get(folder);
                                if (!delivery) return null;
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
                const checked = selected.has(folder);
                const open = openFolder === folder;
                return (
                  <li
                    key={`delivery:${folder}`}
                    class="timeline-delivery"
                    data-delivery-folder={folder}
                    data-selected={checked}
                    data-highlighted={highlighted.has(folder)}
                    ref={open ? anchor : null}
                    onPointerEnter={(event) => {
                      if (event.pointerType === "touch") return;
                      hoverDelivery(folder);
                      if (dispatches.length > 0 && !popover.pinned) {
                        cancelExpiry();
                        sendPopover({ type: "enter", folder });
                      }
                    }}
                    onPointerLeave={(event) => {
                      if (event.pointerType === "touch") return;
                      hoverDelivery(null);
                      if (open && !dialog.current?.contains(document.activeElement)) scheduleExpiry();
                    }}
                  >
                    <DeliveryChoice delivery={delivery} checked={checked} slots={slotsByPackage.get(delivery.pkgId)} onDelivery={onDelivery} />
                    <div class="timeline-delivery-meta">
                      <time dateTime={delivery.createdAt} title={delivery.createdAt}>{date}</time>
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
                          onClick={() => {
                            cancelExpiry();
                            sendPopover({ type: "pin", folder });
                          }}
                        >
                          {dispatches.length} {dispatches.length === 1 ? "dispatch" : "dispatches"} ▾
                        </button>
                      ) : <button type="button" onClick={() => openExplorer(delivery.deliverablePath)}>Open deliverable/</button>}
                    </div>
                    {open && (
                      <div
                        ref={dialog}
                        id={dialogId}
                        class="timeline-dispatch"
                        style={position}
                        role="dialog"
                        aria-labelledby={dialogTitleId}
                        tabIndex={-1}
                        onPointerEnter={cancelExpiry}
                        onFocusIn={cancelExpiry}
                        onFocusOut={(event) => {
                          if (hovered.current !== folder && !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
                            scheduleExpiry();
                          }
                        }}
                      >
                        <header class="timeline-dispatch-header">
                          <strong id={dialogTitleId}>Dispatch history · {delivery.title}</strong>
                          <button type="button" aria-label="Close dispatch history" onClick={() => closePopover(true)}>×</button>
                        </header>
                        <button type="button" onClick={() => openExplorer(delivery.deliverablePath)}>Open deliverable/</button>
                        <DispatchRecords delivery={delivery} openExplorer={openExplorer} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>
    </aside>
  );
}
