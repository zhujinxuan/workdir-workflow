# Spec: Slot Consistency, Baseline Bundles & Viewer Timeline Views

> Status: Drafted from short grilling (2026-12-06). Ready for final review before implementation.

## Problem Statement

Two related usability and governance gaps appeared in real Project usage (e.g. `kangping`):

1. **Viewer Left Timeline mixes sent, pending, and explicitly abandoned Deliveries.**
   - Every Delivery in `deliveries/` appears identically in one flat list.
   - There is no structured way to mark an unsent Delivery as "explicitly do-not-send" (e.g. an aborted test pack); today that intent only lives in free-text titles.
   - Dispatched Deliveries cannot be filtered by recipient, channel, or keyword.

2. **Current Slots lack multi-package baseline assembly, consistency checks, and Viewer inspectability.**
   - A baseline often consists of several consistent Packages (including internal-only GPKGs that are never externally dispatched, plus dispatched deliverables).
   - Keeping **Current Slot = single immutable Package pointer** preserves all v5 filesystem and identity invariants, with multi-package baselines represented as a composite `Build` Package.
   - Before adding/updating a baseline or switching a Slot, users need a graph consistency check (intra-slot and cross-slot) that catches upstream version divergence and shows whether diverged Packages have identical or differing output bytes.
   - In the Viewer, `Current Slots` are currently static cards with only `Open in Explorer`—users cannot click a Slot to inspect its Star-Map or see which member Packages belong to it.

## Non-Negotiable Invariants

- **v5 Permanent Freeze**: No writes to frozen v1–v4 trees.
- **Filesystem Slot Invariant**: `registry/current/<slot>/` remains a single atomic pointer (`slot.yaml` + `out/`) to one sealed `Build` or `Source` Package. No mutable multi-package bags in `registry/`.
- **Explicit User Control**: No automatic promotion of "latest" builds into a baseline or Slot.
- **Self-Contained Case**: Every `Build` Package (including a baseline bundle) lives inside an explicit Case `store/` with its full transitive input closure (via Closure Copy for cross-Case members).
- **CLI-Managed Metadata**: All writes to `delivery.yaml` and `slot.yaml` go through locked, schema-validated `wpkg` CLI commands.

## Design Decisions

### 1. Delivery `do_not_send` State (Ticket 01)

- Add optional `do_not_send` field to `DeliveryYamlSchema` (backward-compatible with existing v5 `delivery.yaml`):
  ```yaml
  do_not_send:
    marked_at: "2026-12-06T14:00:00Z"
    reason: "旧试打包，不发送"
  ```
- New CLI command: `wpkg project deliver cancel <folder> --reason "<reason>"` (under `deliver` subcommand group).
- Rules:
  - **Refuse if `dispatches.length > 0`**: already-dispatched Deliveries are historical fact and can never be marked `do_not_send`.
  - **Refuse `dispatch` and `deliver pack`** on a Delivery that has `do_not_send` set.
  - **No undo/uncancel subcommand** (keep surface minimal; if a new send is needed, create a new Delivery).
  - Uses `.delivery.lock` and strict schema validation just like other `deliver` commands.

### 2. Graph Consistency Check: Intra-Slot & Cross-Slot (Ticket 02)

- Pure read-only analyzer over the Project's Store DAG (`src/core/slot-consistency.ts`).
- Given a candidate set of Packages (either the member inputs of a composite Build, or a candidate Slot target evaluated alongside all other active Current Slots):
  - Collect transitive `input` closures for each member/slot.
  - Detect two divergence signals between any two distinct `pkg_id`s in the combined closure:
    1. **`revised_from` chain divergence**: both `pkg_id`s belong to the same `revised_from` ancestry chain.
    2. **`origin_case + slug` divergence**: both `pkg_id`s share the same `meta.origin_case` and `meta.slug`.
  - For every detected divergence pair `(pkgA, pkgB)`, compute **output byte parity** from their `manifest.json` `outputs` lists:
    - `outputsEqual: true` (identical relative paths and SHA-256 digests — e.g. repackaged with identical content), or
    - `outputsEqual: false` with a concise diff summary (added/removed/modified relative paths).
- Enforcement & override:
  - Runs automatically in `wpkg project slot set` (checks both the target Package's internal input closure and cross-slot consistency against all other active Current Slots).
  - Also exposed as read-only `wpkg project slot check [slot-or-pkg-ref...]` for dry inspection.
  - **Default behavior on findings**: stop with `EXIT_PRECONDITION` (3) and print structured diagnostics (including output byte parity) so the agent/user can inspect or fix the stale member.
  - **Explicit override**: `--allow-divergence --reason "<reason>"` proceeds and records `divergence_override: { acknowledged_at, reason, finding_count }` in `slot.yaml` (optional backward-compatible field).

### 3. Baseline Bundle Package Helper (Ticket 03)

- Thin helper command: `wpkg project slot bundle` (creates a standard immutable `Build` Package in an explicit Case; zero new Package roles).
- Target Case: `--case <case>` (or inferred from `cwd` when inside a Case). Never silently creates a new Case.
- Members: `--member <slot_name>=<pkg_ref>` (repeatable, `Build` or `Source` only—never `Verify`, no requirement that members have been dispatched).
- Behavior:
  1. Resolve all member `<pkg_ref>`s in the Project.
  2. Run the Ticket 02 consistency check across members (and cross-slot if `--slot <slot>` is provided); obey default block / `--allow-divergence --reason`.
  3. Automatically Closure-Copy any cross-Case member Packages into the target Case's `store/` to preserve Self-contained Case.
  4. Generate and seal a standard `Build` Package whose `spec.yaml` declares each member as an Input Slot (`inputs.<slot_name>.pkg = <full_pkg_id>`).
  5. Default `out/` mode (**Thin Manifest**): writes `out/bundle.yaml` (schema `workdir-baseline-bundle/v5`) listing each member's `name`, `pkg_id`, `role`, `title`, `case`, and `outputs` (relative paths, sizes, sha256, highlighting `.gpkg` / spatial files) without duplicating large member bytes.
  6. Optional `--copy` flag: additionally materializes member outputs under `out/<member_name>/...` alongside `out/bundle.yaml`.
  7. Optional `--slot <slot> --note "<rationale>"`: immediately points Current Slot `<slot>` at the newly sealed bundle Package.

### 4. Viewer Left Timeline (3 Views) & Interactive Current Slots (Ticket 04)

- **Three top-level tabs in the left rail**:
  1. **已发送 (Dispatched)**: Deliveries with `dispatches.length > 0`, with lightweight client-side filter (recipient, channel, keyword).
  2. **当前基线 (Current Slots)**: All Current Slots; each Slot card is clickable to focus its Star-Map (even when the Slot's target Package is not a Delivery), expands to show its member Packages (direct `inputs` / `bundle.yaml` members) with each member's dispatch badge (linked dispatched Delivery title or "内部基线 / 未外发"), and surfaces any consistency advisories.
  3. **全部 (All)**: Complete unfiltered timeline of all Deliveries + `registry/timeline.md` chapters, with lightweight filter chips (`全部` / `隐藏明确不发送` / `仅待发`) and clear status badges (`已发送` / `待发` / `明确不发送`).
- **Default tab on load**: `Dispatched` if any Delivery has dispatches; otherwise `Current Slots` if any Slot exists; otherwise `All`.
- **Star-Map focus**: Extend `/api/star-map` and Viewer state to accept either a Delivery folder (`delivery:<folder>` / `<folder>`) or a Current Slot (`slot:<name>`), projecting the Slot target's lineage cleanly without requiring a Delivery binding.

### 5. Follow-up Phase 2 (Ticket 05 — Out of Initial Scope)

- **Multi-GPKG overlay preview in Viewer**: When inspecting a `bundle.yaml` Package, allow overlaying multiple member `.gpkg` layers on the existing Leaflet + Tianditu map component (`preview-map.tsx`).

## Ticket Breakdown

| # | Ticket | Blocked by | Status |
|---|---|---|---|
| 01 | [01-delivery-do-not-send-state.md](issues/01-delivery-do-not-send-state.md) | — | `ready-for-agent` |
| 02 | [02-slot-graph-consistency-check.md](issues/02-slot-graph-consistency-check.md) | — | `ready-for-agent` |
| 03 | [03-baseline-bundle-command.md](issues/03-baseline-bundle-command.md) | 02 | `ready-for-agent` |
| 04 | [04-viewer-timeline-tabs-and-slot-focus.md](issues/04-viewer-timeline-tabs-and-slot-focus.md) | 01, 02 | `ready-for-agent` |
| 05 | [05-viewer-bundle-multi-gpkg-preview.md](issues/05-viewer-bundle-multi-gpkg-preview.md) | 03, 04 | `needs-triage` |
