# 05 — Decide Build vs. Verify boundaries and cross-workdir Closure Copy

**Type:** grilling
**Status:** resolved
**Blocked by:** 03
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.

HITL decision ticket: requires live grilling with the user (`grilling` + `domain-modeling`). Set `Status: claimed` before starting work.

## Question

What is the clean boundary between `Build` and `Verify` packages, and how does cross-workdir Closure Copy interact with package identity and the `<= 4` layer depth guideline?

## Agreed inputs (settled, do not reopen)

- Package roles are `Source`, `Build`, and `Verify`; `Verify` depends on `Build` so adding human-review artifacts never alters `Build` `pkg_id`.
- Cross-workdir reuse copies the target package and its upstream closure into the new case's `store/` (Closure Copy), preserving per-case self-containment and freezability.
- Recommended maximum lineage depth from `Source` to terminal `Build`/`Verify` is `<= 4` layers.

## Unresolved decisions (this ticket)

1. **Human-readable visual preview boundary:**
   - Strict split (`Build` outputs data + machine sanity checks only; all human-facing HTML/PNG plots live in `Verify` packages) vs. pragmatic hybrid (`Build` may include a lightweight `preview/` sanity plot/summary, while deep checks, cross-variant comparisons, and post-hoc reviews live in independent 0..N `Verify` packages).
2. **Verify package semantics & multi-target verification:**
   - Can a single `Verify` package depend on multiple `Build` packages (e.g., comparing 3 turbine/discount schemes side-by-side)?
   - Should `Verify` emit structured check outcomes (`pass` / `warn` / `fail` + summary) alongside HTML/PNG so Delivery Zone and visualization can badge verification status without mutating `Build`?
3. **Closure Copy identity & depth accounting:**
   - When copying `pkg:X` from Case A to Case B, does Case B's `store/` retain `X` and all its ancestors verbatim with identical `pkg_id` (and original depth), or allow an explicit "rebase/flatten to Source" option if a chain approaches/exceeds 4 layers?
   - How is the `<= 4` layer recommendation surfaced (advisory lint warning in CLI and visual indicator in Star-Map vs. hard gate)?

## Not asked here

- Delivery links and `dispatch.yaml` format (ticket 06).
- Star-Map visual layout for Verify nodes (ticket 08).

## Answer

Settled the `Build` vs. `Verify` boundaries, strict terminal-leaf `Verify` DAG rule, free-form `Verify` preview conventions, `impl.env_required` secret declaration (additive refinement to `03`/`04`), strict verbatim `Closure Copy`, and exact `<= 4` Shallow Lineage depth accounting (Q1–Q6) with the user on 2026-12-04. All decisions satisfy [09 — Define v5 Store Feature & Operations Map (intent & capability boundary)](09-feature-and-operations-map.md) with no Store purity conflicts, and spawned [11 — Audit real workdir file formats and non-blocking Viewer preview requirements](11-audit-viewer-file-formats-and-preview-requirements.md) to supply empirical evidence for embedded file-format previewers in [08 — Decide Delivery-first visualization contract, CLI coexistence, and permanent freeze governance](08-visualization-and-governance-handoff.md).

### 1. `Build` vs. `Verify` output boundary & expanded-files-only Store rule (Q1)

- **Role-by-change-axis separation (no special `Build/out/preview/` subfolder):**
  - Core computational `Build` packages focus on primary engineering outputs (keeping `pure` hermeticity and stable `pkg_id`). Hosted tools are not forbidden from writing their native lightweight diagnostic/summary files into `out/`, and there is no reserved `out/preview/` subdirectory inside `Build`.
  - **1-hop recipient packaging `Build`:** When preparing an outbound bundle for a specific audience (e.g., selected subset of `Build_core` + audience-specific verification spreadsheet/diagram + recipient-facing `out/README.md`), author it directly as a 1-hop downstream `Build` (`Build_core → Build_pack_A`, `role: build`) rather than inserting an extra intermediate `Verify` layer. The package's root `README.md` remains internal engineering notes, while recipient-facing instructions live inside `out/`.
  - **Expanded individual files only in Store `out/`:** Store packages hold expanded individual files in `out/` — never redundant `.zip` mirrors of files already present in `out/` (eliminating Kangping's 77.8 MB duplicate ZIP bloat, keeping `manifest.json` `outputs` SHA-256 receipts transparent per file, and enabling direct Viewer inspection). Outbound `.zip` or real-folder packaging keyed by `<sent-date>-<dispatch-id>` belongs strictly to Delivery Zone ([06 — Decide Delivery Zone links, dispatch ledger, optional Pins, and Registry overlay contract](06-delivery-zone-and-registry-contract.md)).
  - **Independent `Verify` packages (`0..N`):** Self-inspection reports (`self-verify`), Excel COM spot-checks, online basemap QA maps (e.g., Tianditu), and multi-scheme comparisons live in independent `Verify` packages with their own self-facing `README.md`, leaving upstream `Build` `pkg_id` untouched.
  - **No cross-package OS links inside `store/<pkg>/out/`:** Immutable Store directories never contain OS Symlinks/Junctions pointing to upstream packages. Side-by-side `Build` + `Verify` reading is provided zero-copy by the read-only Viewer ([08](08-visualization-and-governance-handoff.md) / [10](10-prototype-kangping-viewer-layouts.md)) and Delivery Zone Links ([06](06-delivery-zone-and-registry-contract.md)).

### 2. Strict terminal-leaf DAG rule for `Verify` (Q2)

- **`role: verify` is strictly terminal (hard rule at `seal`):** A `Verify` package may depend on `1..N` `Source` and/or `Build` packages, and **no `Build` or `Verify` package may reference a `Verify` package in its `inputs`**.
- The Store DAG partitions cleanly into `Source → Build* → (optional Verify leaves)`. Any multi-input comparison table/figure intended to feed a downstream deliverable (e.g., Kangping `axis-4` evidence feeding a `snippet-docx` report) is a `role: build` package.

### 3. Free-form `Verify` `out/` & deterministic preview heuristic (Q3)

- **Zero verdict schema & zero fake "✅" theater:** `Verify` packages write free-form human-readable files into `out/` (HTML, PNG/SVG, XLSX, CSV, Parquet, GPKG, Markdown) with no required structured `pass`/`warn`/`fail` JSON schema and no new `manifest.json` verdict fields (upholding [09](09-feature-and-operations-map.md) Q5).
- **Deterministic Viewer default preview order:** When opening a `Verify` package, the Viewer selects its initial preview by fixed precedence: `out/index.html` → first `*.html` → `*.png`/`*.svg` → `out/report.md` → `README.md`, while exposing all other files in the package file tree. Concrete embedded previewers (images, CSV, Parquet + YAML/JSON footer metadata, GeoPackage `.gpkg`/KML + optional `TIANDITU_API_KEY` basemap, and non-blocking fault isolation) are audited in [11](11-audit-viewer-file-formats-and-preview-requirements.md) and finalized in [08](08-visualization-and-governance-handoff.md).

### 4. Host secrets & online API verification (`impl.env_required`, Q6 — additive refinement to `03`/`04`)

- **Names-only secret declaration:** Recipes needing host-provided API keys or credentials (e.g., `TIANDITU_API_KEY` to render static/HTML verification maps directly via Tianditu API without live QGIS) declare **only variable names** in `spec.yaml` under `impl.env_required: [VAR_NAME, ...]` (included in `identity.impl`). **Secret values (and hashes of secret values) MUST NEVER be written to `spec.yaml` or `manifest.json`.**
- **Params vs. Env:** Non-secret knobs affecting output (e.g., zoom level, tile layer) belong in `params:` (hashed in `spec_hash`), not `env_required`.
- **Fail-fast runtime pre-flight:** Before executing `draft run` or `seal`, the CLI verifies every var listed in `impl.env_required` is present and non-empty in the process environment (fail-fast if missing), while preserving standard Windows OS and proxy environment variables so `uv` and network clients work reliably.
- **Purity pairing:** Online APIs (e.g., `tianditu-tile-api`) declare `impl.externals: [{ name: tianditu-tile-api, assumed: impure }]` under [04](04-draft-lifecycle-and-build-purity.md)'s purity mechanism — marking `meta.hermeticity: "impure"` and folding rendered `out/` into `pkg_id` while upstream computational `Build` packages remain `pure`.

### 5. Strict verbatim `Closure Copy` & operational contract (Q4)

- **Verbatim `inputs` closure only (no `--flatten-as-source`):** Reusing `pkg:X` from another Case copies `X` and its complete transitive `inputs` dependency closure byte-for-byte into the destination Case's `store/`, preserving identical `pkg_id`s and `manifest.json` so multi-delivery Star-Map overlay merges shared ancestors cleanly across Cases. Flattening a Store package into a fake `Source` package is permanently ruled out (consistent with [03](03-package-model-and-identity.md) Q3).
- **Closure scope & integrity defaults:**
  - Copies strictly data dependencies (`inputs` closure); **never** copies non-data `meta.revised_from` prior trial siblings (dangling `revised_from` references in the destination Case are harmlessly ignored by Viewer).
  - Copying a `Build` does not implicitly pull attached `Verify` packages; explicitly running `closure-copy` on a `Verify` package pulls that `Verify` package plus its target `Build` and upstream closure.
  - Idempotently skips any `pkg_id` already present and SHA-256-intact in destination `store/`; fails fast if either the source copy or an existing destination copy fails integrity verification.
  - Allowed across Cases within the same Project and across distinct Projects (e.g., shared regional meteorological or turbine catalog packages).

### 6. Exact `<= 4` Shallow Lineage depth formula & soft advisories (Q5)

- **Exact formula:**
  - `depth(Source) = 0`
  - `depth(Build) = 1 + max(depth(input) for input in inputs)`
  - `Verify` adds `0` compute hops (terminal leaf attachment, excluded from the 4-layer compute budget so attaching `Verify` packages to a depth-4 `Build` never triggers false warnings).
- **Non-blocking advisories (`depth(Build) > 4`):** Never blocks `seal` or workflow execution; surfaced consistently in three places:
  1. Single-line non-blocking advisory at `seal` completion;
  2. `Doctor` check #3 soft advisory ([09](09-feature-and-operations-map.md));
  3. Subtle depth indicator on Star-Map nodes ([08](08-visualization-and-governance-handoff.md)).

### Handoff notes to downstream tickets

- [06 — Decide Delivery Zone links, dispatch ledger, optional Pins, and Registry overlay contract](06-delivery-zone-and-registry-contract.md): Design Delivery-side dereferencing outbound pack/export (`--zip` / `--dir` keyed by `<sent-date>-<dispatch-id>` + `zip_sha256` in `dispatch.yaml`) now that Store `out/` holds expanded individual files only.
- [07 — Prototype PPU end-to-end walkthrough in v5 package model](07-ppu-end-to-end-prototype.md): Exercise 1-hop recipient packaging `Build` (expanded files only, no redundant ZIP in `store/`), independent terminal `Verify` packages, `Closure Copy` across Cases, and depth accounting.
- [08 — Decide Delivery-first visualization contract, CLI coexistence, and permanent freeze governance](08-visualization-and-governance-handoff.md): Incorporate deterministic `Verify` default preview order, embedded format previews & non-blocking fault isolation from [11](11-audit-viewer-file-formats-and-preview-requirements.md), and Star-Map `depth > 4` soft indicators.
