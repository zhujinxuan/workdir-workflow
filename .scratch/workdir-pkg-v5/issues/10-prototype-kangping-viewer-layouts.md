# 10 — Prototype Kangping Timeline vs. Star-Map viewer layouts

**Type:** prototype
**Status:** resolved
**Blocked by:** 09
**Labels:** wayfinder:prototype, ready-for-human
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.
**Glossary:** [glossary.md](../glossary.md)

HITL prototype ticket: use `prototype` skill to build two cheap, throwaway static HTML interactive prototypes over real `kangping` topology so the user can test layout feel directly before locking the final viewer contract in [08 — Decide Delivery-first visualization contract, CLI coexistence, and permanent freeze governance](08-visualization-and-governance-handoff.md). Set `Status: claimed` before starting work.

Blocked by [09 — Define v5 Store Feature & Operations Map (intent & capability boundary)](09-feature-and-operations-map.md) (settled capability set). Does NOT block `03`–`06`.

## Question

Using real `kangping` project topology and realistic v5 Store data, which layout gives better day-to-day ergonomics for Timeline + multi-delivery Star-Map exploration: **Layout A (Split-Screen collapsible Timeline rail + Star-Map)** or **Layout B (Timeline-first landing view + multi-select jump into Star-Map)**?

## What the throwaway prototype must demonstrate

1. **Real `kangping` project fixture (strictly read-only, ignores frozen v1–v4 dirs):**
   - Multi-case lineage modeled on [wayfinder-maps-and-ppu-audit.md](../research/wayfinder-maps-and-ppu-audit.md): shared `10-06` wind/GPKG bases → `11-24` Hydrosim reference (`Current Slot`) → `11-30` 3 sibling deliveries (`regional-wind`, `uniform97`, `trial-c05`) + `11-27` replay comparison + mock `registry/timeline.md` macro milestones (`可研修编`, `发改委调整`).
   - Include folded `revised_from` trial iterations (`+N` prior-tries pill + global show-all toggle).
   - Include sample `Verify` HTML/PNG preview and `spec.yaml` inspector drawer, plus OS handoff buttons (`Open in Explorer`, `Copy pkg_id`) — strictly zero disk writes.
2. **All settled Q1 interactions testable in both Layout A and Layout B:**
   - Default/single-delivery focus vs. multi-selecting 2–3 deliveries to overlay and merge shared `pkg_id` ancestor stars.
   - Timeline badges rendered directly on Star-Map nodes that jump back and highlight the corresponding Timeline entry.
   - Clicking a node opens the read-only inspector (`Verify` HTML/PNG preview, `spec.yaml`, inputs/outputs, OS handoffs).

## Scope and constraints

- Throwaway prototype artifacts live in a scratch/prototype location (do NOT touch repo `src/` or tracked files).
- Outcome of this ticket is the user's explicit layout verdict (Layout A vs. Layout B vs. hybrid tweaks) recorded under `## Answer` to feed [08 — Decide Delivery-first visualization contract, CLI coexistence, and permanent freeze governance](08-visualization-and-governance-handoff.md).

## Answer

**Verdict: Layout A — Split-Screen Collapsible Left Timeline Rail + Live Star-Map + Slide-over Read-Only Inspector Drawer**, validated with the user on 2026-12-04 through iterative throwaway prototype [kangping-viewer-layouts-prototype.html](../prototypes/kangping-viewer-layouts-prototype.html) (`v1 → v2 → v2.1`, `?variant=A|B|C`, Bun-verified against 25 real-topology Kangping packages across 4 Cases).

### Validated UX & Visual Design Constraints (for Ticket 08)

1. **High-contrast daylight palette:** Light surfaces (`#ffffff` / `#f8fafc` dot-grid) paired with crisp dark ink (`#0f172a` / `#334155`, `>= 12px` UI labels), explicitly rejecting dark-background faint low-contrast micro-text.
2. **Progressive disclosure & calm first screen:** Default initial selection to **1 focused Delivery** (e.g., `Current Slot` / latest delivery) rather than auto-overlaying multiple deliveries at launch; keep left-rail Delivery entries to compact 2-line rows (human title + short date/send count), tucking hashes, raw slugs, `spec.yaml`, `manifest.json`, and `dispatches[]` tables inside the click-to-open Inspector Drawer.
3. **Quiet Milestone chapter dividers:** Render `registry/timeline.md` entries as subtle muted background notes (`◇ MM-DD · ...`) rather than heavy competing cards; clicking a milestone opens its full user-dictated prose in the Inspector Drawer.
4. **Zero rainbow Delivery colors:** Use a single functional accent (`#2563eb`) + geometric role shapes (`□ Source`, `○ Build`, `◇ Verify`) + a dashed outer convergence ring on shared multi-delivery ancestors; hovering a Delivery card or node illuminates its exact upstream path while dimming unrelated edges.
5. **Human-readable graph legibility:** Display concise human titles on Star-Map nodes (internal `slug`/`pkg_id` in Inspector), route Bezier edges horizontally from node left/right ports (`from.x + r` → `to.x - r`), and apply background stroke halos (`paint-order: stroke`) to SVG labels so curves never obscure text.
6. **Single `Current Slot` mental model & zero-copy `Build` + `Verify` preview:** Keep `1 slot → 1 Store Package` (avoiding redundant slots for upstream inputs); clicking a `Build` node surfaces attached `Verify` previews zero-copy in the `核查与产物` tab following [05 — Decide Build vs. Verify boundaries and cross-workdir Closure Copy](05-build-vs-verify-and-closure-copy.md)'s deterministic preview precedence (`out/index.html` → first `*.html` → `*.png`/`*.svg` → `out/report.md` → `README.md`).
7. **Interactive clickable `dispatches[]` hover popover & hash-neutral `README.md` H1 + `retitle` workflow:** Keep Timeline Delivery rows compact at 2 lines without overflowing the rail, surfacing appended dispatch records (`recipient`, `channel`, `sent_at`, `note`, `bundle_file`) via an **interactive clickable hover popover** (`pointer-events: auto`, ~220ms close grace period, click-to-pin `已发 N 次 ▾`, direct `explorer /select` on outbound `.zip` with graceful `pruned` fallback to `deliverable/`). Package display `title` lives in unhashed package-root `README.md` H1 (and Delivery title in `delivery.yaml` `title:`), mutable post-seal via a lightweight CLI `retitle` command (for both agents and humans) or direct `README.md` edit via read-only Viewer OS handoff (`打开 README.md`) — **never** by Viewer disk writes and **never** affecting `pkg_id` or `store/<slug>-<short8>/` links.

### Handoff

- Unblocks [08 — Decide Delivery-first visualization contract, CLI coexistence, and permanent freeze governance](08-visualization-and-governance-handoff.md) as the final remaining ticket on the map.
