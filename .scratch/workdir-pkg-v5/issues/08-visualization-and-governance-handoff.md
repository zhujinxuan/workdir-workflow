# 08 — Decide Delivery-first visualization contract, CLI coexistence, and permanent freeze governance

**Type:** grilling
**Status:** resolved
**Blocked by:** 02, 06, 07, 09, 10, 11
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.

HITL decision ticket: requires live grilling with the user (`grilling` + `domain-modeling`). Set `Status: claimed` before starting work.

Blocked by [02 — Audit wayfinder-maps visualization and real PPU workdir contracts](02-wayfinder-maps-and-ppu-audit.md), [06 — Decide Delivery Zone links, dispatch ledger, optional Pins, and Registry overlay contract](06-delivery-zone-and-registry-contract.md), [07 — Prototype PPU end-to-end walkthrough in v5 package model](07-ppu-end-to-end-prototype.md), [09 — Define v5 Store Feature & Operations Map (intent & capability boundary)](09-feature-and-operations-map.md), [10 — Prototype Kangping Timeline vs. Star-Map viewer layouts](10-prototype-kangping-viewer-layouts.md), and [11 — Audit real workdir file formats and non-blocking Viewer preview requirements](11-audit-viewer-file-formats-and-preview-requirements.md).

## Question

What is the Delivery-first Star-Map + overlaid Timeline visualization contract, how does the v5 CLI coexist with frozen v1–v4 workdirs, and how is the permanent "no-migrate" freeze invariant codified in `AGENTS.md` and ADRs?

## Agreed inputs (settled, do not reopen)

- Humans do not browse `<case>/store/` or `<case>/drafts/` directly; Visualization is a first-class human window into package lineage, `spec.yaml` / recipe diffs, and `Verify` HTML/PNG previews.
- Inspired by `rengwu/wayfinder-maps`: pure local declarative files, no heavy always-on server required, Star-Map dependency graph focused from Deliveries backward (`<= 4` layers), with unreferenced prototype clusters folded by default.
- Permanent freeze invariant: cross-major-version upgrades always freeze prior workdirs read-only; `workdir migrate` / `workdir convert` or any automated legacy migration command will **never** be implemented.

## Unresolved decisions (this ticket)

1. **Delivery-first Star-Map + Timeline visualization contract:**
   - Strictly read-only Viewer (zero writes; OS handoffs `Open in Explorer` / `Copy pkg_id`) that **completely ignores frozen v1–v4 workdirs** inside mixed `<project>/` folders.
   - Lock the winning layout from [10 — Prototype Kangping Timeline vs. Star-Map viewer layouts](10-prototype-kangping-viewer-layouts.md) (single-delivery focus, multi-delivery overlay merging identical `pkg_id`s, Timeline badges jumping back to Timeline) and node visual language (`Source` / `Build` / `Verify` / `Delivery` / `Current Slot` / `Registry` event).
   - **Interactive clickable Delivery `dispatches[]` hover popover:** Keep Timeline rows compact (2 lines) while surfacing appended dispatch details (`recipient`, `channel`, `sent_at`, `note`, `bundle_file`) via an interactive hover-intent popover (`pointer-events: auto`, ~220ms grace period, click-to-pin, direct `explorer /select` on outbound `.zip` with `pruned` fallback to `deliverable/`).
   - **Confirmed hash-neutral display `title` (`README.md` H1 + CLI `retitle`):** Physical `store/<slug>-<short8>/` directories stay immutable (preserving Delivery symlinks & `pkg_id`); package display `title` reads from unhashed package-root `README.md` H1 (Delivery title from `delivery.yaml` `title:`), mutable post-seal via a lightweight CLI `retitle` command (for agents & humans) or read-only Viewer OS handoff (`打开 README.md`) — finalize exact H1 parsing fallback (`slug`) and `retitle` CLI syntax/target resolution (`pkg_id` vs `delivery:`).
   - Folding rules for unreferenced trials (default-hidden, `+N` prior-tries pill on `revised_from` chains + global toggle) and `> 4` layer depth warnings.
   - How `Verify` HTML/PNG reports, `spec.yaml`, recipe diffs, and embedded file-format previews (images, CSV, Parquet + YAML/JSON metadata, KML/map with optional `TIANDITU_API_KEY`, non-blocking fault isolation grounded in [11 — Audit real workdir file formats and non-blocking Viewer preview requirements](11-audit-viewer-file-formats-and-preview-requirements.md)) open or preview inline, and viewer delivery format (e.g., generated static HTML vs. on-demand local `serve` command).
2. **CLI surface & coexistence with frozen v1–v4:**
   - Command naming (`pkg` / `workdir` subcommands / new CLI entry point, plus the `retitle` verb over package `README.md` H1 / `delivery.yaml`) and how it treats frozen v1–v4 workdirs (read-only inspection or clean refusal with agent-reauthor guidance, zero mutation).
   - Which retired v4 concepts/commands are explicitly dropped in the v5 spec (`axis`, `step io`, `intake`, `integrate`, `convert`, etc.).
3. **Governance codification (exact contract for `AGENTS.md` & ADR):**
   - Exact wording and placement of the permanent no-migrate freeze invariant in:
     - `workdir-workflow` repo `AGENTS.md`
     - `C:/Users/zhu_j/workspace/workdirs/AGENTS.md`
     - A dedicated ADR under `workdir-workflow/docs/adr/` (drafted/authorized at spec handoff).
4. **Spec handoff readiness:**
   - Reconcile the final concrete Feature & Operations Map (incorporating any amendments surfaced during `03`–`07` against [09 — Define v5 Store Feature & Operations Map (intent & capability boundary)](09-feature-and-operations-map.md)) and finalize the [glossary.md](../glossary.md) → repo `CONTEXT.md` merge/retirement plan.
   - Confirm all tickets 01–09 compose cleanly into an implementation-ready v5 specification with no unresolved contradictions.

## Not asked here

- Writing the final `spec.md` or implementing production CLI/UI code (follows after this map closes).

## Answer

Settled the Delivery-first HTTP Viewer contract, 4-group `wpkg` CLI coexistence & frozen v1–v4 hard refusal, Phase-1 file-level `Source` Blob CAS + `rustfs`/UUID-HDD mirrors, retirement of `<project>/registry/assets/`, Permanent Freeze governance & two-step cutover schedule, and reconciled Feature Map / Phase-1 vs. Phase-2 boundary with the user on 2026-12-05/06. All 11 tickets on [Workdir package workflow v5 decision map](../map.md) are now resolved with zero open contradictions.

### 1. Delivery-first Visualization & Non-Blocking HTTP Viewer Contract (Q1, Q6, Tickets 10 & 11)

- **Delivery stack:** On-demand, ephemeral, strictly read-only local Bun HTTP server (`wpkg project view [project]`) binding `127.0.0.1` for the active foreground session only — zero background daemon, zero SQLite event store, zero disk writes to `store/`, `deliveries/`, or `registry/`, and **completely ignores frozen v1–v4 workdirs** (directories carrying `workdir-dag.yaml`) inside mixed `<project>/` roots. Static `--export-html` snapshot export is deferred to Phase-2.
- **Layout & visual language (locked from [10](10-prototype-kangping-viewer-layouts.md)):**
  - **Layout A:** Collapsible left Project Timeline rail + live Star-Map + slide-over read-only Inspector Drawer.
  - **High-contrast daylight palette & progressive disclosure:** Light surfaces (`#ffffff` / `#f8fafc` dot-grid) with dark ink (`#0f172a` / `#334155`, `>= 12px` labels); defaults on launch to **1 focused Delivery**; left-rail rows stay compact at **2 lines** (`title`, date, dispatch count); `registry/timeline.md` entries (`## YYYY-MM-DD — <title>` / `## YYYY-MM — <title>`) render as quiet muted dividers with bidirectional cross-highlighting via `../deliveries/<folder>` links.
  - **Zero rainbow Delivery colors:** Single functional accent (`#2563eb`) + role shapes (`□ Source`, `○ Build`, `◇ Verify`) + dashed convergence ring on shared multi-delivery ancestors + hover upstream path illumination. Horizontal port-routed Bezier edges with `paint-order: stroke` label halos.
  - **Zero-copy `Build` + `Verify` preview, folding & badges:** Clicking a `Build` surfaces attached `Verify` previews using [05](05-build-vs-verify-and-closure-copy.md)'s deterministic precedence (`out/index.html` → first `*.html` → `*.png`/`*.svg` → `out/report.md` → `README.md`); unreferenced trials fold by default behind `+N` pills on `revised_from` chains (+ global toggle); `depth > 4` renders a non-blocking `D5+` advisory indicator; Inspector surfaces `meta.hermeticity` (`pure` / `assumed-pure` / `impure`) and `Source` dehydration state (`dehydrated (pullable)` vs. local).
- **Interactive `dispatches[]` hover popover:** Compact 2-line Timeline rows reveal appended dispatch records (`recipient`, `channel`, `sent_at`, `note`, `bundle_file`) via an interactive clickable hover-intent popover (`pointer-events: auto`, ~220 ms close grace period, click-to-pin, direct `explorer /select` on outbound `.zip`/`.7z` with graceful `pruned` fallback to `deliverable/`).
- **Hash-neutral display titles & cross-Case resolution:** Physical `store/<slug>-<short8>/` directories stay immutable. Package display title reads from unhashed package-root `README.md` H1 (Delivery title from `delivery.yaml` `title:`), falling back to `slug`. If manual edits cause copies of the same `pkg_id` across Cases to diverge, Viewer resolves deterministically: `manifest.meta.origin_case` copy's `README.md` H1 → focused Delivery's Case copy → latest `README.md` `mtime` → `slug`.
- **3-tier non-blocking preview matrix & security guardrails (grounded in [11](11-audit-viewer-file-formats-and-preview-requirements.md)):**
  - **Tier 1 (native inline):** `HTML` (`<iframe sandbox="allow-scripts">`, pre-mount size cap `<= 15 MB`), `PDF` (browser-native read-only inline preview, cap `<= 30 MB`, zero accidental edit risk), images (`PNG`/`JPG`/`SVG`/`WebP` with non-fatal `onerror` fallback), text/configs (`MD`/`YAML`/`JSON`/`TOML`/`TXT`, UTF-8-SIG BOM stripped, HTTP `Range` cap `<= 512 KB`).
  - **Tier 2 (bounded non-blocking structured/geo):**
    - `CSV`/`TSV`: HTTP `Range` prefix + Web Worker preview capped at `<= 200` rows (UTF-8-SIG BOM aware).
    - `Parquet`: HTTP `Range` footer + `hyparquet` Web Worker surfacing **schema + BOTH `ARROW:schema` and Thrift `FileMetaData.key_value_metadata`** (auto-formatting embedded JSON/YAML metadata) + `<= 100` head rows.
    - `KML` & `GeoPackage (.gpkg)`: Leaflet map + thin read-only server slice endpoint opening `.gpkg` with SQLite `mode=ro&immutable=1` (zero `-wal`/`-shm` sidecar creation) and reprojecting CGCS2000 GK → WGS84, capped at `<= 5,000` features; overlays Tianditu tiles when `TIANDITU_API_KEY` is set in env and degrades gracefully to a clean graticule canvas when unset or returning `403`/`418`.
  - **Tier 3 (metadata + OS handoff):** `.xlsx`, `.docx`, `.zip`/`.7z`, `.rsf`/`.wtg`/`.shp`, and oversized/binary files → display file size + SHA-256 + `Open in Explorer` (`explorer /select`) / `Open Default App` (reminding users that any accidental Store edit is flagged by `doctor` and replayable).
  - **Authoring convention (for v5 `SKILL.md`):** Internal/self-review `Build` and `Verify` packages prefer lightweight read-only browser-native formats (`CSV`/`Parquet`/`HTML`/`PNG`/`Markdown`/`PDF`), reserving `.xlsx`/`.docx` primarily for recipient-facing 1-hop packaging `Build`s (optionally paired with `.pdf` for layout review).
  - **Fault isolation & path confinement:** `AbortController` + selection generation token cancelling in-flight HTTP fetches and terminating stale Workers immediately on node/file switch; 5 s per-file timeout + per-preview error boundaries; OS handoff endpoints (`POST /api/open-explorer`, `POST /api/open-file`) strictly path-confined to the active `<project>/` root with zero disk writes.

### 2. Unified `wpkg` CLI, Coexistence with Frozen v1–v4, & `Source` Blob CAS (Q2a, Q2b, Q3, Q5, Q7)

- **Single binary & 4-group command structure:** Single CLI entrypoint **`wpkg`** (`bun {SKILL}/src/cli/wpkg.ts`) grouped strictly by blast radius:
  - `wpkg project`: `deliver`, `deliver attach-verify`, `deliver pack`, `dispatch`, `slot set|list`, `retitle <pkg_ref|delivery:<folder>> "<title>"` (syncs unhashed `README.md` H1 across all Case copies of `pkg_id` within the enclosing `<project>/`, or updates `delivery.yaml` `title:`), `repair-links`, `doctor`, `view [project]`.
  - `wpkg case`: `new <slug> --project <p>`, `copy <pkg_ref>` (`Closure Copy`), `doctor`.
  - `wpkg pkg`: `ingest <slug> --from <path>` (strictly non-destructive copy-only; zero `--move` and no `<case>/inbox/`), `draft new [--from <pkg_ref> [--detach]] | run [--check] | list | discard`, `seal`, `diff <pkgA> <pkgB>`, `trace <pkg_ref>`.
  - `wpkg blob`: `push [project|case]`, `pull <case|pkg_ref>`, `prune [--budget 10GB] [--case <c>]`, `status`.
- **Cross-command `<pkg_ref>` sugar:** Every command accepting `<pkg_ref>` resolves full or unique-prefix `pkg_id`, `delivery:<folder>`, and `current:<slot>`.
- **Exit codes & JSON contract:** `--json` emits one structured JSON document; exit codes: `0` ok, `1` doctor/self-check failure, `2` usage/validation/v1–v4 freeze refusal, `3` dirty-repo/precondition/mirror-offline failure, `4` IO/corrupt-state error.
- **Terminology boundary:** Internal domain language, CLI, schemas, Viewer UI, and external communication standardize on **`Case`**; **`workdir`** is retained solely as the workspace root directory name (`workdirs/`) and skill trigger keyword in `workdir-workflow` `SKILL.md` description.
- **v4 retirement & v1–v4 hard refusal:** Tag `v4-frozen` before cutover, then remove all v4 write commands (`axis`, `step`, `result`, `intake`, `review`, `integrate`, `convert`, old-writer island) from active code and `SKILL.md`. Any `wpkg` invocation targeting or running inside a frozen v1–v4 directory (`workdir-dag.yaml`) exits with code `2` (zero writes, zero legacy schema parsing) and prints re-ingest guidance.
- **File-granularity `Source` Blob CAS (Phase-1 anti-SSD-bloat architecture):**
  - **Local shared cache:** `<workdirs-root>/.wpkg-blobs/sha256/<aa>/<bb>/<full-64-hex>` (same volume as `workdirs/`, default soft budget `10 GB` LRU, cached blob files set read-only `+R` / `0444`).
  - **Store materialization:** `<case>/store/<source-pkg>/out/<relpath>` uses **NTFS Hardlinks** into `.wpkg-blobs/` (zero extra bytes across Cases/Projects on the same volume, native regular-file compatibility across Python/QGIS/`ppu-pipeline`/`7z`, `+R` preventing accidental shared-blob corruption; falls back to file symlink/copy if cross-volume). `Build` and `Verify` packages keep normal real files in `out/` so Deliveries never dehydrate.
  - **Mirrors (per-machine config, priority order):** (1) `rustfs` mount (`~/rustfs-mounted/wpkg-blobs/sha256/<aa>/<bb>/<hash>`, checked via `.keep` sentinel — verified mounted on host), (2) optional removable HDD resolved strictly by **Volume UUID + root `.wpkg-mirror.json` (`mirror_uuid`)** (never hardcoded drive letters).
  - **Lifecycle & hard safety invariant:** `ingest` hashes files → deduplicates into `.wpkg-blobs/` (`0444`) → immediately mirrors missing hashes to online mirrors (idempotent skip on matching `sha256`+size, zero mutation of `manifest.json`) → hardlinks into `out/`. Offline `ingest` succeeds locally and catches up via `wpkg blob push`. `wpkg blob prune` LRU-evicts oldest `Source` blobs over budget and unlinks their `out/` hardlinks (leaving `manifest.json`/`spec.yaml`/`README.md` intact as a dehydrated `Source`) with the **hard safety rule: NEVER evict a blob not verified present on at least one mirror**. `draft run`/`seal`/`case copy`/Viewer transparently auto-pull dehydrated `Source` blobs when a mirror is online (failing with Exit 3 if offline); `doctor` reports dehydrated `Source` files as `dehydrated (pullable)` alongside `check.py` parity, leftover `store/.staging-*`, `outbound/` `pruned` status, `depth > 4` advisories, and orphaned `drafts/`. Syncthing `.stignore` excludes `*/drafts/`, `*/store/.staging-*`, and `/.wpkg-blobs/`.

### 3. Governance Codification, Full Rewrite Scope & Two-Step Cutover Schedule (Q4)

- **Two ADRs planned under `workdir-workflow/docs/adr/`:**
  - `0009-permanent-freeze-no-migrate.md` (supersedes `ADR-0008`): codifies the Permanent Freeze Invariant — all prior-major directories are permanently frozen read-only; `migrate`, `convert`, and backward-compatible writes are permanently prohibited.
  - `0010-v5-store-blob-cas-and-ephemeral-viewer.md` (evolves `ADR-0005`): codifies immutable Store Packages, `Source` file-level Blob CAS + mirror dehydration, and the on-demand ephemeral read-only local HTTP Viewer (zero daemon, zero SQLite, zero server writes).
- **Exact Permanent Freeze wording & full rewrite scope:**
  - `workdir-workflow/AGENTS.md` adds `## Format Governance (Permanent Freeze Invariant)`:
    > Every major `workdir-workflow` format version permanently freezes all prior-version directories read-only. Agents MUST NEVER design, propose, or implement `migrate`, `convert`, or backward-compatible writes to frozen v1–v4 `workdir-dag.yaml` trees (see `ADR-0009`).
  - `C:/Users/zhu_j/workspace/workdirs/AGENTS.md` undergoes a **full v5 rewrite** at cutover (replacing all v4 step-DAG/`workdir-dag.yaml`/`workdir import`/`verify.py`/`step-status done` rules and deleting the stale `http://127.0.0.1:12721` UI line with `Case`/`wpkg`/`store/`/`deliveries/`/`wpkg blob`/`check.py`/`Verify` + Permanent Freeze rules).
  - `workdir-workflow/SKILL.md`, `workdir-workflow/commands/`, and `workdir-workflow/CONTEXT.md` (merging [glossary.md](../glossary.md) and demoting v4 terms to `references/v4-frozen-glossary.md`) undergo full v5 rewrites at cutover, explicitly preserving `workdir` in `SKILL.md` description as a trigger keyword.
- **Two-step landing schedule:**
  - **Step 1 (at v5 `spec.md` approval, before implementation coding):** Land `ADR-0009`, `ADR-0010`, and `workdir-workflow/AGENTS.md` freeze rule so coding agents never introduce migration/compat layers while daily v4 work continues undisturbed.
  - **Step 2 (at `wpkg` CLI ready & cutover day):** Tag `v4-frozen`, drop v4 writers, and atomically switch `workdirs/AGENTS.md`, `SKILL.md`, `commands/`, and `CONTEXT.md` to v5 so daily sessions never call an unimplemented `wpkg` command.
- **Note on existing `kangping/`:** v5 coexists natively inside mixed `<project>/` folders (ignoring frozen v1–v4 folders and preserving existing QGIS `.qgz` and Obsidian absolute path references); optionally backing up `kangping/` → `kangping-v4/` to start a clean `kangping/` is also compatible after checking active QGIS/Obsidian path links.

### 4. Reconciled Feature Map, Phase-1 vs. Phase-2 Boundary, & Spec Handoff Readiness

- **Reconciliation amendments across earlier tickets/baseline (per [09](09-feature-and-operations-map.md) reconciliation rule):**
  1. **Retires `<project>/registry/assets/`** (amends [workflow-baseline.md](../workflow-baseline.md) §4, [06](06-delivery-zone-and-registry-contract.md) §6, and [09](09-feature-and-operations-map.md)): `<project>/registry/` holds strictly `timeline.md` and `current/<slot>/`; official authoritative project inputs enter as normal `Source` Packages (gaining `pkg_id`, Star-Map edges, and `rustfs`/HDD CAS backup) exposed via `registry/current/<slot>/` Links.
  2. **Upgrades `Source` storage to file-level Blob CAS** (amends [03](03-package-model-and-identity.md) §3, [05](05-build-vs-verify-and-closure-copy.md) §1 & §5, and [09](09-feature-and-operations-map.md)): Clarifies [05](05-build-vs-verify-and-closure-copy.md)'s link rule — cross-package Directory Symlinks/Junctions inside `store/` remain forbidden, while `Source` `out/` files use file-level Hardlinks into read-only `.wpkg-blobs/`; `Closure Copy` re-hardlinks `Source` files (auto-pulling if dehydrated and a mirror is online).
  3. **Locks [07](07-ppu-end-to-end-prototype.md) refinements:** `drafts/<slug>-<draft6>/`, `manifest.meta.{created_host, origin_workdirs_root, origin_case}`, and thin CLI Runner + `V5_CONTEXT`.
- **Phase-1 vs. Phase-2 boundary:**
  - **Phase-1 (v5 implementation spec scope):** `wpkg {project, case, pkg, blob}`, `Source` Blob CAS (`10 GB` LRU + `rustfs` + UUID HDD), Delivery Zone & Registry (`timeline.md` + `current/`), 3-tier non-blocking HTTP Viewer, and Permanent Freeze governance.
  - **Phase-2 (deferred; interfaces preserved):** Direct S3 SDK (reuses identical `sha256/<aa>/<bb>/<hash>` key layout & `manifest.json` `extensions`), long-retention-gated (`> 1–2 yr`) unreferenced `Build`/`Verify` Store GC, static `--export-html` Viewer snapshot export, and bidirectional incoming+outgoing Timeline view.
- **Follow-on Wayfinder effort:** QGIS ↔ v5 integration (`workdir-map-to-qgis` adapting to `deliveries/` / `registry/current/` / `store/`) is tracked as a separate follow-on Wayfinder map.
- **Spec handoff status:** Ready to draft `.scratch/workdir-pkg-v5/spec.md` and decompose implementation tickets.
