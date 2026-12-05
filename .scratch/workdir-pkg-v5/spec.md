# Spec: workdir package workflow v5 (wpkg)

**Status:** ready-for-agent
**Labels:** ready-for-agent

## Problem Statement

Engineering analyses across projects (`kangping`, `dingyuan`, `tenggeli`) suffer from four compounding failures under the v4 axis-step DAG model:

1. **Lineage bloat and path breakage:** Real workflows accumulate 5 axes, 8–9 serial dependency layers across workdirs, thousands of lines of `workdir-dag.yaml` boilerplate (`85.2%` in `kangping`, `47.2%` `typed_inputs` in `dingyuan`), and `353`-character nested paths that exceed Win32 `MAX_PATH` (`260`) and Excel path limits (`~218`).
2. **Disk bloat and silent duplication:** Repeated cross-workdir copying (`39.5%` duplicate bytes in `kangping`), redundant `.zip` copies stored inside publication directories (`77.78 MB` across 9 copies), and un-deduplicated multi-hundred-MB raw meteorological/GIS inputs exhaust local SSD capacity.
3. **Weak human visibility and verification gaps:** Analysts have no clean project-level delivery front door or timeline, while real workdirs accumulate `0` human-readable HTML/PNG verification reports alongside scattered ad-hoc scripts. Returning later, it is hard to answer what was delivered, how it was computed, and which trial runs were discarded.
4. **Migration and dual-writer complexity:** Carrying `convert` and old-writer compatibility islands pollutes the steady-state CLI and invites agents to mutate frozen historical workdirs.

## Solution

Replace the mutable v4 axis-step DAG with **workdir package workflow v5 (`wpkg`)**, built around one immutable primitive — the **Store Package** (`Source`, `Build`, `Verify`) — organized into **Project-scoped Delivery & Registry** (`deliveries/`, `registry/`) and **Case-scoped Production** (`<project>/<YYYY-MM-DD-case>/{drafts/, store/}`):

1. **Content-addressed Store Packages:** Every `Package` has an immutable `Package Identity` (`pkg_id`) derived strictly via SHA-256 over RFC 8785 canonical JSON from its `schema`, `Package Role`, `Input Slot`s, pure `Recipe` (`spec.yaml` + `config/`), and resolved `Hosted Mode` or `Scripted Mode` implementation (`repo_id`, clean git commit, `uv.lock` digest, and `scripts/` tree digest), completely independent of host paths, timestamps, or unhashed prose (`README.md`).
2. **Single-shot `Draft` & honest `Verify`:** Authors iterate inside a temporary single-use `Draft` workspace (`drafts/<slug>-<draft6>/`) backed by CLI-witnessed `Run Witness` execution, optional unhashed `Self-Check` (`check.py`), per-package `Purity Assumption` (`pure` / `assumed-pure` / `impure`), and names-only `Required Environment Declaration` (`impl.env_required`). On completion, `Seal` commits atomically into `store/` and retires the `Draft`; `Verify` remains strictly terminal-leaf evidence without mutating upstream `Build` identities or fabricating readiness badges.
3. **File-granularity `Source Blob Cache`:** `Source` outputs deduplicate into a machine-local content-addressed pool (default `10 GB` LRU, read-only NTFS Hardlinks across Cases/Projects) backed by configured mirrors (`rustfs` mount and Volume-UUID removable HDDs). Cold `Source` blobs safely dehydrate (`Dehydrated Source`) only after mirror verification and hydrate transparently on demand.
4. **Delivery-first front door, `wpkg` CLI, & ephemeral `Viewer`:** A single **`wpkg`** CLI (`project`, `case`, `pkg`, `blob`) manages the entire lifecycle and strictly refuses frozen v1–v4 `workdir-dag.yaml` directories (`Permanent Freeze Invariant`). An on-demand, ephemeral, strictly read-only local HTTP `Viewer` (`wpkg project view`) renders the Project `Timeline`, Delivery-first `Star-Map`, interactive `dispatches[]` hover popovers, and 3-tier non-blocking artifact previews without any background daemon, SQLite store, or server-side disk mutations.

## User Stories

### Core Package Model & Identity

1. As an analyst, I want a single immutable `Package` primitive (`Source`, `Build`, `Verify`) inside `<case>/store/<slug>-<short8>/`, so that I no longer juggle steps, axes, revisions, intakes, and integrations.
2. As an auditor, I want `pkg_id` derived strictly from canonical JSON (RFC 8785 JCS) over `schema`, `role`, `inputs`, `spec` (`params` + `config/`), and resolved `impl`, so that identical computations yield the exact same `pkg_id` across Windows and Linux regardless of comments, key ordering, timestamps, or host paths.
3. As an engineer, I want three independent sub-hashes (`hashes.inputs`, `hashes.spec`, `hashes.impl`) stored in `manifest.json`, so that I can tell at a glance whether two packages differ in inputs, configuration, or implementation.
4. As an agent, I want `spec.yaml` strictly limited to pure compute-determining fields (`schema`, `role`, `inputs`, `params`, `impl`), so that display titles, timestamps, `revised_from` hints, and prose notes never churn `pkg_id`.
5. As a maintainer, I want `seal` to fail fast on any unrecognized stray file or directory at a package root outside the closed reserved set (`spec.yaml`, `manifest.json`, `config/`, `scripts/`, `out/`, `README.md`, `check.py`), so that unhashed configs or scripts can never silently escape tracking.
6. As an analyst, I want `Package Identity` to accept git-style unique short hex prefixes (`short8`, auto-extending to `12`/`16` on local `short8` collision with a different full `pkg_id`), so that directories stay short within Windows `MAX_PATH` and Excel path limits while remaining unambiguous.
7. As an agent, I want sealing a `pure` or `assumed-pure` `Draft` whose computed `pkg_id` already exists intact in `<case>/store/` to act as an idempotent cache hit, so that identical inputs, parameters, and implementations never duplicate work.
8. As an analyst, I want Nix-style `Input Slot` bindings (`inputs.<slot>: { pkg, path? }`) referencing upstream packages by `pkg_id` instead of per-file SHA-256 lists, so that downstream recipes stay concise and eliminate `imported_from` YAML boilerplate.
9. As an engineer, I want three explicit runtime kinds (`uv`, `repo`, `system`) resolved via logical `repo_id` rather than local filesystem paths, so that cross-machine team workflows share identical package identities while binding exact git commits and `uv.lock` digests.
10. As an agent, I want `Hosted Mode` recipes to execute an ordered list of explicit `argv` arrays using declarative placeholders (`{inputs.<slot>}`, `{config}`, `{out}`, `{params.<key>}`) with zero inline glue code, so that deterministic CLI pipelines remain declarative.
11. As an engineer, I want `Scripted Mode` as an equal first-class mode that injects resolved paths and parameters via `V5_CONTEXT` (`work/.v5-context.json`) and sweeps the entire `scripts/` tree (ignoring `__pycache__/`, `*.pyc`, `.venv/`) into `hashes.impl`, so that dynamic config rendering (such as per-turbine `ppu-pipeline` TOMLs) and custom hourly analyses cannot drift silently from `manifest.json`.
12. As an auditor, I want `seal` to hard-refuse dirty external `uv`/`repo` tool checkouts with no `--allow-dirty` bypass, so that every sealed `Package` traces cleanly to committed external tool code.
13. As a multi-machine user (Windows + Linux via Syncthing), I want `manifest.json` non-hashed `meta` to record `created_host`, `origin_workdirs_root`, `origin_case`, and `ingested_from` while omitting local tool checkout paths, so that remote agents map synced paths deterministically without breaking `pkg_id` parity.

### Single-Shot Draft, Purity, Self-Check & Atomic Seal

14. As an agent, I want concurrent-safe Draft directories named `drafts/<slug>-<draft6>/` with `.draft.json`, so that parallel Drafts for the same logical `slug` inside one Case never collide or drift when `spec.yaml` is edited.
15. As an agent, I want `draft new` / `run` / `seal` / `discard` to accept a bare `<slug>` when unambiguous and require `<slug>-<draft6>` only when multiple active Drafts share a `<slug>`, so that single-Draft ergonomics stay effortless.
16. As an analyst, I want mid-way requirement clarifications before `Seal` to edit the active `Draft` in place while throwing exploratory scratch files into an unhashed `work/` subdirectory, so that trial scratch does not create fake history or leak into `store/`.
17. As an engineer, I want CLI-witnessed `draft run` to wipe `out/`, execute the Recipe cleanly, and write `.run-witness.json`, so that `seal` can skip redundant re-execution of 20-minute runs when nothing changed (`clean-witness fast-seal`) while still invalidating the witness after manual ad-hoc edits or dirty-repo runs.
18. As an analyst, I want per-package `Purity Assumption` declarations (`impl.externals` with `assumed: pure | impure`), so that `uv`/`repo` tools default to `pure`, `system` tools default to `impure`, and non-deterministic/online tools fold `out/` hashes into `pkg_id` and disable input-only cache short-circuits while still honoring a valid same-Draft `Run Witness`.
19. As an analyst, I want `impl.env_required` to declare only secret/API-key variable names checked non-empty before `draft run` and `seal`, so that online tools (such as Tianditu tile fetching) run fail-fast without ever writing secret values or secret hashes into `spec.yaml` or `manifest.json`.
20. As an agent, I want optional unhashed `check.py` (`Self-Check` / `doCheck`) executed automatically at `seal` (and optionally via `draft run --check`) with its receipt recorded in `manifest.json` `self_check`, so that fixing an assertion typo after a long compute run never invalidates `Run Witness` or changes `pkg_id`.
21. As an engineer, I want `Build` and `Verify` packages to share the identical `Draft → draft run → check.py → seal` lifecycle and enforce a non-empty `out/` invariant, so that every sealed package leaves concrete artifacts on disk.
22. As a developer, I want `seal` to omit OS-level NTFS ACL locks (`icacls`) while committing atomically via staging assembly (`.staging-<slug>-<pid>/`) → atomic rename → Draft deletion, so that Store directories copy cleanly across OSes while interrupted seals never leave half-written Store packages.
23. As an analyst, I want `draft new --from <pkg_ref>` to seed `spec.yaml`, `config/`, `scripts/`, and `check.py` (excluding `README.md`) and pull missing cross-Case upstream closures automatically, so that post-seal retries start immediately without carrying stale prose.
24. As an analyst, I want `--from` to record non-data `meta.revised_from` by default for iterative retries and omit it via `--detach` when reusing a Recipe as an independent template, so that orthogonal scenarios are never folded into an unrelated `+N` trial cluster.

### File-Granularity `Source Blob Cache` & Mirrors

25. As an analyst, I want `wpkg pkg ingest <slug> --from <path>` to copy external raw inputs non-destructively (never moving or deleting original files in `Downloads/` or WeChat folders), so that source data stays safe while the Case becomes self-contained.
26. As an analyst, I want raw inputs deduplicated at file granularity into `<workdirs-root>/.wpkg-blobs/sha256/<aa>/<bb>/<hash>` (read-only `+R` / `0444`) and materialized into `<case>/store/<source>/out/` via NTFS Hardlinks, so that repeated ingests or cross-Case copies never multiply SSD disk usage and all Python/GIS/Excel/`7z` tools read them like normal files.
27. As an operator, I want `ingest` to immediately copy missing blobs to online configured mirrors (`rustfs` mount verified via `.keep` sentinel, and optional removable HDDs matched strictly by Volume UUID + `.wpkg-mirror.json`) while skipping identical existing hashes, so that raw data is backed up automatically without duplicating mirror transfers.
28. As an analyst working offline, I want `ingest` to succeed locally when `rustfs` and removable drives are disconnected, and later push any un-mirrored blobs with `wpkg blob push` without mutating `manifest.json`, so that field or travel work is never blocked by network storage.
29. As an analyst with limited local SSD space, I want `wpkg blob prune` (default `10 GB` LRU budget) to reclaim cold `Source` blobs and unlink their `out/` Hardlinks (`Dehydrated Source`) while keeping `manifest.json`, `spec.yaml`, and `README.md` intact, so that local disk never fills up.
30. As an auditor, I want `wpkg blob prune` to hard-refuse evicting any blob not verified present on at least one configured mirror, so that dehydration can never cause data loss.
31. As an engineer, I want `draft run`, `seal`, `case copy`, and `Viewer` to transparently auto-pull `Dehydrated Source` blobs from an online mirror (and fail cleanly with Exit 3 when all mirrors are offline), and `wpkg blob pull` to rehydrate packages explicitly, so that historical Cases remain byte-exact replayable.
32. As an operator, I want `wpkg blob status` to report local cache usage against budget, online mirrors, un-synced blob count, and dehydrated `Source` count, so that storage health is observable at a glance.

### `Build` vs. `Verify`, `Closure Copy`, & Shallow Lineage

33. As an analyst, I want computational `Build` packages to emit expanded individual files only in `out/` (never redundant `.zip` copies) and recipient-tailored packaging to sit as a clean 1-hop `Build` (`Build_core → Build_pack`), so that recipient spreadsheets/notes never perturb core computation identity.
34. As an engineer, I want `Verify` packages enforced at `seal` as strict terminal leaves (a `Build` or `Verify` may never consume a `Verify` in `inputs`), so that QA plots, basemap checks, and multi-scheme comparisons stay cleanly decoupled from compute depth.
35. As an analyst, I want `Verify` `out/` to stay completely free-form with zero required verdict schema or synthetic "Verified ✅" badges, so that human reviewers judge real evidence rather than security theater.
36. As an analyst, I want cross-Case reuse (`wpkg case copy <pkg_ref>`) to copy the target `Package` and its entire transitive `inputs` closure verbatim (preserving `pkg_id`, excluding `revised_from` trial siblings, re-hardlinking `Source` files via `.wpkg-blobs/`), never flattening upstream packages into fake `Source` packages, so that cross-Case lineage merges cleanly in the `Viewer`.
37. As an engineer, I want compute depth computed deterministically (`Source = 0`, `Build = 1 + max(input depths)`, `Verify` adds `0` hops) and surfaced as a non-blocking advisory whenever `depth > 4`, so that workflows naturally favor shallow parallel composition over 9-layer chains.

### Project Delivery Zone & Project Registry

38. As a human stakeholder, I want a clean project front door `<project>/deliveries/YYYY-MM-DD-<slug>/` (`<= 40` chars) holding `delivery.yaml`, a `deliverable/` Link directly to the `Build`'s `out/`, zero or more appendable `verification/<name>/` Links, and an optional prunable `outbound/` folder, so that I never browse `<case>/store/` or `drafts/`.
39. As an analyst, I want one `Delivery` folder bound permanently to one immutable `Build` `pkg_id` with an append-only `dispatches[]` ledger inside `delivery.yaml`, so that sending the same `Build` to WeChat and email appends send facts without duplicating delivery folders.
40. As an engineer on Windows, I want Links materialized as Relative Directory Symlinks by default (surviving `<project>/` moves and renames) with automatic fallback to absolute-target Directory Junctions when symlink privilege is unavailable, so that Explorer, WeChat, Excel, Python, and `7z` all traverse deliveries seamlessly.
41. As an analyst, I want `wpkg project deliver pack` to export dereferenced real-byte archives (`outbound/<delivery>-<pkg8>[+verify].{zip|7z}`, excluding `verification/` unless `--include-verify` is explicit) and record `bundle_sha256` on the `Dispatch Record`, so that external transfers never leak broken link stubs while `outbound/` remains safely prunable.
42. As an operator, I want `wpkg project repair-links` to reconstruct broken or stale Links from `delivery.yaml` and `slot.yaml` after verifying target `pkg_id` parity, while hard-refusing to overwrite any real non-link directory or file, so that moved projects recover safely without data loss.
43. As an analyst, I want `<project>/registry/` to retire free-form `registry/assets/` and hold strictly user-dictated `timeline.md` (`## YYYY-MM-DD — <title>` / `## YYYY-MM — <title>` headings, optional `../deliveries/<folder>` links) plus `current/<slot>/` single-pointer `Current Slot`s (`slot.yaml` + `out/` Link to one authoritative `Build` or official `Source` `Package`), so that official project inputs and baselines participate in `Package` lineage rather than becoming unhashed islands.
44. As an analyst, I want updating a `Current Slot` to overwrite `slot.yaml` (recording single-hop `previous_pkg_id`) and repoint `out/` atomically, with multi-discipline baselines composed first as a normal multi-input `Build`, so that current baseline pointers stay crisp without turning into history arrays.

### Unified `wpkg` CLI, Health, & Coexistence with Frozen v1–v4

45. As an agent or analyst, I want a single `wpkg` CLI partitioned cleanly by blast radius into `wpkg project`, `wpkg case`, `wpkg pkg`, and `wpkg blob`, so that every command's scope is unmistakable from its second token.
46. As an agent, I want every command taking `<pkg_ref>` to resolve full or unique-prefix `pkg_id`, `delivery:<folder>`, and `current:<slot>`, so that orthogonal follow-ups can branch straight off a delivered or current package.
47. As an analyst, I want `wpkg project retitle <pkg_ref | delivery:<folder>> "<title>"` to update unhashed `README.md` H1 across all Case copies of that `pkg_id` in the Project (or `delivery.yaml` `title:` for a Delivery), so that human-readable titles stay aligned across cross-Case copies without touching `pkg_id` or links.
48. As an engineer, I want `wpkg pkg diff` to perform a fast close-relative 3-way comparison over `manifest.json` (`hashes.{inputs, spec, impl}` expanding only changed `identity.*` sub-trees) and `wpkg pkg trace` to walk reverse lineage upstream, while deep engineering comparisons run as multi-input `Verify` packages.
49. As an auditor, I want `wpkg project doctor` and `wpkg case doctor` to remain strictly read-only across all checks (Store internal hash + on-disk parity including `check.py`, `deliveries/` & `registry/current/` link parity, `outbound/` `pruned` status, `dehydrated (pullable)` `Source` status, leftover `store/.staging-*`, `> 4` depth advisories, and orphaned `drafts/`), never mutating disk.
50. As automation, I want every `wpkg` command to emit human-readable output by default and a single structured `--json` document with deterministic exit codes (`0` ok, `1` doctor/self-check failure, `2` usage/validation/freeze refusal, `3` dirty-repo/precondition/mirror-offline, `4` IO/corrupt-state).
51. As a maintainer, I want `Case` standardized across domain language, CLI, schemas, and UI while retaining `workdir` strictly as the root folder name (`workdirs/`) and skill trigger keyword, so that prompts still trigger `workdir-workflow` without mixing v4 and v5 mental models.
52. As a maintainer, I want all v4 write commands (`axis`, `step`, `result`, `intake`, `review`, `integrate`, `convert`, old-writer island) removed after tagging `v4-frozen`, and every `wpkg` command encountering a `workdir-dag.yaml` directory to exit `2` with zero writes and clear re-ingest guidance (`Permanent Freeze Invariant`), so that dual-format writes or accidental mutations of legacy workdirs are impossible.

### Ephemeral Read-Only Local HTTP `Viewer`

53. As an analyst, I want `wpkg project view [project]` to launch an ephemeral, strictly read-only local HTTP server on `127.0.0.1` that exits cleanly on Ctrl+C with zero background daemon, zero SQLite, and zero disk writes, while completely ignoring frozen v1–v4 directories inside mixed projects.
54. As an analyst, I want Layout A (collapsible left Project `Timeline` rail + live `Star-Map` + slide-over read-only Inspector Drawer) in a high-contrast daylight theme (`>= 12px` labels), defaulting on launch to one focused `Delivery` with compact 2-line rows and muted `registry/timeline.md` chapter dividers, so that the entry screen stays calm and legible.
55. As an analyst, I want multi-selecting deliveries in the `Timeline` to overlay their upstream graphs using one functional accent color (`#2563eb`), role shapes (`□ Source`, `○ Build`, `◇ Verify`), and dashed convergence rings around shared `pkg_id` ancestors, with horizontal port-routed Bezier edges and stroke-halos on labels, so that forks and shared baselines stand out immediately without rainbow clutter.
56. As an analyst, I want compact 2-line `Timeline` rows to expand an interactive clickable `dispatches[]` hover popover (`pointer-events: auto`, ~220 ms close grace, click-to-pin, direct `explorer /select` on outbound `.zip` with graceful `pruned` fallback to `deliverable/`), so that send history is one hover away without bloating the rail.
57. As an analyst, I want unreferenced `revised_from` trial iterations hidden by default behind `+N` pills (+ global toggle), `depth > 4` nodes flagged softly, and clicking a `Build` node to present attached `Verify` previews zero-copy alongside `spec.yaml`, inputs/outputs, `meta.hermeticity`, and `dehydrated` badges.
58. As an analyst, I want Tier 1 previews (`HTML <= 15 MB` in `<iframe sandbox="allow-scripts">`, `PDF <= 30 MB` read-only inline, images, UTF-8-SIG BOM-stripped text/configs `<= 512 KB`), Tier 2 non-blocking slices (`CSV/TSV <= 200` rows in Worker; `Parquet` via `Range` + `hyparquet` showing schema + both `ARROW:schema` and Thrift `FileMetaData.key_value_metadata` + `<= 100` rows; `KML`/`.gpkg` via Leaflet + read-only `mode=ro&immutable=1` SQLite endpoint reprojecting CGCS2000→WGS84 up to `5,000` features with optional `TIANDITU_API_KEY` graceful fallback), and Tier 3 OS handoffs (`.xlsx`, `.docx`, archives, `.rsf`/`.wtg`/`.shp`), so that 97 MB HTML dumps or multi-MB CSV/GPKG files never freeze navigation.
59. As an analyst, I want node/file switching to immediately abort in-flight HTTP fetches and terminate stale Workers (`AbortController` + generation token + 5 s timeout), and OS handoff endpoints (`Open in Explorer`, `Open Default App`, `Open README.md`) to enforce strict project-root path confinement, so that the `Viewer` stays fast, safe, and read-only.

## Implementation Decisions

### 1. Core Package Model, Layout & Canonical Identity

- **Case-scoped Store layout:** Each `Case` lives at `<workdirs-root>/<project>/<YYYY-MM-DD-case>/{drafts/, store/}`. Each immutable `Package` directory is `<case>/store/<slug>-<short8>/`, where `slug` is ASCII `<= 24` chars and `short8` is the first 8 lowercase hex digits of `pkg_id` (auto-extending to `12` or `16` on local `short8` collision with a different full `pkg_id`).
- **Closed package-root entry set:** Allowed entries are strictly `spec.yaml` (pure compute recipe: `schema`, `role`, `inputs`, `params`, `impl`), `manifest.json`, optional `config/`, `scripts/` (`Scripted Mode` only), `out/` (expanded individual files only for `Build`/`Verify`; hardlinked CAS blobs or dehydrated placeholders for `Source`), optional unhashed `README.md`, and optional unhashed `check.py`. Any unrecognized stray file or directory at root fails `seal` immediately.
- **Canonical RFC 8785 (JCS) identity & 3-way sub-hashes:** `spec.yaml` restricts values to JSON-compatible YAML types so comments, whitespace, and key ordering never affect `pkg_id`. Sub-digests derive solely from `manifest.json` `identity`:
  - `hashes.inputs = sha256(jcs(identity.inputs))`
  - `hashes.spec = sha256(jcs({ params: identity.params, config_tree: identity.config_tree }))`
  - `hashes.impl = sha256(jcs(identity.impl))`
  - `pkg_id = "sha256:" + sha256(jcs({ schema: identity.schema, role: identity.role, inputs: hashes.inputs, spec: hashes.spec, impl: hashes.impl }))`
- **Cross-OS deterministic tree hashing:** Directory trees (`Source` `out/`, `config/`, `scripts/`) sort by POSIX `/` relative paths and hash raw file bytes, ignoring `mtime`, permissions, and host paths (`scripts/` ignores `__pycache__/`, `*.pyc`, `.venv/`).
- **Manifest schema shape** *(distilled from prototype & decision records)*:

```json
{
  "schema": "workdir-pkg-manifest/v5",
  "pkg_id": "sha256:<64-hex>",
  "identity": {
    "schema": "workdir-pkg-spec/v5",
    "role": "source | build | verify",
    "inputs": {},
    "params": {},
    "config_tree": [],
    "impl": { "mode": "hosted | scripted", "runtime": {}, "env_required": [], "externals": [] }
  },
  "hashes": { "inputs": "sha256:...", "spec": "sha256:...", "impl": "sha256:..." },
  "meta": {
    "slug": "...",
    "created_at": "...",
    "created_host": "...",
    "origin_workdirs_root": "...",
    "origin_case": "...",
    "revised_from": "sha256:...",
    "git_branch": "...",
    "ingested_from": "...",
    "hermeticity": "pure | assumed-pure | impure"
  },
  "outputs": [{ "path": "...", "size": 0, "sha256": "..." }],
  "self_check": { "script_sha256": "...", "exit_code": 0, "duration_ms": 0, "stdout_tail": "...", "stderr_tail": "...", "checked_at": "..." },
  "extensions": {}
}
```

- **Runtimes & `Hosted` vs. `Scripted`:** `runtime.kind` is `uv` (`repo_id` + `git_commit` + `uv.lock` SHA-256), `repo` (`repo_id` + `git_commit` + optional `binary_sha256`), or `system` (`name` + `version`, defaulting to `impure`). Local checkout paths resolve via per-machine `repo_id` configuration aligned with `~/agent-route-home` and are never hashed. `Hosted Mode` runs ordered explicit `argv` commands sequentially fail-fast; `Scripted Mode` runs `entrypoint` with `V5_CONTEXT=work/.v5-context.json` injecting resolved inputs, params, config, `out`, and `work` paths. External `uv`/`repo` checkouts must be git-clean at `seal`.

### 2. Draft Lifecycle, Purity Assumptions, `Self-Check`, & Atomic `Seal`

- **Concurrent-safe `Draft` layout:** `<case>/drafts/<slug>-<draft6>/` holding `.draft.json` (`slug`, `draft_id`, `revised_from`, `created_at`), `.run-witness.json`, optional scratch `work/` (unhashed, deleted on retirement), and the authored package files.
- **3-tier `Seal` execution policy:**
  1. `pure` / `assumed-pure` Store cache-hit: if `pkg_id` already exists intact in `<case>/store/`, skip execution, reuse existing package, and retire Draft.
  2. Clean-witness fast-seal (all hermeticity levels): if `.run-witness.json` came from clean external repos and current resolved `identity` + `out/` byte hashes match the witness bit-for-bit, skip re-execution.
  3. Clean re-execution fallback: wipe `out/` and run Recipe cleanly via the thin CLI runner (`--trust-out` does not exist).
- **`Purity Assumption` (`impl.externals`) & `impl.env_required`:** `uv`/`repo` default to `pure`; `system` defaults to `impure` unless overridden with `assumed: pure`. `impure` packages disable input-only cache short-circuits and fold the `out/` content-tree hash into `pkg_id`. `impl.env_required` lists secret env var names verified non-empty before `draft run`/`seal` while keeping values and value hashes out of Store files.
- **Unhashed `check.py` & 4-step atomic commit:** `seal` verifies non-empty `out/` (for `Build`/`Verify`), executes optional `check.py` (aborting with Draft intact on non-zero exit), writes `manifest.json` inside `<case>/store/.staging-<slug>-<pid>/`, atomically renames to `<case>/store/<slug>-<short8>/`, and deletes the `Draft` strictly after rename succeeds. No OS NTFS ACL locks (`icacls`) are applied at `seal`.
- **Seeding (`--from` / `--detach`):** Copies `spec.yaml`, `config/`, `scripts/`, and `check.py` (excluding `README.md`), pulling missing cross-Case upstream closures automatically; writes `revised_from` unless `--detach` is passed.

### 3. File-Granularity `Source Blob Cache` & Mirrors

- **Machine-local cache pool:** `<workdirs-root>/.wpkg-blobs/sha256/<aa>/<bb>/<full-64-hex>`, defaulting to a `10 GB` LRU soft budget, with every cached blob marked read-only (`+R` / `0444`).
- **Store materialization:** `Source` `out/` files materialize via **NTFS Hardlinks** into `.wpkg-blobs/` (falling back to file symlinks/copies only across distinct volumes). `Build` and `Verify` packages continue storing regular files in `out/`.
- **Mirrors (per-machine config, priority order):**
  1. `rustfs` mount (`~/rustfs-mounted/wpkg-blobs/sha256/<aa>/<bb>/<hash>`, gated by `.keep` sentinel check);
  2. Optional removable HDD mirror detected dynamically by OS Volume UUID + root `.wpkg-mirror.json` (`mirror_uuid`), never hardcoded drive letters.
- **Ingest, push, pull, & safe LRU prune:**
  - `wpkg pkg ingest` copies non-destructively (no `--move`), writes deduplicated blobs to `.wpkg-blobs/` (`0444`), immediately pushes missing blobs to online mirrors (idempotent skip on matching `sha256` + size, zero mutation of `manifest.json`), and hardlinks into `out/`. Offline `ingest` succeeds locally and catches up via `wpkg blob push`.
  - `wpkg blob prune` LRU-evicts oldest `Source` blobs over budget and unlinks their `out/` hardlinks (`Dehydrated Source`, preserving `manifest.json`/`spec.yaml`/`README.md`), enforcing the **hard safety invariant: never evict any blob unless its `sha256` + size is verified present on at least one mirror**.
  - `draft run`, `seal`, `case copy`, and `Viewer` transparently auto-pull dehydrated `Source` blobs when a mirror is online (exiting `3` if all mirrors are offline); `wpkg blob pull` explicitly rehydrates targets. `doctor` classifies dehydrated `Source` files as valid `dehydrated (pullable)` rather than corruption. Syncthing `.stignore` excludes `*/drafts/`, `*/store/.staging-*`, and `/.wpkg-blobs/`.

### 4. `Build` vs. `Verify`, `Closure Copy`, & Shallow Lineage

- **1-hop packaging & strict terminal `Verify`:** Recipient-tailored bundles are 1-hop `Build` packages with expanded individual files only. `role: verify` is enforced at `seal` as a strict terminal leaf (`Build`/`Verify` cannot consume `Verify`), writing free-form `out/` with deterministic Viewer preview order (`out/index.html` → first `*.html` → `*.png`/`*.svg` → `out/report.md` → `README.md`).
- **Strict verbatim `Closure Copy`:** `wpkg case copy <pkg_ref>` copies the target `Package` and its transitive `inputs` closure byte-for-byte with identical `pkg_id`s (excluding `revised_from` trial siblings; pulling attached `Verify` only when explicitly targeting that `Verify`; re-hardlinking `Source` files via `.wpkg-blobs/` with auto-pull when online). Re-ingesting/flattening Store packages as fake `Source` packages is forbidden.
- **Depth formula:** `depth(Source) = 0`; `depth(Build) = 1 + max(depth(input))`; `Verify` adds `0` compute hops. `depth(Build) > 4` emits a non-blocking advisory at `seal`, in `doctor`, and on Star-Map nodes.

### 5. Project `Delivery Zone` & `Project Registry`

- **Delivery folder & schema:** `<project>/deliveries/YYYY-MM-DD-<slug>/` (`<= 40` chars total folder name) containing `delivery.yaml`, immutable `deliverable/` Link to `<build>/out/`, `0..N` appendable `verification/<name>/` Links, and optional prunable `outbound/`. `delivery.yaml` schema shape *(distilled from decision records)*:

```yaml
schema: "workdir-delivery/v5"
title: "..."                        # optional mutable human title; fallback to folder slug
created_at: "2026-11-24T10:30:00+08:00"
build:
  pkg_id: "sha256:..."
  relpath: "../../2026-11-24-case/store/<slug>-<short8>/out"
verifications:
  - name: "verify-..."
    pkg_id: "sha256:..."
    relpath: "../../2026-11-24-case/store/<slug>-<short8>/out"
    attached_at: "2026-11-24T11:00:00+08:00"
dispatches:
  - id: "d01"
    sent_at: "2026-11-24T14:20:00+08:00"
    channel: "wechat"
    recipient: "..."
    operator: "..."
    note: "..."
    bundle_file: "outbound/<delivery-name>-<pkg8>.zip"
    bundle_sha256: "sha256:..."
    included_verify: false
```

- **Windows Links & safe `Repair Links`:** Directory Links use **Relative Directory Symlinks** first (`fs.symlinkSync(relpath, linkPath, 'dir')`) with automatic fallback to absolute-target Directory Junctions on `EPERM` (Developer Mode OFF). `wpkg project repair-links` verifies target `manifest.json` `pkg_id` parity, regenerates missing/stale Links, and **hard-refuses** to overwrite any real non-link directory or file.
- **Dereferenced `Outbound Bundle`:** `wpkg project deliver pack` materializes real bytes into `outbound/<delivery-name>-<pkg8>[+verify].{zip|7z}` (defaulting to `deliverable/` only unless `--include-verify` is passed) and records `bundle_sha256` on the `Dispatch Record`; `doctor` reports deleted `outbound/` files cleanly as `pruned`.
- **Retired `registry/assets/` & `Project Registry`:** Free-form `<project>/registry/assets/` is eliminated. `<project>/registry/` holds strictly `timeline.md` (`## YYYY-MM-DD — <title>` / `## YYYY-MM — <title>` headings with optional `../deliveries/<folder>` cross-links, user-dictated only) and `current/<slot>/{slot.yaml, out -> Link}`, where each `Current Slot` points atomically to one authoritative `Build` or official `Source` `Package` (recording single-hop `previous_pkg_id`).

### 6. Unified `wpkg` CLI & Frozen v1–v4 Coexistence

- **Single strictly typed binary & 4 command groups:** `wpkg` (`project`, `case`, `pkg`, `blob`) implemented with **`@stricli/core` + `zod`** (declarative `buildRouteMap` with statically inferred flags/positionals and Zod-backed flag parsers, zero `any`), supporting `--json` and exit codes `0` (ok), `1` (doctor/self-check blocker), `2` (usage/validation/v1–v4 freeze refusal), `3` (dirty-repo/precondition/mirror-offline), `4` (IO/corrupt-state).
- **End-to-end strict TypeScript & Zod boundary validation:** Compiler flags enforce `strict: true`, `noUncheckedIndexedAccess: true`, and `exactOptionalPropertyTypes: true` (banning `any` and unsafe `as` casts in production code). Every persisted input/config file (`spec.yaml`, `manifest.json`, `.draft.json`, `.run-witness.json`, `V5_CONTEXT`, `delivery.yaml`, `slot.yaml`, `wpkg.config.json`, `.wpkg-mirror.json`) and every `--json` CLI envelope or HTTP Viewer JSON payload is validated by `zod` `.strict()` schemas, sharing inferred TypeScript types end-to-end.
- **Commands by group:**
  - `wpkg project`: `deliver`, `deliver attach-verify`, `deliver pack`, `dispatch`, `slot set|list`, `retitle` (project-wide `README.md` H1 sync across all copies of `pkg_id`, or `delivery.yaml` `title:`), `repair-links`, `doctor`, `view`.
  - `wpkg case`: `new`, `copy` (`Closure Copy`), `doctor`.
  - `wpkg pkg`: `ingest`, `draft new|run|list|discard`, `seal`, `diff` (close-relative 3-way `manifest.json` diff), `trace`.
  - `wpkg blob`: `push`, `pull`, `prune`, `status`.
- **`<pkg_ref>` resolution:** Every command accepting `<pkg_ref>` accepts full or unique-prefix `pkg_id`, `delivery:<folder>`, and `current:<slot>`.
- **Frozen v1–v4 hard refusal:** Detecting `workdir-dag.yaml` at cwd/target forces Exit `2` with zero writes, zero legacy parsing, and re-ingest guidance. Retired v4 commands (`axis`, `step`, `result`, `intake`, `review`, `integrate`, `convert`, old-writer island) are removed after tagging `v4-frozen`.

### 7. Ephemeral Read-Only Local HTTP `Viewer`

- **Runtime & UI stack (100% offline, zero CDN):** Foreground `Bun.serve()` HTTP server (`wpkg project view [project]`) on `127.0.0.1` serving static assets bundled natively via `Bun.build()` (zero Vite/Webpack, zero external CDN), derived Project Timeline + Star-Map JSON (ignoring v1–v4 directories), HTTP `206` `Range` file streams, read-only `.gpkg` GeoJSON slice endpoints, and project-confined OS handoff endpoints (`POST /api/open-explorer`, `POST /api/open-file`). Frontend uses **Preact + strict TypeScript (`.tsx`) + native CSS variables + hand-crafted typed SVG Star-Map**, sharing Zod schemas and inferred types directly with the server and using Preact Error Boundaries for per-preview fault isolation. Tier 2 preview dependencies (`hyparquet` + `hyparquet-compressors`, `PapaParse`, `Leaflet`, `@tmcw/togeojson`) bundle locally; server-side `.gpkg` slicing uses built-in `bun:sqlite` (`mode=ro&immutable=1`) + `proj4` (CGCS2000 → WGS84). Zero daemon, zero SQLite event store, zero disk writes.
- **Layout A & cross-Case title resolution:** Collapsible left Timeline rail + Star-Map + Inspector Drawer, high-contrast daylight theme, 1-delivery default, 2-line cards + interactive clickable `dispatches[]` hover popover, muted `timeline.md` dividers, single `#2563eb` accent + role shapes + convergence rings, horizontal port-routed edges with stroke halos, `+N` folding, `D5+` depth indicator, and deterministic cross-Case `README.md` H1 fallback (`origin_case` → focused Delivery's Case → latest `mtime` → `slug`).
- **3-tier non-blocking preview & cancellation:**
  - **Tier 1:** `HTML` (`<iframe sandbox="allow-scripts">`, `<= 15 MB`), `PDF` (native read-only inline, `<= 30 MB`), images, text/configs (BOM stripped, `Range <= 512 KB`).
  - **Tier 2:** `CSV/TSV` (`Range` + Worker `<= 200` rows); `Parquet` (`Range` footer + `hyparquet` Worker showing schema + both `ARROW:schema` and Thrift `FileMetaData.key_value_metadata` + `<= 100` rows); `KML`/`.gpkg` (Leaflet + SQLite `mode=ro&immutable=1` CGCS2000→WGS84 endpoint, `<= 5,000` features, optional `TIANDITU_API_KEY` with blank/graticule fallback).
  - **Tier 3:** `.xlsx`, `.docx`, archives, `.rsf`/`.wtg`/`.shp`, oversized binaries → digest + OS handoff.
  - Every node/file selection increments a generation token, aborts prior `fetch` calls via `AbortController`, terminates stale Workers, enforces a 5 s timeout, and isolates failures per preview panel.

### 8. Governance Codification & Single-Run Cutover Sequence

- **Two ADRs (`docs/adr/`):**
  - `ADR-0009`: **Permanent Freeze Invariant** (supersedes `ADR-0008`), prohibiting `migrate`, `convert`, and backward-compatible writes forever.
  - `ADR-0010`: **v5 Immutable Store, Source Blob CAS, & Ephemeral Read-Only Viewer** (evolves `ADR-0005`), codifying single-writer CLI + zero-daemon/zero-write HTTP Viewer + CAS dehydration.
- **Single-run implementation ticket order (clean-slate first, code & test middle, full docs cutover last):**
  1. **Opening governance & clean-slate ticket:** Tag `v4-frozen`, land `ADR-0009` + `ADR-0010` + `workdir-workflow/AGENTS.md` freeze rule, remove retired v4 source code and v4 tests immediately for fast strict-TS v5 TDD, and scaffold the `@stricli/core` + `zod` `wpkg` CLI (`case new` + frozen v1–v4 Exit-2 refusal).
  2. **Core & Viewer implementation tickets:** Build `wpkg` (`project`/`case`/`pkg`/`blob`), thin CLI Runner, `Source Blob Cache`, `doctor`/`repair-links`, HTTP `Viewer`, and end-to-end PPU smoke + Windows conformance suites with brand-new v5 tests.
  3. **Closing docs cutover ticket:** Execute atomic full v5 rewrites of `workdirs/AGENTS.md` (clearing stale `12721` URL), `workdir-workflow/SKILL.md` (retaining `workdir` as skill trigger keyword + lightweight self-review output guidance), `commands/`, and `CONTEXT.md` (merging Effort Glossary and moving v4 terms to `references/v4-frozen-glossary.md`).

## Testing Decisions

Tests must assert **external behavior and persisted filesystem invariants only** (never internal module wiring, mock call counts, or private helper shapes), following the existing repo CLI, smoke, and primitive-conformance prior art. **No implementation task or test ever modifies `workdirs/kangping/` or any real project directory under `workdirs/`** (all tests run against isolated temporary roots plus the opt-in scratch prefix under `~/rustfs-mounted/experiments/`). Use three high-level behavioral seams:

1. **Primary Seam — `wpkg` CLI over isolated temporary roots:**
   - Invoke the compiled/Bun `wpkg` CLI as a subprocess with `--json` against temporary `<workdirs-root>` trees, temporary local git checkouts (clean vs. dirty), simulated `rustfs` mount dirs (toggling `.keep`), simulated Volume-UUID removable HDD dirs (`.wpkg-mirror.json`), and frozen v1–v4 `workdir-dag.yaml` fixtures.
   - Verify exit codes (`0`–`4`), single-document JSON outputs, RFC 8785 cross-OS `pkg_id` determinism, `Draft` isolation & `Run Witness` invalidation/fast-seal, `impl.externals` purity vs. `impure` `out/` folding, `impl.env_required` fail-fast without secret persistence, unhashed `check.py` gating, 4-step atomic staging commit, `Closure Copy` preservation & depth accounting, `Delivery` relative Symlink / Junction fallback + `repair-links` real-directory refusal, dereferenced `outbound/*.zip` SHA-256 parity, `Source` Hardlink `+R` deduplication, `blob push/pull/prune` (including the hard never-evict-unsynced safety guard and transparent auto-pull), strictly read-only `doctor` (including `dehydrated (pullable)` and `pruned` states), and universal Exit-2 refusal on frozen v1–v4 trees.
2. **Secondary Seam — Ephemeral HTTP `Viewer` server (`127.0.0.1:0`):**
   - Start the read-only Viewer server against realistic multi-Case Project fixtures (including mixed v1–v4 siblings) and issue HTTP requests directly.
   - Verify a before/after filesystem hash snapshot proving **zero disk writes** across the entire Project; assert v1–v4 exclusion, cross-Case `pkg_id` merging, `README.md` H1 title precedence, `timeline.md` parsing & cross-links, `206` `Range` responses, UTF-8-SIG BOM stripping, `15 MB` HTML and `30 MB` PDF caps, Parquet metadata extraction from both `ARROW:schema` and Thrift `FileMetaData.key_value_metadata`, `.gpkg` `mode=ro&immutable=1` reads producing **zero `-wal`/`-shm` sidecars** + CGCS2000→WGS84 reprojection, graceful missing-`TIANDITU_API_KEY` fallback, and path-confined OS handoffs using a stub launcher.
   - Verify Viewer graph/layout state derivation (`Layout A`, `+N` folding, hover path highlighting, `dispatches[]` popover state) via lightweight pure-JS state tests without a heavy browser driver.
3. **Opt-In Live `rustfs` Mount Conformance Seam:**
   - When `~/rustfs-mounted/.keep` is detected at test runtime, run an isolated filesystem conformance suite under an ephemeral scratch prefix inside `~/rustfs-mounted/experiments/` (strictly separate from production `wpkg-blobs/`, unconditionally cleaned up on teardown) to verify real FUSE/mount writes, size+hash idempotent skipping, local `Source` dehydration, and byte-exact `wpkg blob pull` rehydration against the live mounted `rustfs` backend. Default offline test runs remain 100% hermetic without requiring `rustfs`.

## Out of Scope

- Automated `workdir migrate` / `workdir convert` tooling or backward-compatible writes to frozen v1–v4 `workdir-dag.yaml` roots.
- Parsing or rendering frozen v1–v4 workdirs in the v5 `Viewer` or `wpkg` CLI.
- Direct S3 SDK client (Phase-2; reuses identical `sha256/<aa>/<bb>/<hash>` CAS key layout and `manifest.json` `extensions`).
- Unreferenced `Build`/`Verify` Store garbage collection (Phase-2; if added later, governed by long retention thresholds such as `> 1–2` years).
- Static single-file `--export-html` `Viewer` snapshot export (Phase-2).
- Bidirectional incoming + outgoing `Timeline` view (Phase-2; enabled cleanly by official inputs already existing as `Source` Packages + Links).
- QGIS ↔ v5 `Case`/`Delivery` layer-tree integration (`workdir-map-to-qgis` adaptation — tracked as a separate follow-on Wayfinder effort).
- Heavy desktop file-explorer replacement GUI, background daemons, file watchers, telemetry, agent-written `registry/timeline.md` entries, or a `Schema` registry inside `workdir-workflow`.
- Implementation-ticket decomposition (follows approval of this specification).

## Further Notes

- **Authoritative decision record:** Synthesized from the completed 11-ticket `workdir-pkg-v5` Wayfinder map (`01`–`11`), empirical `workdirs/` + `jz-toolshed` + file-format audits, and interactive PPU + Kangping Viewer prototypes.
- **Cross-machine portability:** Aligns `manifest.json` `meta` (`created_host`, `origin_workdirs_root`, `origin_case`) and `repo_id` checkout resolution with `~/agent-route-home`, with Syncthing `.stignore` excluding `*/drafts/`, `*/store/.staging-*`, and `/.wpkg-blobs/`.
- **Coexistence of existing `kangping/`:** Because v5 ignores `workdir-dag.yaml` directories natively, new v5 Cases can live cleanly inside `kangping/` alongside frozen v4 directories without breaking existing QGIS `.qgz` or Obsidian path references; if archiving `kangping/` to `kangping-v4/` is later desired, verify active QGIS and Obsidian path links first.
