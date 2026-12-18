import { useId, useState } from "preact/hooks";
import type { ViewerTimeline } from "../../schemas/viewer.ts";

type Slot = ViewerTimeline["slots"][number];
type Issue = Slot["consistencyIssues"][number];
type SelectSlot = (slot: Slot, memberPkgId?: string) => void;
const ROLE_LABEL = { source: "Source", build: "Build", verify: "Verify" };
const SIGNAL_LABEL = {
  revised_from_chain: "修订谱系",
  origin_case_slug: "同来源 Case 与 slug",
  same_id_different_outputs: "同一 Package ID，输出不同",
} satisfies Record<Issue["signals"][number], string>;

function SlotIssue({ issue }: { issue: Issue }) {
  const { left, right, outputsEqual, diffSummary } = issue;
  return <li class="timeline-slot-finding">
    <strong>{outputsEqual ? "输出字节一致" : "输出字节不同"}</strong>
    <div>{issue.signals.map((signal) => SIGNAL_LABEL[signal]).join(" · ")}</div>
    {[left, right].map(({ pkgId, roots }, side) => <div key={side}>
      <code title={pkgId}>{pkgId.slice(7, 19)}</code> · {roots.join(", ")}
    </div>)}
    {!outputsEqual && <details>
      <summary>输出差异 · 左侧独有 {diffSummary.onlyInLeft.length} · 右侧独有 {diffSummary.onlyInRight.length} · 修改 {diffSummary.modified.length}</summary>
      {([
        ["左侧独有", diffSummary.onlyInLeft], ["右侧独有", diffSummary.onlyInRight], ["修改", diffSummary.modified],
      ] as const).map(([label, paths]) => paths.length > 0 && <div key={label}>{label}: {paths.join(", ")}</div>)}
    </details>}
  </li>;
}

interface SlotCardProps {
  slot: Slot;
  focused: boolean;
  expanded: boolean;
  activeNode: string | null;
  onExpand: (slot: string | null) => void;
  onSlot: SelectSlot;
  onDispatchedDelivery: (folder: string) => void;
  openExplorer: (path: string) => void;
}

function SlotCard({ slot, focused, expanded, activeNode, onExpand, onSlot, onDispatchedDelivery, openExplorer }: SlotCardProps) {
  const bodyId = useId();
  const issues = slot.consistencyIssues;
  const override = slot.divergenceOverride;
  return <li class="timeline-slot" data-selected={focused}>
    <div class="timeline-slot-heading">
      <button type="button" class="timeline-slot-target" aria-pressed={focused} disabled={slot.targetTitle === null} onClick={() => {
        onSlot(slot);
        onExpand(slot.slot);
      }}>
        <strong>{slot.slot}</strong>
        <span>{slot.targetTitle ?? "Package metadata unavailable"}</span>
      </button>
      <button type="button" aria-label={`${expanded ? "Hide" : "Show"} members for ${slot.slot}`}
        aria-expanded={expanded} aria-controls={bodyId} onClick={() => onExpand(expanded ? null : slot.slot)}>
        {expanded ? "▾" : "▸"}
      </button>
    </div>
    {slot.targetRole !== null && <p>{ROLE_LABEL[slot.targetRole]}{slot.targetCase === null ? "" : ` · ${slot.targetCase}`}</p>}
    {slot.note && <p>{slot.note}</p>}
    <div class="timeline-slot-summary">
      {slot.linkHealthy
        ? <button type="button" onClick={() => openExplorer(slot.outPath)}>Open in Explorer</button>
        : <span>Slot link unavailable</span>}
      {issues.length > 0 && <span class="timeline-slot-warning">一致性提示 · {issues.length}</span>}
      {override !== null && <span class="timeline-slot-acknowledged">已记录偏离确认</span>}
    </div>
    <div id={bodyId} hidden={!expanded}>
      {expanded && <>
        <h3>成员 Packages</h3>
        {slot.members.length === 0 ? <p>No direct input Packages.</p> : <ul class="timeline-slot-members">
          {slot.members.map((member) => <li key={member.name}>
            <button type="button" class="timeline-slot-member" aria-pressed={focused && activeNode === member.pkgId}
              disabled={member.title === null} onClick={() => onSlot(slot, member.pkgId)}>
              <strong>{member.name}</strong> · {member.title ?? member.pkgId}
            </button>
            <div class="timeline-slot-summary">
              {member.role !== null && <span>{ROLE_LABEL[member.role]}</span>}
              {member.dispatchedDeliveries.length > 0
                ? <span class="timeline-status" data-status="dispatched">已发送</span>
                : <span class="timeline-status">内部基线</span>}
            </div>
            {member.dispatchedDeliveries.length > 0 && <ul class="timeline-member-deliveries" aria-label="Dispatched Deliveries">
              {member.dispatchedDeliveries.map(({ folder, title, dispatchCount }) => <li key={folder}>
                <button type="button" onClick={() => onDispatchedDelivery(folder)}>{title} · {dispatchCount} {dispatchCount === 1 ? "dispatch" : "dispatches"}</button>
              </li>)}
            </ul>}
          </li>)}
        </ul>}
        {issues.length > 0 && <>
          <h3>当前一致性提示</h3>
          <ul>{issues.map((issue) => <SlotIssue key={`${issue.left.pkgId}:${issue.left.roots.join(",")}:${issue.right.pkgId}:${issue.right.roots.join(",")}`} issue={issue} />)}</ul>
        </>}
        {override !== null && <div class="timeline-slot-acknowledged">
          <h3>已记录偏离确认 · 当时 {override.finding_count} 项</h3>
          <p>{override.reason} · <time dateTime={override.acknowledged_at}>{override.acknowledged_at}</time></p>
        </div>}
      </>}
    </div>
  </li>;
}

interface CurrentSlotsProps extends Pick<SlotCardProps, "activeNode" | "onSlot" | "onDispatchedDelivery" | "openExplorer"> {
  slots: readonly Slot[];
  focusedSlot: string | null;
}

export function CurrentSlots({ slots, focusedSlot, ...actions }: CurrentSlotsProps) {
  const [expanded, setExpanded] = useState(focusedSlot);
  if (slots.length === 0) return <p class="timeline-hint">No Current Slots yet.</p>;
  return <ul class="timeline-slots">
    {slots.map((slot) => <SlotCard key={slot.slot} slot={slot} focused={focusedSlot === slot.slot}
      expanded={expanded === slot.slot} onExpand={setExpanded} {...actions} />)}
  </ul>;
}
