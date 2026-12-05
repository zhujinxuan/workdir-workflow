# 06 — Decide Delivery Zone links, dispatch ledger, optional Pins, and Registry overlay contract

**Type:** grilling
**Status:** resolved
**Blocked by:** 01, 03, 09
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.

HITL decision ticket: requires live grilling with the user (`grilling` + `domain-modeling`). Set `Status: claimed` before starting work.

Blocked by [01 — Audit Windows link primitives and read-only Store mechanics](01-windows-links-and-store-primitives.md) (Windows Junction/Symlink behavior) and [03 — Decide core package model, identity hash, and Hosted vs. Scripted recipes](03-package-model-and-identity.md) (package paths/identities).

## Question

What are the exact directory structure, link repair mechanics, `dispatch.yaml` schema, optional prominence annotations, and Registry decoupling rules for `<project>/deliveries/` and `<project>/registry/`?

## Agreed inputs (settled, do not reopen)

- `<project>/deliveries/` is the clean, human-readable project-level delivery timeline containing Links into `../<case>/store/<pkg_id>` and strictly factual send records.
- Delivery recording is the user's responsibility (external send metadata supplied by the user); agents must never guess external milestones or infer scheme adoption from a send.
- `<project>/registry/` holds low-frequency user-dictated narrative (`timeline.md` for macro external events like 可研修编/发改委更改, `current/`, rare official `assets/`). Messy case raw inputs never enter `registry/assets/`.
- Visualization overlays `deliveries/` and `registry/timeline.md` read-only on one timeline while keeping write paths strictly decoupled.

## Unresolved decisions (this ticket)

1. **`<project>/deliveries/` structure & 1-to-N sends:**
   - Folder naming convention (e.g., `YYYY-MM-DD-<recipient>-<slug>/` vs. package-centric folder with append-only `dispatches.yaml` when the same package is sent via WeChat on Monday and email on Wednesday).
   - How `deliverable/` and `verification/` links are materialized based on ticket 01 findings (e.g., directory Junctions regenerated from portable relative paths in `dispatch.yaml` via a `repair-links` command if `<project>/` moves).
   - Whether `Deliver` always stays strictly factual without a hard `Verify` gate (linking attached `Verify` reports if present and displaying none if absent, never stamping a fake "Verified ✅" badge per [09 — Define v5 Store Feature & Operations Map (intent & capability boundary)](09-feature-and-operations-map.md)).
   - **No redundant ZIPs in Store + Delivery-owned outbound bundles (anti-symlink-leak on Windows):** Store `out/` holds **expanded individual files only** (never redundant `.zip` copies of files already in `out/`). Decide the exact Delivery-side dereferencing pack/export contract (e.g., `deliver pack --zip` / `--dir`) that materializes real copied bytes into an outbound bundle folder keyed by `<sent-date>-<dispatch-id>` (with `zip_sha256` recorded in `dispatch.yaml` for easy post-hoc checking/auditing, while remaining safely prunable because canonical expanded files live in `store/`), guarding against Windows symlink/zip pitfalls documented in ticket `01`.
2. **`dispatch.yaml` exact schema:**
   - Required fields (`channel`, `recipient`, `operator`, `sent_at`, `note`, `build_pkg`, `build_relpath`, `verify_pkgs`, optional external archive/ZIP filename + sha256).
3. **`Current Slot` (`registry/current/`) on-disk representation (settled in `09`):**
   - `Pin` is unified into `Project Registry`'s **`Current Slot`** (`<project>/registry/current/<slot>` → exactly 1 `pkg_id` + brief 1-line note; multi-discipline baselines compose into a normal multi-input `Build` package pointed to by one slot). `Rejected` annotations are permanently out of scope.
   - Decide exact on-disk file/link format for `registry/current/<slot>` (metadata pointer vs. Link + note) and how updates cleanly supersede the prior pointer.
4. **Decoupled `registry/` interface:**
   - Minimum structured convention (e.g., optional `[delivery-ref]` or date alignment in `registry/timeline.md`) so the unified viewer can cleanly overlay `deliveries/` and `registry/timeline.md` without forcing `registry/` into rigid YAML or letting agents auto-edit `registry/`.

## Not asked here

- Star-Map visual styling and interactive UI details (ticket 08).
- Automated migration of existing v4 `deliveries/` into the new layout (permanently out of scope).

## Answer

Settled the Delivery Zone directory structure & 1-to-N Dispatch model, Windows Link & `repair-links` safety contract, dereferenced Outbound Bundle packaging & naming, `Current Slot` on-disk layout, and strict Markdown heading convention for `registry/timeline.md` (Q1–Q7) with the user on 2026-12-04. All decisions uphold [09 — Define v5 Store Feature & Operations Map (intent & capability boundary)](09-feature-and-operations-map.md) and [05 — Decide Build vs. Verify boundaries and cross-workdir Closure Copy](05-build-vs-verify-and-closure-copy.md) with no Store purity conflicts (refining the baseline's informal `dispatch.yaml` filename to single-container `delivery.yaml` housing `dispatches[]`).

### 1. `<project>/deliveries/` Structure, Naming & Mutability (Q1, Q6, Q7)

- **Delivery vs. Dispatch separation:** Each `<project>/deliveries/YYYY-MM-DD-<slug>/` folder represents **one Delivery bundle** (permanently bound to 1 immutable `Build` `pkg_id` + `0..N` attached `Verify` packages) containing an append-only `dispatches[]` ledger (`0..N` strictly factual external send events).
  - Forwarding the exact same `Build` to multiple recipients appends entries to `dispatches[]` inside the same Delivery folder (supporting pre-send staging in Explorer as well as 1-to-N sends).
  - Distinct recipient-tailored 1-hop packaging Builds (`Build_pack_A` vs. `Build_pack_B` from [05](05-build-vs-verify-and-closure-copy.md)) have distinct `pkg_id`s and naturally form separate Delivery folders.
- **Folder naming:** `YYYY-MM-DD-<slug>/`, permitting concise Chinese or ASCII slugs with a total folder name length cap of **`<= 40` characters** to protect Windows `MAX_PATH` / Excel path limits inside `deliverable/`.
- **Directory entries:**
  - `delivery.yaml` — single canonical metadata & send-ledger file (`schema: "workdir-delivery/v5"`).
  - `deliverable/` — Directory Link pointing directly to `../../<case>/store/<slug>-<short8>/out` (clean human front door exposing only delivered files, never `manifest.json`/`scripts/`).
  - `verification/<name>/` *(0..N)* — Directory Links pointing to each attached `Verify` package's `out/` (no hard `Verify` gate on `Deliver` and zero fake "Verified ✅" stamps).
  - `outbound/` *(optional, on-demand, safely prunable)* — dereferenced outbound `.zip` / `.7z` archives or real directories exported for external transmission.
- **Post-creation mutability boundary:**
  - `build` (`deliverable/` target `pkg_id`): **permanently immutable** (delivering a new `Build` always creates a new Delivery folder).
  - `dispatches[]` and `verification/`: **append-only** (allowing additional send records and post-hoc attachment of `Verify` reports after urgent sends without altering `deliverable/`).

### 2. `delivery.yaml` Schema (Q7)

Single YAML container per Delivery (`schema: "workdir-delivery/v5"`):

```yaml
schema: "workdir-delivery/v5"
created_at: "2026-11-24T10:30:00+08:00"
build:
  pkg_id: "sha256:..."
  relpath: "../../2026-11-24-kp-hydrosim-uh20338/store/hydrosim-uh20338-a1b2c3d4/out"
verifications:
  - name: "verify-uh20338"
    pkg_id: "sha256:..."
    relpath: "../../2026-11-24-kp-hydrosim-uh20338/store/verify-uh20338-9e8f7a6b/out"
    attached_at: "2026-11-24T11:00:00+08:00"
dispatches:
  - id: "d01"                        # internal ledger row ID only (never used as zip filename)
    sent_at: "2026-11-24T14:20:00+08:00"
    channel: "wechat"                # required free string (wechat, email, usb, portal, ...)
    recipient: "化工专业-张工"         # required
    operator: "zhu_j"                # required
    note: "66组白颗粒20338产线小时输入" # optional
    bundle_file: "outbound/2026-11-24-hydrosim-uh20338-a1b2c3d4.zip" # optional (set when packed)
    bundle_sha256: "sha256:..."      # optional (exact archive SHA-256)
    included_verify: false           # optional (true when packed with --include-verify)
```

### 3. Windows Link Primitives & Safe `repair-links` Contract (Q2, Q7)

- **Link primitive (grounded in [01](01-windows-links-and-store-primitives.md)):**
  - **Primary:** Relative Directory Symlink (`fs.symlinkSync(relpath, linkPath, "dir")`), which works non-elevated with Developer Mode ON, survives `<project>/` renames/moves/drive re-rooting automatically, and is followed transparently by Explorer, WeChat file picker, Excel, Python, `Compress-Archive`, and default `7z a`.
  - **Automatic fallback:** If symlink creation fails with `EPERM` (e.g., Windows machine with Developer Mode OFF), automatically fall back to a Directory Junction passing the **resolved absolute target path** (avoiding the Bun `1.3.14` bare-filename relative Junction quirk observed in [01](01-windows-links-and-store-primitives.md)) and emit a clear CLI notice.
- **`doctor` vs. `repair-links` separation:**
  - `doctor` remains strictly read-only (verifies link existence, target reachability, and target `manifest.json` `pkg_id` parity; checks `outbound/` `bundle_sha256` if present and reports deleted `outbound/` files as `pruned`, not errors).
  - Explicit `repair-links` scans `deliveries/*/delivery.yaml` and `registry/current/*/slot.yaml`:
    1. Resolves each declared `relpath` and verifies the target package's `manifest.json` matches the declared `pkg_id` (fail-fast on mismatch or missing target).
    2. Recreates missing links or replaces stale/broken link objects (`lstat` confirms symlink/junction).
    3. **Hard safety guardrail:** If the on-disk target location is a **real non-link directory or regular file**, `repair-links` **hard-refuses** to delete or overwrite it and reports an error, guaranteeing zero accidental data loss.

### 4. Dereferenced Outbound Bundle Contract (Q3)

- **Default path & naming:** `<delivery>/outbound/<delivery-name>-<pkg_id[:8]>.{zip|7z}` (or directory of the same stem for `--dir`), with optional `--dest <path>` override.
  - Using `<delivery-name>-<pkg_id[:8]>` instead of `<dispatch-id>` keeps filenames globally unique across same-day deliveries in WeChat/email history, maps directly to `<case>/store/<slug>-<short8>/`, and lets repeat dispatches of the same `Build` reuse the same archive without redundant copies.
- **Strict dereferencing & default scope:** Packing always materializes real file bytes (preventing Windows link-stub leaks such as `7z -snl` or Python `os.walk(followlinks=False)` skipping symlinks). Packs `deliverable/` only by default so internal `verification/` reports never leak accidentally; passing explicit `--include-verify` includes `verification/` and appends `+verify` to the archive stem (e.g., `<delivery-name>-<pkg_id[:8]>+verify.zip`).
- **Auditability & prunability:** Full `bundle_sha256` and `bundle_file` are recorded on the corresponding `Dispatch` entry in `delivery.yaml` for post-hoc recipient verification. `outbound/` is explicitly a **safely prunable derived cache** because canonical expanded files live permanently in `<case>/store/`.

### 5. `Current Slot` (`<project>/registry/current/<slot>/`) On-Disk Format (Q4)

- Each named slot occupies a subdirectory `<project>/registry/current/<slot>/` containing:
  - `slot.yaml` (`schema: "workdir-current-slot/v5"`, `slot`, `pkg_id`, `pkg_relpath` relative to `<slot>/`, `note`, `updated_at`, optional single-hop `previous_pkg_id`).
  - `out/` — Directory Link pointing to `<pkg>/out/` using the exact same Relative Symlink primary / Junction fallback / `repair-links` mechanism as `deliveries/`.
- Coexists naturally with human-authored reference docs in `<project>/registry/current/` (such as `技术说明.md`, `原件索引.md`).
- Updating a slot atomically replaces `slot.yaml` (recording the superseded `pkg_id` in `previous_pkg_id`) and re-points `out/` — never accumulating a history array inside `slot.yaml` (historical progression lives in `timeline.md` and `deliveries/`).

### 6. Decoupled `registry/timeline.md` & `registry/assets/` Interface (Q5)

- **Strict lightweight heading format in `registry/timeline.md`:**
  - Entries are delimited strictly by `## YYYY-MM-DD — <title>` (or `## YYYY-MM — <title>` for month-level milestones; separators `—`, `-`, or `|` accepted).
  - Strictly user-dictated prose (agents never auto-infer or auto-write `timeline.md`); section bodies remain rich native Markdown rendered directly by the Viewer and readable natively in VSCode/Obsidian without YAML quoting/escaping traps.
  - Standard relative links `../deliveries/<folder>` (or explicit `[delivery:<folder>]` references) inside a section body optionally enable bidirectional Viewer cross-highlighting and jump links.
- **`registry/assets/` boundary:** Reserved strictly for rare official received project specs/documents. Whenever a Case consumes a file from `registry/assets/`, it enters `<case>/store/` via normal `ingest` as a `Source` package (recording origin in non-hashed `meta.ingested_from`) so every Case remains 100% self-contained.

### Handoff notes to downstream tickets

- [07 — Prototype PPU end-to-end walkthrough in v5 package model](07-ppu-end-to-end-prototype.md) *(now unblocked)*: exercise creating a Delivery folder (`delivery.yaml` + `deliverable/` + `verification/`), recording a Dispatch, exporting a dereferenced `<delivery>-<pkg8>.zip` into `outbound/`, and setting a `registry/current/<slot>/` baseline.
- [08 — Decide Delivery-first visualization contract, CLI coexistence, and permanent freeze governance](08-visualization-and-governance-handoff.md): finalize Viewer parsing for `delivery.yaml`, `registry/current/*/slot.yaml`, and strict `## YYYY-MM-DD` / `## YYYY-MM` `registry/timeline.md` headings (with `../deliveries/<folder>` cross-highlighting), plus CLI commands for `deliver`, `deliver pack`, `dispatch`, `slot set`, `repair-links`, and `doctor`'s `pruned` handling for `outbound/`.
