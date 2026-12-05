# 09 — Define v5 Store Feature & Operations Map (intent & capability boundary)

**Type:** grilling
**Status:** resolved
**Blocked by:** 02
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.
**Glossary:** [glossary.md](../glossary.md) — update inline as terms crystallize.

HITL decision ticket: requires live grilling with the user (`grilling` + `domain-modeling`). Set `Status: claimed` before starting work.

Blocked by [02 — Audit wayfinder-maps visualization and real PPU workdir contracts](02-wayfinder-maps-and-ppu-audit.md) (baseline `rengwu/wayfinder-maps` Feature & Operations Matrix and real PPU workflow gaps).

## Question

What user-facing and agent-facing features and operations define the v5 Store-based workflow, what is explicitly IN vs. OUT of v5, and how do we redefine the visualization/inspection experience compared to `rengwu/wayfinder-maps`?

## Agreed inputs (settled, do not reopen)

- Core purpose: every engineering analysis must cleanly answer (1) what was delivered & verified, (2) how it was computed (`<= 4` shallow layers), and (3) keep trial-and-error out of the way.
- Single core primitive: immutable content-addressed Store Package (`Source`, `Build`, `Verify`) under `<project>/<YYYY-MM-DD-case>/store/`, produced via single-shot `Draft` (`<case>/drafts/`) that auto-seals and retires on completion.
- Physical layout: Case-scoped production + Project-scoped Delivery Zone (`<project>/deliveries/`) + Narrative Registry (`<project>/registry/`).
- Permanent freeze invariant: v1–v4 workdirs are permanently read-only; `workdir migrate` / `workdir convert` will never exist.
- Baseline audit evidence: `rengwu/wayfinder-maps` Feature & Operations Matrix and PPU workdir audit in [wayfinder-maps-and-ppu-audit.md](../research/wayfinder-maps-and-ppu-audit.md).

## Scope guardrails & reconciliation rule

- **Intent & capability level only:** Settle **what** capabilities and operations exist, who triggers them (Human vs. Agent), priority (`must-have` vs. `deferred` vs. `out-of-scope`), and desired mental flows. **Do NOT lock** file/YAML schemas, canonical hash algorithms, Windows link mechanics, or exact CLI flags here (those belong to tickets `03`–`06` and `08`).
- **Reconciliation rule:** If downstream grilling ([03](03-package-model-and-identity.md)–[06](06-delivery-zone-and-registry-contract.md)) or prototype ([07](07-ppu-end-to-end-prototype.md)) reveals that any capability settled here conflicts with Store immutability, purity, or identity invariants, **amend this Feature Map rather than bending the Store mental model**.
- **Optional prototyping checkpoint:** After grilling the capability list, decide whether any candidate UI/interaction ideas warrant a throwaway comparison `prototype` ticket (via the `prototype` skill) before or alongside downstream work.

## Unresolved decisions (this ticket)

1. **End-to-end Operations Map (Agent vs. Human):**
   - Lifecycle operations across:
     - **Production & Iteration:** `ingest` (`Source`), `draft` (new / `--from`), `seal`, `verify` (`Verify`), `closure-copy` (cross-case reuse).
     - **Delivery & Narrative:** `deliver` (create Delivery Zone folder + Links + `dispatch.yaml`), `repair-links`, optional `pin` / `reject` annotations outside `store/`, `registry` (user-dictated `timeline.md`).
     - **Trace, Diff & Health:** `reverse-trace` (from Delivery or Package upward), 3-way semantic diff (`inputs` vs. `spec` vs. `implementation`), `doctor` / `lint`.
     - **Freeze & Coexistence:** read/refusal operations against frozen v1–v4 roots.
2. **Redefining `wayfinder-maps` for our Store paradigm:**
   - Which `wayfinder-maps` features we keep (zero-daemon local discovery, derived state, live refresh, click-to-inspect + jump links).
   - What we redefine or add (Delivery-first Timeline ↔ Star-Map dual entry, default folding of unreferenced prototypes & `revised_from` clusters, inline HTML/PNG/`spec.yaml`/diff preview, Explorer handoff).
3. **Candidate UX / operation variants to prototype (if any):**
   - Identify whether 1–2 concrete alternative workflows or viewer layouts should be spun off into a lightweight comparison `prototype` ticket after this discussion.
4. **Phase-1 IN vs. Deferred / OUT boundary:**
   - Crisp separation of v5 Phase-1 required capabilities vs. deferred fog items (unreferenced prototype GC/pruning, shared/remote binary cache, heavy desktop explorer GUI).

## Not asked here

- Exact `pkg_id` canonical hash & directory layout (ticket `03`).
- Draft `seal` mechanics & self-verification gate details (ticket `04`).
- `Build` vs. `Verify` boundary & Closure Copy mechanics (ticket `05`).
- Windows Link primitive & `dispatch.yaml` schema (ticket `06`).
- Concrete CLI command syntax & final reconciled viewer contract (ticket `08`).

## Answer

Settled the v5 Store Feature & Operations Map (intent & capability boundary; Q1–Q9) with the user on 2026-12-03. All decisions below govern Phase-1 scope and remain subject to the **Reconciliation rule**: if downstream tickets `03`–`07` expose a Store immutability, purity, or identity conflict, amend this Feature Map rather than bending the Store mental model.

### Phase-1 Feature & Operations Summary

| Capability Domain | Phase-1 IN (Must-Have Capabilities) | Owner / Trigger | Explicitly OUT / Deferred |
|---|---|---|---|
| **1. Production & Iteration** (`<case>/{drafts,store}`) | `ingest` (`Source`), `draft` (new or `--from`), basic mechanical self-check before `seal`, `seal` (auto-seal into read-only `store/` + retire Draft), `verify` (independent Hosted or Scripted `Verify`, including multi-input comparison reports), `closure-copy` (cross-case reuse), multi-discipline assembly `Build` packages (e.g., wind + chemical combined atomically) | Agent-driven | Any `Schema` entity/registry inside `workdir-workflow` (domain verification checklists live primarily in domain `SKILL.md` + `--from` reuse, graduating sparingly to `jz-toolshed` Hosted verifiers only for high-frequency stable checks); unreferenced prototype GC/pruning (deferred) |
| **2. Project Delivery & Registry** (`<project>/{deliveries,registry}`) | `Project` as first-class container (`Cases` + `deliveries/` + `registry/`); `deliver` (clean folder + Link + strictly factual `dispatch.yaml`, linking attached `Verify` reports if present); explicit `repair-links`; `Project Registry` (`timeline.md` dictated by user, `current/` **Current Slot** single-pointer slots `1 slot → 1 pkg_id + 1-line note`, rare official `assets/`) | Human decision / Agent execution | `Rejected` package annotations (ruled out); `Verify` hard gates or fake "Verified ✅" badges on deliveries; multi-package arrays inside a single `Current Slot`; agent-inferred writes to `registry/timeline.md` |
| **3. Trace, Diff & Doctor** | Reverse trace from Delivery/Package upward (`<= 4` layers); built-in CLI 3-way mechanical Diff (`inputs` / `spec` / `implementation`) scoped strictly as a close-relative sanity/debugging check; deep engineering comparisons via multi-input comparison `Verify` packages (Agent-driven default comparison instruction); strictly read-only `doctor` (4 checks: Store/closure integrity, `deliveries/` & `registry/current/` link health, `>4` layer soft advisory, orphaned unsealed `drafts/` reminder) | Human + Agent | Code/YAML-level diff panels in Phase-1 Viewer UI; `doctor` mutating files on disk (`repair-links` stays separate); pretending 3-way mechanical Diff compares heavily rewritten/unrelated packages |
| **4. Strictly Read-Only Visualization** | Zero-write read-only Viewer + OS handoffs (`Open in Explorer`, `Copy pkg_id`); **Timeline** (`deliveries/` + `registry/timeline.md` overlay) + **Star-Map** (single-delivery focus, multi-delivery overlay merging identical `pkg_id` ancestors, Timeline badges on Star-Map nodes jumping back to Timeline); unreferenced trials hidden by default (`+N` prior-tries pill on `revised_from` chains + global toggle); inline HTML/PNG/`spec.yaml` preview | Human-driven | Heavy desktop file-explorer GUI; locking Split-Screen vs. Separate-Pages layout before prototyping (split into [10 — Prototype Kangping Timeline vs. Star-Map viewer layouts](10-prototype-kangping-viewer-layouts.md)) |
| **5. Freeze & Coexistence** | v5 Viewer **completely ignores** frozen v1–v4 workdirs inside mixed `<project>/` roots (never parses or touches `workdir-dag.yaml`); v5 CLI write commands cleanly refuse inside frozen v1–v4 dirs | Automatic guardrails | `workdir migrate` / `workdir convert`; rendering v1–v4 DAGs inside the v5 Viewer |

### Key Settled Nuances (Q1–Q9)

- **Q1 (Timeline & Star-Map):** Both views are required, with single-delivery focus, multi-delivery overlay (merging identical `pkg_id` nodes to expose shared bases and forks), and clickable Timeline badges on Star-Map nodes jumping back to Timeline. Layout comparison (Split-Screen collapsible rail vs. Timeline-first + Star-Map view) is deferred to [10 — Prototype Kangping Timeline vs. Star-Map viewer layouts](10-prototype-kangping-viewer-layouts.md).
- **Q2 (Read-only boundary):** Viewer is strictly read-only with zero disk writes.
- **Q3 (Diff scope + `03` hint):** Built-in CLI 3-way mechanical Diff is explicitly a lightweight close-relative/debugging tool (for `--from` tweaks, Hosted parameter edits, and `pkg_id` drift diagnosis); for substantially rewritten/unrelated packages it simply reports divergence across sections. Deep engineering comparisons run as multi-input comparison `Verify` packages. *(Hint carried to `03`: encourage Scripted recipes to read key parameters from `spec.yaml` rather than hardcoding, without enforcing it.)*
- **Q4 (`Project` + `Current Slot`):** `Project` is first-class; `Pin` merges into `Project Registry`'s `Current Slot` (`registry/current/<slot>` → 1 `pkg_id` + 1-line note; updates overwrite/supersede the slot cleanly). Multi-discipline baselines (e.g., wind + chemical) compose into a normal multi-input assembly `Build` package pointed to by one `Current Slot`.
- **Q5 (Honest `Verify`):** Basic mechanical checks run before `Draft` `seal`; `Verify` delivers human-eyeball visual evidence or independent cross-checks without creating false "Verified ✅" security theater or blocking urgent deliveries.
- **Q6–Q8:** Default-hide unreferenced trials (`+N` pill + toggle); `doctor` strictly read-only across 4 checks; v5 Viewer never parses/touches v1–v4 directories.
- **Q9 (Prototype fork):** Created [10 — Prototype Kangping Timeline vs. Star-Map viewer layouts](10-prototype-kangping-viewer-layouts.md) (`Blocked by: 09`, blocking `08`, parallel to `03`–`06`).
