Type: task
Status: resolved
Blocked by: 01, 02

# 04: Viewer 3-tab Timeline and interactive Current Slots

Spec: [../spec.md](../spec.md#4-viewer-left-timeline-3-views--interactive-current-slots-ticket-04)

## Scope

1. **Viewer API & Data Layer** (`src/schemas/viewer.ts`, `src/viewer/project-data.ts`, `src/viewer/server.ts`):
   - Expose `doNotSend: { markedAt, reason } | null` on `ViewerTimeline["deliveries"][number]`.
   - Enrich `ViewerTimeline["slots"][number]` with:
     - `targetTitle`, `targetRole`, `targetCase`
     - `members`: direct `inputs` (or `bundle.yaml` members) of the Slot's target Package, each with `{ name, pkgId, title, role, dispatchedDeliveries: [{ folder, title, dispatchCount }] }` so internal-only Packages (e.g. GPKGs) vs dispatched Deliverables are clearly distinguished.
     - `consistencyIssues`: any intra-slot or cross-slot divergence findings from Ticket 02 (read-only).
     - `divergenceOverride`: from `slot.yaml` if present.
   - Extend `/api/star-map` to accept focusing a Current Slot (e.g. `focus=slot:<slotName>`) in addition to Delivery folders, returning the Slot target's Star-Map even when it has no Delivery.

2. **Viewer UI** (`src/viewer/ui/timeline.tsx`, `src/viewer/ui/app.tsx`, `src/viewer/ui/state.ts`, `src/viewer/ui/timeline.css`):
   - Split left rail into 3 tabs:
     1. **已发送 (Dispatched)**: `dispatches.length > 0`, with client-side filter for recipient, channel, and text query.
     2. **当前基线 (Current Slots)**: clickable Slot cards that focus the Star-Map on that Slot's Package; expandable member list showing each member's dispatch badge (`已发送` vs `内部基线`) and consistency warnings; clicking a member selects that node in the Inspector.
     3. **全部 (All)**: unfiltered chronological Deliveries + `registry/timeline.md` chapters, with lightweight filter chips (`全部` / `隐藏明确不发送` / `仅待发`) and status badges (`已发送` / `待发` / `明确不发送`).
   - Default initial tab: `Dispatched` if any dispatched Delivery exists, else `Current Slots` if any Slot exists, else `All`.

3. **Tests** (`tests/09-viewer-http.test.ts`, `tests/11-viewer-state.test.ts`, etc.):
   - API tests for `doNotSend`, enriched `slots` (members + dispatch status + consistency issues), and `/api/star-map?focus=slot:<name>`.
   - State/projection tests for Slot focus and tab filtering.

## Acceptance Criteria

- Opening a Project like `kangping` defaults to Dispatched view (hiding cancelled/unsent trial packs).
- Clicking any Current Slot (including non-Delivery slots like `generation-inputs` or composite bundles) focuses its Star-Map and expands its member Packages.
- Viewer remains strictly read-only.
- All tests pass.
