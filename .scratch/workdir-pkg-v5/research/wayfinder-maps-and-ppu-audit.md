# Research 02 — `rengwu/wayfinder-maps` Architecture & Real PPU Workdir / Contract Audit

Date: 2026-12-03
Status: factual evidence record (no design choices; informs tickets 07 and 08; consistent with [workflow-baseline.md](../workflow-baseline.md)).

---

## Part 1: `rengwu/wayfinder-maps` Architecture & UX Patterns

### 1.1 Inspection Method & Provenance

- Primary repository inspected directly via GitHub REST API (`gh api repos/rengwu/wayfinder-maps/git/trees/HEAD?recursive=1` and `gh api -H "Accept: application/vnd.github.raw" repos/rengwu/wayfinder-maps/contents/<path>`).
- Inspected tree SHA: `c252110ee01e36f4e17e4c9b0c6fc8cd1beb7aa0` at `https://github.com/rengwu/wayfinder-maps`.
- All core Go backend files (`internal/wayfinder/{load,parse,layout,lint}.go`, `cmd/wayfinder-maps/{main,project,server,app,assets}.go`), frontend files (`cmd/wayfinder-maps/web/{index.html,style.css}` and `web/js/*.js`), and documentation (`README.md`, `docs/starmap-design.md`, `skills/wayfinder-maps/TRACKER-MARKDOWN.md`) were read directly. No external guesses were required.

### 1.2 Declarative Local-File Parsing Without a Persistent Backend

`wayfinder-maps` treats the `.plan/<effort>/` filesystem directory as its sole database and re-reads disk on every CLI call or HTTP request (`cmd/wayfinder-maps/server.go:42,98-105`):

1. **Effort discovery (`cmd/wayfinder-maps/project.go:24-82`):**
   - `isEffort(dir)` checks whether `dir/map.md` exists (`project.go:24-27`).
   - `planDirOf(project)` resolves `<project>/.plan` if present, otherwise `<project>` itself (`project.go:31-39`).
   - `listMaps(project)` loads each subdirectory containing `map.md`, reporting `{slug, name, path, resolved, total, frontier}` (`project.go:13-20,44-82`).
   - The only persistent local state outside `.plan/` is a recent-projects MRU list (`<UserConfigDir>/wayfinder-maps/recents.json`, capped at 8 entries, normalized/deduped on read, `project.go:105-190`).
2. **Loading (`internal/wayfinder/load.go:11-42`):**
   - `Load(dir)` reads `map.md` and every `*.md` file directly under `tickets/` (ignoring subdirectories), parses each via `ParseTicket`, and sorts tickets ascending by numeric prefix `Num`.
3. **Fence-safe Markdown + YAML Frontmatter parsing (`internal/wayfinder/parse.go:150-427`):**
   - `splitScan(src)` builds a parallel line slice where all lines inside ```` ``` ```` or `~~~` fenced code blocks (and fence delimiters) are blanked out (`parse.go:183-201`). Structural scans (`## Answer`, `## Ruled out`, `# H1`, bullets, links) run against the blanked slice, while prose bodies are read from the raw slice (`parse.go:228-234`).
   - `parseFrontmatter(raw)` parses `---`-delimited key-value lines (`type`, `blocked_by`, `undermined_by`, `claimed_by`, `claimed_at`, `assets`, plus deprecated `status`) with bracketed comma-separated list parsing (`splitList`, `splitNums`, `parse.go:254-316`). Legacy pre-frontmatter `Type:` / `Status:` / `Blocked by:` headers are also parsed with a lint warning (`parse.go:329-340`; `lint.go:57-59`).
   - **Derived status (`parse.go:68-79`):** No stored `status:` field is authoritative. `Derive()` sets status in strict precedence:
     - `resolved`: `## Answer` heading exists with non-blank prose under it (`parse.go:70-71,349-351`).
     - `out_of_scope`: `## Ruled out` heading exists with non-blank prose under it (`parse.go:72-73,350-352`).
     - `claimed`: neither closing section has prose, and `claimed_by != ""` (`parse.go:74-75`).
     - `open`: otherwise (`parse.go:76-77`).
   - **Map parsing (`parse.go:405-427`):** `ParseMap` extracts H1 name, `## Destination`, `./tickets/NN-<slug>.md` links inside `## Decisions so far` and `## Out of scope`, and fog patches inside `## Not yet specified` (`- **<Title>.** ... <clears-with: NN>`).
4. **Graph integrity & consistency linting (`internal/wayfinder/lint.go:44-256`):**
   - `wayfinder-maps lint` checks dangling/self `blocked_by` edges, cycles via 3-color DFS (`findCycles`, `lint.go:204-256`), duplicate ticket numbers, missing H1/Destination, both `## Answer` and `## Ruled out` present, empty closing headings, stale claims (`> 72h`, `lint.go:37,100-102`), Decisions-so-far vs resolved-ticket symmetry, and fog-patch title collisions or anchors pointing at already-resolved tickets (`lint.go:133-201`).

### 1.3 Graph Rendering, Layout Algorithm, Server & CLI Stack

1. **CLI & Binary Packaging (`cmd/wayfinder-maps/main.go:13-68`, `assets.go:15-40`, `app.go:14-48`):**
   - Pure Go HTTP server (`net/http`) with `//go:embed web` (`assets.go:16`); `WAYFINDER_DEV` overrides embedded assets with live disk files (`assets.go:23-34`).
   - Four commands: `status <effort-dir>`, `lint <effort-dir>`, `serve [path]` (default `localhost:7777`, override `PORT`), and `app [path]` (ephemeral `localhost:0` server wrapped in native WebView2 on Windows, WKWebView on macOS, or `wayfinder-maps-webview` helper on Linux with `libwebkit2gtk-4.1`, falling back to system browser if unavailable; `README.md:60-70`, `app.go:14-48`).
   - Zero JS build step, zero npm runtime dependencies: vanilla ES modules (`cmd/wayfinder-maps/web/js/*.js`) and plain CSS (`style.css`) served directly.
2. **HTTP API & Live Reload (`cmd/wayfinder-maps/server.go:43-140`, `web/js/screens.js:46-59`):**
   - Endpoints: `/api/initial`, `/api/pick` (native OS folder picker), `/api/recents`, `/api/recents/remove`, `/api/maps?project=...`, `/api/graph?effort=...`, `/api/version?effort=...`.
   - `/api/version` returns `<newest_mtime_unix_nano>-<md_count>` across `map.md` and `tickets/*.md` (`server.go:119-139`). The browser polls `/api/version` every `1500 ms` while a map is open and re-fetches `/api/graph` only when the token changes (`screens.js:46-59`).
3. **Topological Rank + Deterministic Rank-Biased Force Layout:**
   - **Backend rank (`internal/wayfinder/layout.go:11-54`):** `Effort.Layers()` computes longest path from roots (`rank = 0` for root tickets, `max(dep.rank) + 1` for dependents, cycle-safe via `seen` set).
   - **Client-side force layout (`cmd/wayfinder-maps/web/js/layout.js:5-68`):**
     - `ringR(rank) = 130 + rank * 165` (`layout.js:5`).
     - Initial positions seeded deterministically via `mulberry32(1337)` on angle `[0, 2π)` and radial jitter `±35` around `ringR(n.rank)` (`layout.js:8-14`).
     - Runs `420` fixed iterations of: pairwise inverse-square repulsion (`REP = 9000`), edge spring attraction (`SPRING = 0.02`, `REST = 150`), and soft radial pull toward `ringR(n.rank)` (`RADIAL = 0.05`) (`layout.js:15-36`).
     - **Warm relayout on live updates (`relayoutWarm`, `layout.js:44-68`):** Surviving nodes are pinned at their existing `(px, py)` positions; only newly added nodes are initialized near a connected anchor (seeded `mulberry32(97 + fresh.length)`) and relaxed for `200` iterations against the pinned constellation (`screens.js:25-42`).
4. **2.5D HTML5 Canvas Rendering (`cmd/wayfinder-maps/web/js/draw.js`, `fog.js`, `input.js`):**
   - Single full-viewport `<canvas id="sky">` (`index.html:10`, `style.css:6`) on dark `#05070d` background.
   - 3-layer parallax background starfield (`f = 0.15, 0.30, 0.50`, `n = 140, 80, 34` stars wrapping modulo viewport dimensions, `draw.js:29-51`).
   - Camera pan (drag / 1-finger touch) and zoom (`0.15` to `4.0` via wheel / pinch / Safari gesture) update `S.goal`, and `draw.js:188` eases `S.cam` toward `S.goal` (`EASE = 0.28`). Nodes tween toward layout positions (`POSEASE = 0.12`) with subtle sinusoidal idle bob (`±2.4 px`, `draw.js:178-185`).
   - Edges drawn as bowed quadratic Bézier curves (`bow = min(46, len * 0.13)`) with midpoint arrowheads pointing `from -> to` (`blocker -> dependent`, `draw.js:57-96`).

### 1.4 Visual Hierarchy, Folding/Filtering, and Markdown/Asset Preview

1. **Frontier & Status Visual Hierarchy (`cmd/wayfinder-maps/web/js/theme.js:2-15`, `draw.js:64-77,98-138`, `hud.js:6-27`):**
   - `server.go:185-199` folds `open` + all-blockers-resolved into `status = "frontier"`, and `open` + unresolved-blockers into `status = "blocked"`.
   - `theme.js:2-13` assigns distinct core/glow colors and radii (`r`, `gr`):
     - `frontier`: cyan-blue (`#8ad8ff` / `#2f9be0`), largest (`r: 8.1, gr: 49`) + breathing glow pulse (`draw.js:105-112`).
     - `claimed`: gold-amber (`#ffd873` / `#ffb020`), `r: 7.2, gr: 36` + two concentric animated orbital rings (`draw.js:123-128`).
     - `resolved`: muted sage green (`#b9d6c4` / `#5b9077`), `r: 5.4, gr: 24`.
     - `blocked`: dim dusty rose (`#e2c3c3` / `#9a6f6f`), small (`r: 4.5, gr: 20`).
     - `out_of_scope`: muted gray (`#7d7789` / `#4a4550`), `r: 4.5, gr: 18`.
   - `undermined`: animated dashed red halo (`#e06c75`, `draw.js:131-136`).
   - **Edges:** `satisfied` edges render solid (`rgba(160,192,166,0.62)`, width `1.8`) with 2 animated flow particles drifting blocker→dependent; unsatisfied edges render dashed (`[4, 6]`, `rgba(132,146,168,0.34)`, width `1.3`) (`draw.js:64-77`).
   - **Fog patches:** Faint purple nebulae (`R = 92`) placed around the constellation rim (`rim + 130`), tethered via animated dashed line to `<clears-with: NN>` (`fog.js:8-37`).
   - **Bottom HUD (`hud.js:6-27`, `style.css:10-44`):** Shows effort name, `Destination`, status count pills (`resolved`, `frontier`, `claimed`, `blocked`, `out of scope`), completion progress bar, and legend; slides away when the detail panel opens (`style.css:15`).
2. **Folding / Filtering of Secondary Nodes:**
   - **No interactive collapse, filter, or toggle UI exists** in `wayfinder-maps` (`cmd/wayfinder-maps/web/` has no filter controls, search box, or subgraph collapse).
   - Clutter reduction is handled purely visually via:
     1. Size/glow de-emphasis of `resolved`, `blocked`, and `out_of_scope` nodes (`theme.js:3-7`).
     2. Zoom-based label LOD (`draw.js:141-143`, `fog.js:40`): `S.cam.s < 0.22` hides all node labels; `S.cam.s < 0.42` shows ticket numbers only (no titles) and hides fog labels.
     3. Greedy vertical label collision nudging across offsets `[0, step, -step, 2*step, -2*step, 3*step]` (`draw.js:149-163`).
     4. Conceptual folding of `Decisions so far` into the resolved stars themselves rather than rendering a separate list (`docs/starmap-design.md:71-78`).
3. **Markdown & Asset Previewing (`server.go:160-170,261-283`, `panel.js:11-60`, `markdown.js:7-55`):**
   - Clicking a star eases the camera to center it left of a `min(420px, 86vw)` slide-in `#panel` (`panel.js:41-47`, `style.css:45-49`) displaying number, title, status/type/undermined pills, clickable `blocked by` / `blocks` ticket pills, and the markdown body.
   - `server.go:241,261-283` strips YAML frontmatter and leading `# H1`, inlining the raw markdown into `nodeDoc.Body`. `markdown.js:28-55` renders fenced code blocks, headings, lists, blockquotes, `hr`, inline code, bold/italic, HTTP links (`target="_blank"`), and cross-ticket markdown links (`0*(\d+)-[^/)]*\.md` → clickable `[data-goto]` jump links).
   - **Asset serving gap:** Although `parse.go:46,347` parses frontmatter `assets:` into `Ticket.Assets`, **`nodeDoc` (`server.go:160-170`) omits `Assets` completely**, `server.go` exposes **no static/file endpoint for `.plan/<effort>/assets/`**, and `markdown.js:8-13` turns non-HTTP, non-ticket relative links (e.g., to HTML/PNG/asset files) into inert non-navigable `<span class='xlink'>` spans.

### 1.5 Feature & Operations Matrix (Tech-Stack-Free Summary)

Summary of user-facing and agent-facing features observed directly in `rengwu/wayfinder-maps` (Sections 1.2–1.4 above), stripped of implementation stack details:

| Feature / Operation | Present in `rengwu/wayfinder-maps`? | Observed Behavior (Cited from Sections 1.2–1.4) |
|---|---|---|
| **Local effort discovery & MRU switching** | Yes | Scans `.plan/<effort>/map.md` (or `<dir>/map.md`), summarizes `{resolved, total, frontier}`, and tracks 8 recent directories in `recents.json` (`project.go`). |
| **Declarative on-demand state derivation** | Yes | Re-reads markdown files on request and derives `resolved` / `out_of_scope` / `claimed` / `frontier` / `blocked` from content rather than trusting stored status (`parse.go`, `server.go`). |
| **Consistency linting (`lint`)** | Yes | Checks dangling/self `blocked_by`, dependency cycles, duplicate IDs, stale claims (`>72h`), map-vs-ticket drift, and fog-patch collisions (`lint.go`). |
| **Live reload with stable spatial positions** | Yes | Polls mtime/count (`1500 ms`) and pins surviving nodes on updates while relaxing newly added nodes (`screens.js`, `layout.js`). |
| **Forward-progression visual hierarchy** | Yes | Highlights `frontier` and `claimed` over `resolved` / `blocked` / `out_of_scope` + fog patches (`theme.js`, `draw.js`, `fog.js`). |
| **Zoom label LOD & collision nudging** | Yes | Hides labels below `0.22` zoom, shows numbers only below `0.42`, and vertically nudges overlapping labels (`draw.js`). |
| **Slide-in inspector & dependency jumps** | Yes | Clicking a node opens a side panel with markdown body and clickable `blocked by` / `blocks` / cross-ticket links (`panel.js`, `markdown.js`). |
| **Interactive subgraph collapse / status filtering** | **No** | No collapse toggle, search box, or status filter controls exist (`cmd/wayfinder-maps/web/`). |
| **HTML / PNG / binary asset serving & preview** | **No** | `assets:` frontmatter is parsed in `parse.go` but omitted from `/api/graph`, with no asset HTTP route and inert `.xlink` spans (`server.go`, `markdown.js`). |
| **Delivery-first reverse trace / Timeline overlay / Node Diff** | **No** | Models forward ticket planning only; no external delivery/send ledger, chronological timeline overlay, or two-node diff view. |

---

## Part 2: `ppu-pipeline` Tool Contract & Skill Audit

Primary sources:
- `C:/Users/zhu_j/workspace/jz-toolshed/tools/ppu-pipeline/ToolSpec.md`
- `C:/Users/zhu_j/.agents/skills/jz-toolshed/references/ppu-workflow/SKILL.md`
- `C:/Users/zhu_j/.agents/skills/jz-toolshed/references/ppu-workflow/references/{convert,configure,validate-calculate,example-kangping}.md`

### 2.1 CLI Commands & Data Flow

`ppu-pipeline` exposes 3 Click subcommands (`ToolSpec.md:14-19,36-42`):

| Command | CLI Flags | Behavior |
|---|---|---|
| `convert` | `--timeseries-dir <dir> --output-dir <dir>` | Config-free directory scan of all `*.txt` (Meteodyn `CompleteElementTimeSeries`, utf-8-sig BOM, CRLF, 5-line preamble, 9-col Chinese header) → 5-column zstd parquet (`timestamp`, `wind_speed_ms`, `wind_direction_deg`, `ambient_turbulence_intensity`, `power_kw`) with `source_txt` + `source_txt_sha256` footer metadata (`ToolSpec.md:25-32,143-144`; `convert.md:12-21`). |
| `validate` | `--config <project.toml>` | Full dry-run through all checks and solver; prints per-stage summary to stdout; **writes nothing** (`ToolSpec.md:18,145-149,268`; `validate-calculate.md:11`). |
| `calculate` | `--config <project.toml>` | Same orchestration path (`run_project(config_path, *, dry_run) -> RunReport`) plus persisting outputs into `[output].directory` (`ToolSpec.md:17,151-158,297-300`; `validate-calculate.md:23-26`). |

### 2.2 Inputs & TOML Configuration Contract

1. **Project TOML (`ToolSpec.md:48-62`; `configure.md:13-20`):**
   - `[site] air_density_kg_m3` (e.g., `1.225`).
   - `[turbines] dir` (directory globbed for `*.toml`, one file per turbine).
   - `[profile_mapping]` with `default` and optional `[profile_mapping.turbines]` per-ID overrides pointing to `parquet-turbine-power-curve` files (`wind_speed_ms`, `power_kw` + PyArrow JSON footer `turbine_profile.metadata` carrying `turbine.rated_power_kw` and `profile.air_density_kg_m3`, `ToolSpec.md:24`).
   - `[output] directory` (the directory IS the run; scenario comparison uses separate configs → separate directories, `ToolSpec.md:33,60-61`).
2. **Per-turbine TOML (`turbines/{id}.toml`, `ToolSpec.md:64-101`):**
   - Filename stem IS `turbine_id` (`ToolSpec.md:66`; `configure.md:16`).
   - Fields: `timeseries` (parquet path), `capacity_mw` (REQUIRED), optional `profile` override, and ordered `[[pipeline]]` array (`ToolSpec.md:69-95`).
   - Strict Pydantic parsing (`extra=forbid`, `ToolSpec.md:99,280`): unknown keys are hard errors.
   - Profile resolution chain: per-turbine `profile` → `[profile_mapping.turbines]` → `[profile_mapping.default]` (`ToolSpec.md:97`; `configure.md:18`).
3. **Method Catalogue (`ToolSpec.md:103-138`):**
   - Discriminated union on `method`: `uniform`, `tiered` (`speed_threshold_ms`), `tiered_ramp` (`speed_low_ms`, `speed_high_ms`, ADR-0043), `wind_discount` (recomputes `ppu = curve(v * ratio) / rated`, replacing prior per-timestep ppu scaling — must precede ppu-scaling stages, `ToolSpec.md:115`; `SKILL.md:47-48`), and `period_uniform` (requires one or more `[[pipeline.ranges]]` `{start, end}` dates; sums real 10-min PPU inside window, `ToolSpec.md:113,124,132-133`).
   - Every stage carries exactly one `target`: `{ discount = ... }` (retention `<= 1`) or `{ hours = ... }` (final stage only, bisection bracket `[0, 1]` for discount, `[0, ×1.05]` for hours via `CALIBRATION_BOOST_CAP` to absorb ~1% Meteodyn xlsx-vs-TXT cross-derivation gap, `ToolSpec.md:119-131,238`; `SKILL.md:49`).

### 2.3 Validation Checks, Outputs & Audit Artifacts

1. **Fail-fast validation order (`ToolSpec.md:201-216`; `validate-calculate.md:11-18`):**
   - Strict config parse → timeseries parquet existence + `source_txt_sha256` verification when source TXT sits beside parquet → profile resolution + air-density guard (`±0.01 kg/m³`) → capacity cross-check (`capacity_mw * 1000 == rated_power_kw`) → pipeline legality (`0 <= speed_low_ms < speed_high_ms`, window rules, target placement) → **profile-pairing check** (curve-implied annual energy vs parquet `power_kw` sum within `±10%` default) → bisection solve of every stage (`1e-4` retention / `0.1 h` hours tolerance; unreachable target or empty window = hard error, no clamping).
2. **Calculated outputs & audit trail (`ToolSpec.md:151-200`; `validate-calculate.md:26-36`):**
   - In `[output].directory`: final discounted per-turbine `.parquet`, windfarm aggregate `.parquet`, and `stages/{turbine_id}.toml`. Intermediate per-stage timeseries are NOT persisted (`ToolSpec.md:158`).
   - `stages/{turbine_id}.toml` records `raw_hours`, `final_hours`, and 1:1 `[[pipeline]]` entries with echoed `index`, `method`, `label`, `target`, `input_hours`, `output_hours`, **recomputed** `achieved_discount = output_hours / input_hours` (never copied from solver internals, `ToolSpec.md:174,313`; `SKILL.md:51`), solved parameter (`solved_low_speed_discount`, `solved_speed_ratio`, or `solved_window_multiplier` + per-range `input_hours`/`output_hours`). No MWh fields in stage TOMLs (`ToolSpec.md:197`).
3. **Equivalence & golden acceptance (`ToolSpec.md:218-240`):**
   - `tests/test_equivalence.py` + `tests/goldens/` + `tests/fixtures/e03_golden.toml` verify parity vs legacy `windfarm-ppu` (`1e-9` rel tol per-timestep for `uniform` / `tiered`; `±0.5%` hours-level for `wind_discount` vs legacy interpolated `wind_loss`).
4. **Operational scope note observed in `SKILL.md` vs real workdirs:**
   - `ppu-pipeline` targets **10-minute per-turbine TXT sets** with a power curve (`ToolSpec.md:25-26`; `SKILL.md:18,34`). When inputs are **already hourly** (`dingyuan`, `tenggeli`) or when combining **multi-variant regional lineups** (`kangping`), workdirs either write custom Python scripts instead of invoking `ppu-pipeline` (`dingyuan`, `tenggeli`) or wrap `ppu-pipeline` in an orchestration script (`kangping` `build_regional_ppu.py` / `build_uniform_ppu.py`).

---

## Part 3: Real PPU Workdir Audit (`C:/Users/zhu_j/workspace/workdirs/`)

### 3.1 Cross-Workdir Inventory Overview

Measured on disk on 2026-12-03 via read-only Python traversal (using `\\?\` extended paths on Windows where paths exceed 260 chars):

| Metric | `dingyuan/2026-11-24-hourly-ppu` | `tenggeli/2026-11-23-hourly-ppu-tiered-discount` | `kangping/2026-11-30-kp-land-risk-hybrid-v523` |
|---|---:|---:|---:|
| Total files | 51 | 32 | 920 |
| Total bytes | 29,873,431 B (28.49 MB) | 7,887,303 B (7.52 MB) | 351,904,279 B (335.60 MB) |
| Unique content hashes (Kangping) | — | — | 604 (213,047,712 B / 203.18 MB) |
| Intra-workdir duplicate bytes (Kangping) | — | — | 138,856,567 B (132.42 MB across 316 extra copies; 39.5%) |
| `workdir-dag.yaml` lines / bytes | 235 lines / 14,267 B | 119 lines / 5,130 B | 2,843 lines / 158,100 B |
| Axes / Steps | 1 axis (`main`) / 4 steps | 1 axis (`main`) / 2 steps | 5 axes / 11 steps |
| `publications/` revisions | 0 | 2 (`r1`, `r2`) | 5 (`r1` across 3 axes × 1 + 1 axis × 3? Exact: 5 results, 1 rev each) |
| `deliveries/` targets / deliveries | 0 / 0 | 0 / 0 | 3 targets / 3 deliveries |
| `imported_from` entries | 0 | 0 | 403 (2,202 YAML lines = 77.5% of DAG file) |
| Paths `>= 245` chars (max len) | 0 | 6 (max 254 chars) | 27 (max 353 chars; `>260` triggers Win32 `FileNotFoundError`) |
| `verify.py` files | 4 (all 4 steps) | 2 (both steps) | 11 (all 11 steps) |
| `.html` / `.png` verification files | 0 / 0 | 0 / 0 | 0 / 0 |

*(Correction check on `kangping` `publications/` count: `axis-2` has 1 result `generation-package`, `axis-3` has 1 result `generation-package`, `axis-4` has 3 results `review-memo`, `minutes-story-and-evidence`, `timeline-docx`, `axis-5` has 1 result `generation-package` → **6 results**, 1 revision each, `deliveries/` has 3 targets / 3 deliveries.)*

---

### 3.2 Case 1 — `dingyuan/2026-11-24-hourly-ppu` (Single-Line Hourly PPU)

1. **Step DAG & Layer Depth (`workdir-dag.yaml:1-235`, `README.md:1-49`):**
   - Single axis `main` (`axis-1-main`), 4 linear steps (**depth = 4** from raw TXTs + `.wtg` to final `.xlsx`):
     1. `step-00-raw` (`status: done`): copied 26 hourly Meteodyn TXTs + `WD6.25-220-125-CP0.42.wtg` (`workdir-dag.yaml:15-54`).
     2. `step-01-prepare` (`typed_inputs`: `step-00-raw/source-data`, 27 fingerprints, `workdir-dag.yaml:78-162`): `prepare_hourly.py` parses 26×8,760 hourly rows and runs WTG pairing check `[0.90, 1.10]` (`prepare_hourly.py:37-50`), outputting `hourly_wake.parquet` and `points.csv`.
     3. `step-02-calibrate` (`typed_inputs`: `step-01-prepare/hourly-wake`, 2 fingerprints, `workdir-dag.yaml:188-197`): `calculate_ppu.py` applies uniform `0.97 * 0.95 = 0.9215`, solves shared 5–12 m/s linear speed ramp (`TARGET_OVERALL_DISCOUNT = 0.75`), and scales farm hours to `2460.4 h` (`calculate_ppu.py:15-78`), outputting `turbine_hourly.parquet`, `windfarm_hourly.parquet`, `turbine_summary.csv`, `farm_summary.csv`.
     4. `step-03-hourly-xlsx` (`typed_inputs`: `step-02-calibrate/calibrated-ppu`, 4 fingerprints, `workdir-dag.yaml:220-235`): `export_xlsx.py` writes `publish/dingyuan_hourly_windfarm_ppu.xlsx`.
   - Note on tool usage: despite tag `skill:jz-toolshed` (`workdir-dag.yaml:6`) and `--package ppu-pipeline` in replay instructions (`README.md:42-46`), **none of the steps invoke the `ppu-pipeline` CLI**; all computation is custom Python (`prepare_hourly.py`, `calculate_ppu.py`, `export_xlsx.py`) because inputs are 8,760 hourly records rather than 10-minute series.
   - No `publications/` or `deliveries/` directories exist; final human artifact sits inside `axis-1-main/step-03-hourly-xlsx/publish/dingyuan_hourly_windfarm_ppu.xlsx`.

2. **Exact File Counts & Byte Sizes:**
   - Root `.`: 2 files, `18,108 B` (`workdir-dag.yaml`: `14,267 B`; `README.md`: `3,841 B`).
   - `step-00-raw`: 30 files, `22,561,558 B` (`21.52 MB`) — raw inputs dominate: 26 `.txt` files (`867,507 B` each = `22,555,182 B` total) + `.wtg` (`3,525 B`) + `README.md` (`1,154 B`) + `verify.py` (`1,427 B`) + `step-lint.md` (`270 B` inferred from `.md` count 2; exact `.md` total across workdir is `17,325 B` across 9 files).
   - `step-01-prepare`: 6 files, `1,177,839 B` (`1.12 MB`) — `hourly_wake.parquet` (`1,153,532 B`), `points.csv` (`5,167 B`), `prepare_hourly.py` (`8,627 B`), `verify.py` (`7,255 B`), `README.md` (`2,668 B`).
   - `step-02-calibrate`: 8 files, `5,193,187 B` (`4.95 MB`) — `turbine_hourly.parquet` (`4,720,603 B`), `windfarm_hourly.parquet` (`448,167 B`), `turbine_summary.csv` (`2,798 B`), `farm_summary.csv` (`332 B`), `calculate_ppu.py` (`5,853 B`), `verify.py` (`10,618 B`), `README.md` (`3,894 B`).
   - `step-03-hourly-xlsx`: 5 files, `922,739 B` (`901.11 KB`) — `publish/dingyuan_hourly_windfarm_ppu.xlsx` (`899,029 B`), `export_xlsx.py` (`9,804 B`), `verify.py` (`9,920 B`), `README.md` (`1,763 B`).
   - **Raw vs Derived:** Raw inputs (`step-00-raw` `.txt` + `.wtg`) = `22,558,707 B` (**75.5%** of `29,873,431 B`); derived parquets/CSVs/XLSX + scripts/docs = `7,314,724 B` (**24.5%**).

3. **YAML Boilerplate:**
   - `typed_inputs` spans **111 / 235 lines (47.2%)** of `workdir-dag.yaml` (`33` fingerprints total, mostly the 27-entry list at `workdir-dag.yaml:81-162`). Zero `imported_from`, `integrations`, or `deliveries` blocks.

4. **Verification Artifacts:**
   - Present: `verify.py` (4 files, one per step) and `README.md` (5 files: root + 4 steps).
   - Missing: **0 `.html`**, **0 `.png`**, **0 `.json` verification receipts**, **0 `publications/`**, **0 `deliveries/`**.

---

### 3.3 Case 2 — `tenggeli/2026-11-23-hourly-ppu-tiered-discount` (Re-run `r1` → `r2`)

1. **Step DAG, Revisions & Layer Depth (`workdir-dag.yaml:1-119`, `README.md:1-23`):**
   - Single axis `main` (`axis-1-main`), 2 steps + 1 published result (`calibrated-ppu`) with 2 revisions (`r1` → `r2`) (**depth = 2** steps, plus `publications/` snapshot):
     1. `step-00-raw` (`status: done`): copied `原始时间序列1h.xlsx` (`567,962 B`).
     2. `step-01-calibrate-ppu` (`typed_inputs`: `step-00-raw/source-workbook`, 1 fingerprint, `workdir-dag.yaml:60-66`): custom script `calibrate_ppu.py` (does NOT call `ppu-pipeline`, `step-01-calibrate-ppu/README.md:36`) reads `北2G`/`南2G` 8,760-hour sheets, multiplies by `0.9215`, solves closed-form 5–12 m/s linear ramp `x` to hit `2444.84 h` (`北2G`) and `2417.46 h` (`南2G`).
     3. `results[0]` `calibrated-ppu` (`workdir-dag.yaml:92-119`):
        - `r1:sha256:2acd6cdf...` (created `2026-11-23T07:23:35.650Z`): published 2 members (`calibration_summary.csv`, `hourly_ppu.csv`).
        - `r2:sha256:a7703d4b...` (created `2026-11-23T07:48:42.808Z`, ~25 min later): added `tenggeli_hourly_ppu.xlsx` (`888,897 B`) to `calibrate_ppu.py` (`6,319 B -> 8,868 B`), `verify.py` (`8,726 B -> 10,875 B`), and `README.md` (`4,613 B -> 5,518 B`).
   - No `deliveries/` directory exists (`deliveries: 0`).

2. **Exact File Counts & Byte Sizes:**
   - Total: **32 files, `7,887,303 B` (`7.52 MB`)**.
   - Root `.`: 2 files, `6,853 B` (`workdir-dag.yaml`: `5,130 B`; `README.md`: `1,723 B`).
   - `axis-1-main/step-00-raw`: 4 files, `570,483 B` (`557.11 KB`) — `原始时间序列1h.xlsx` (`567,962 B`), `README.md` (`1,117 B`), `verify.py` (`851 B`).
   - `axis-1-main/step-01-calibrate-ppu`: 9 files, `2,748,705 B` (`2.62 MB`) — `outputs/hourly_ppu.csv` (`1,828,293 B`), `outputs/tenggeli_hourly_ppu.xlsx` (`888,897 B`), `verify.py` (`10,875 B`), `calibrate_ppu.py` (`8,868 B`), `README.md` (`5,518 B`), `publication.md` (`4,123 B`), `publication-checks.json` (`297 B`), plus `outputs/calibration_summary.csv` (`479 B`) and `step-lint.md` (`1,355 B`).
   - `publications/`: 17 files, `4,561,262 B` (`4.35 MB` = **57.8%** of the entire workdir!) across `r1` (`~1.84 MB`) and `r2` (`~2.72 MB`).
   - **Largest files / duplication:** `hourly_ppu.csv` (`1,828,293 B`) is stored **3 times** (working copy + `r1/members/` + `r2/members/` = `5,484,879 B`), and `tenggeli_hourly_ppu.xlsx` (`888,897 B`) is stored **2 times** (working copy + `r2/members/` = `1,777,794 B`).

3. **Observed `r1` → `r2` Re-run Friction & YAML Boilerplate:**
   - **Full-member duplication on unchanged outputs:** Comparing `r1/.../manifest.json` vs `r2/.../manifest.json` (`r1` and `r2` `manifest.json:1`), `calibration_summary.csv` (`sha256:cbe480...`, `479 B`) and `hourly_ppu.csv` (`sha256:2d9584...`, `1,828,293 B`) are **byte-identical** between `r1` and `r2`, yet `r2` copied the full `1.74 MB` CSV again into `revisions/r2-sha256-.../members/outputs/`.
   - **`code_files` conflation in `manifest.json`:** Both `r1` and `r2` `manifest.json` list **every file in the step directory**—including `outputs/hourly_ppu.csv`, `outputs/calibration_summary.csv`, `README.md`, `publication.md`, and `step-lint.md`—inside `method.code_files`. Thus, editing prose docs or adding an output bumps the manifest hash and mixes code, docs, and output payloads.
   - **Path bloat near Win32 MAX_PATH:** The `publications/main/calibrated-ppu/revisions/r2-sha256-<64hex>/verification/evidence/hourly-ppu-calibration/{stdout,stderr}.txt` paths reach **254 characters** (6 files `>= 245` chars).
   - **YAML boilerplate:** In `workdir-dag.yaml` (119 lines), `integrations` takes **25 lines (21.0%)** and `typed_inputs` takes **7 lines (5.9%)**, duplicating the `原始时间序列1h.xlsx` fingerprint (`length: 567962`, `sha256: ffe3e5...`) **3 times** (lines `64-66`, `76-78`, `88-90`).

4. **Verification Artifacts:**
   - Present: `verify.py` (2), `README.md` (5: root + 2 steps + 2 revision READMEs), `publication-checks.json` (1), and automated check receipts `verification/checks/hourly-ppu-calibration.json` + `stdout.txt`/`stderr.txt` inside both `r1` and `r2`.
   - Missing: **0 `.html`**, **0 `.png`**, **0 `deliveries/`**.

---

### 3.4 Case 3 — `kangping/2026-11-30-kp-land-risk-hybrid-v523` (Multi-Variant Cross-Workdir Reuse + ZIP Delivery)

1. **Step DAG, Axes, Cross-Workdir Imports & Layer Depth (`workdir-dag.yaml:1-2843`, `README.md:1-70`):**
   - **5 axes, 11 steps total:**
     - `axis-1-main` (`continues_from: None`):
       - `step-00-ramp-hybrid-wind`: `imported_from` = **121** files from `2026-10-06-kp-h150-d13-rediscount` (`step-01-turbines-gpkg`, `step-02-ppu-convert`, `step-04-pipeline-configs`, `step-05-ppu-calculate`). Assembles 6 hybrid/control 8,760h wind series via `build_wind.py`.
       - `step-01-dispatch-v523`: `imported_from` = **6** files from `2026-10-06/step-11-hydrosim-engine-r35s55`; `typed_inputs` from `step-00-ramp-hybrid-wind` (3 fingerprints). Runs native HydroSim V5.2.3 dispatch (`environment.repo = C:/Users/zhu_j/temp/misc-understand-hydrosim`, `dirty: true`, `workdir-dag.yaml:652-653`).
     - `axis-2-regional-wind-discount` (`continues_from: main`):
       - `step-00-regional-ppu`: `imported_from` = **91** files from `2026-10-06` (`step-00-raw`, `step-01`, `step-02`, `step-03`, `step-04`, `step-05`). Runs **`ppu-pipeline validate` and `ppu-pipeline calculate`** via `build_regional_ppu.py` (`build_regional_ppu.py:121-133`) for 2 models (`GW-10-230`, `CWT-8.5-220`) × 26 point-model pairs with regional wind uncertainty (`south 0.98`, `north 0.94`), then builds 8 hourly lineup cases.
       - `step-01-generation-package`: `imported_from` = **5** files (4 from `2026-11-24-kp-hydrosim-uh20338` `publications/main/nov-20338-reference/revisions/r1-sha256-a966...`, 1 from `2026-10-06/step-06-hourly-ppu`), `typed_inputs` from `step-00-regional-ppu` (3 fingerprints). Runs `hydrosim-fill` via `build_package.py:232-246`, packages `publish/送发电提资包/` + `.zip`, integrates into `publications/regional-wind-discount/generation-package/revisions/r1-...`, and delivers to `deliveries/regional-wind-generation/delivery-1`.
     - `axis-3-uniform97-south10` (`continues_from: regional-wind-discount`):
       - `step-00-uniform-ppu`: `imported_from` = **85** files from `2026-10-06` (same pattern, dropping `D02`/`C05`, uniform `0.97` uncertainty).
       - `step-01-generation-package`: `imported_from` = **5** files (same upstream pinned baseline + control), `typed_inputs` (3 fingerprints) → `publications/uniform97-south10/generation-package/revisions/r1-...` → `deliveries/uniform97-generation/delivery-1`.
     - `axis-4-discount-review-memo` (`continues_from: uniform97-south10`):
       - `step-00-review-memo` (`snippet-docx` repo `51c96597`, produces `.docx` + `review-memo` publication).
       - `step-01-minutes-story-and-evidence` (`jz-toolshed`, produces two `.md` memos + CSV/JSON evidence + `minutes-story-and-evidence` publication).
       - `step-02-render-timeline-docx` (`snippet-docx`, `typed_inputs` 5 fingerprints from `step-01`, produces `.docx` + `timeline-docx` publication).
     - `axis-5-trial-c05` (`continues_from: uniform97-south10`):
       - `step-00-uniform-ppu`: `imported_from` = **85** files from `2026-10-06` (substituting `C05` for `E07`).
       - `step-01-generation-package`: `imported_from` = **5** files → `publications/trial-c05/generation-package/revisions/r1-...` → `deliveries/trial-c05-generation/delivery-1`.
   - **True lineage layer depth from raw input to final delivery:**
     - **Local steps inside this workdir:** 2 computation steps (`step-00-*` → `step-01-generation-package`) + `publications/` + `deliveries/` = 2 compute layers locally.
     - **End-to-end depth across workdirs:** `2026-09-30-revise-ppu-n12-22/step-00-raw` (air-density corrected profiles) → `2026-10-06-kp-h150-d13-rediscount` (`step-00-raw` → `step-01-turbines-gpkg` → `step-02-ppu-convert` / `step-03-power-sheets` → `step-04-pipeline-configs` → `step-05-ppu-calculate` → `step-06-hourly-ppu`) → `2026-11-30` (`step-00-*` → `step-01-generation-package`) = **8–9 serial transformation layers** (and `step-01-generation-package` additionally chains onto `2026-11-24-kp-hydrosim-uh20338` `step-00-raw → step-01-hydrosim-fill-uh20338 → publications/.../r1`).

2. **Exact File Counts & Byte Sizes (Category & Per-Step):**
   - **Workdir total:** `920 files`, `351,904,279 B` (`335.60 MB`).
   - **By role/category:**
     - `step/imported`: `403 files`, `141,034,040 B` (`134.50 MB` — **40.1%** of total)
     - `step/outputs`: `274 files`, `97,862,403 B` (`93.33 MB` — **27.8%**)
     - `step/publish`: `58 files`, `54,422,251 B` (`51.90 MB` — **15.5%**)
     - `publications/`: `26 files`, `27,298,414 B` (`26.03 MB` — **7.8%**)
     - `deliveries/`: `3 files`, `27,187,084 B` (`25.93 MB` — **7.7%**)
     - `step/projects` (generated `ppu-pipeline` TOMLs + `replay_inputs/`): `90 files`, `3,451,860 B` (`3.29 MB`)
     - `step/scripts_docs`: `50 files`, `340,876 B` (`0.33 MB`)
     - `root`: `2 files`, `168,061 B` (`0.16 MB`: `workdir-dag.yaml` `158,100 B`, `README.md` `9,961 B`)
     - `step/logs`: `14 files`, `139,290 B` (`0.13 MB`)
   - **Per-step totals:**
     - `axis-1-main/step-00-ramp-hybrid-wind`: `128 files`, `55,480,533 B` (`52.91 MB`)
     - `axis-1-main/step-01-dispatch-v523`: `38 files`, `13,321,416 B` (`12.70 MB`)
     - `axis-2-regional-wind-discount/step-00-regional-ppu`: `187 files`, `43,436,848 B` (`41.42 MB`)
     - `axis-2-regional-wind-discount/step-01-generation-package`: `47 files`, `33,410,565 B` (`31.86 MB`)
     - `axis-3-uniform97-south10/step-00-uniform-ppu`: `182 files`, `42,292,755 B` (`40.33 MB`)
     - `axis-3-uniform97-south10/step-01-generation-package`: `47 files`, `33,407,835 B` (`31.86 MB`)
     - `axis-4-discount-review-memo`: 3 steps (`11 + 9 + 11 = 31 files`), `194,967 B` (`190.40 KB`)
     - `axis-5-trial-c05/step-00-uniform-ppu`: `182 files`, `42,295,502 B` (`40.34 MB`)
     - `axis-5-trial-c05/step-01-generation-package`: `47 files`, `33,410,299 B` (`31.86 MB`)
   - **Largest files & intra-workdir duplication:**
     - `hourly-ppu.parquet` (`12,713,000 B` = `12.12 MB`) imported and stored **3 times** (`axis-2`, `axis-3`, `axis-5` `step-01-generation-package/imported/...` = `38.14 MB`).
     - `送发电提资包.zip` (`9,063,182 B`, `9,061,514 B`, `9,062,388 B`) each stored **3 times** (`step/publish/`, `publications/.../members/publish/`, `deliveries/.../publish/` = **9 ZIP files totaling `81,561,252 B` / `77.78 MB`**), alongside the 3 expanded `publish/送发电提资包/` directories (`54,422,251 B - 27,187,084 B = 27,235,167 B` across the 51 expanded `.xlsx`/`.md` files).
     - Across the whole workdir, **316 duplicate file copies account for `138,856,567 B` (`132.42 MB`, 39.5% of disk usage)**.

3. **`workdir-dag.yaml` Boilerplate & Repeated Metadata Counts:**
   - Total `workdir-dag.yaml` size: **`2,843 lines`, `158,100 bytes` (`154.4 KB`)**.
   - **`imported_from`:** **403 entries** occupying **2,202 lines (77.5% of the file)** (`axis-1/step-00`: 121; `axis-1/step-01`: 6; `axis-2/step-00`: 91; `axis-2/step-01`: 5; `axis-3/step-00`: 85; `axis-3/step-01`: 5; `axis-5/step-00`: 85; `axis-5/step-01`: 5).
     - Concrete example: `axis-2-regional-wind-discount/step-00-regional-ppu` (`workdir-dag.yaml:733-1276`, 544 lines) repeats identical `workdir: 2026-10-06-kp-h150-d13-rediscount`, `step`, `copied_at`, and multi-line `note` blocks for each of 91 individual `.parquet`/`.toml` files (and repeats that same block nearly verbatim in `axis-3` lines `1422-1901` and `axis-5` lines `2184-2611`).
     - Notice also `imported_from` carries **no content hashes** (only `workdir`, `step`, `path`, `copied_at`, `note`), except where humans manually pasted a revision sha256 into the `step:` path and `note:` text (e.g., `workdir-dag.yaml:1308-1334`, `1933-1963`).
   - **`typed_inputs`:** 71 lines (2.5%), `17` fingerprints.
   - **`integrations`:** 57 lines (2.0%), `9` fingerprints.
   - **`deliveries`:** 91 lines (3.2%), `9` fingerprints — repeating the exact same 3 fingerprints (`lineup.csv`, `summary.csv`, `wind.parquet`) already recorded in `step.typed_inputs` and `step.integrations` (compare `workdir-dag.yaml:1362-1370`, `1380-1388`, `2769-2777`).
   - Combined boilerplate (`imported_from` + `typed_inputs` + `integrations` + `deliveries`): **2,421 / 2,843 lines (85.2%)**.

4. **Cross-Workdir Reuse & Multi-Variant Friction Observed in Real Files:**
   - **Windows `MAX_PATH` (>260 chars) breakage:** Importing from a prior workdir under `imported/<workdir>/<step>/<path>` (and especially importing from `publications/<axis>/<result>/revisions/r1-sha256-<64hex>/members/...`) created **27 paths >= 245 chars**, peaking at **353 chars** (`axis-2/.../members/outputs/timeseries/N18_153_CWT-8.5-220.parquet`).
     - Both `build_regional_ppu.py:95-100` and `build_package.py:31-33` had to insert Windows-specific `\\\\?\\` extended-path workarounds.
     - `build_regional_ppu.py:96-100` additionally had to byte-copy `E03.parquet` and `E04.parquet` out of `imported/` into `projects/<model>/replay_inputs/{point}.parquet` because the long Chinese Meteodyn filenames under `imported/` exceeded Win32 `MAX_PATH` for `ppu-pipeline`.
   - **Manual hash pinning in Python scripts:** Because `imported_from` stores no content hashes and v4 cross-workdir imports copy files into mutable step folders, `build_package.py:26-43,102-109` hardcodes a `PINNED` dictionary of 4 SHA-256 digests and verifies them at runtime.
   - **Linear `continues_from` axis chain vs real DAG:** `workdir-dag.yaml` records `continues_from: regional-wind-discount` on `uniform97-south10` (`line 1401/2032`) and `continues_from: uniform97-south10` on both `discount-review-memo` (`line 2163`) and `trial-c05` (`line 2742`), even though `axis-3` and `axis-5` re-import their wind inputs directly from `2026-10-06` rather than consuming `axis-2` outputs.
   - **Unused imports left as dead weight:** `axis-2/step-00-regional-ppu/README.md:14` documents that `C04` and `D02` files imported during initial setup remain on disk inside `imported/` ("留作不可变溯源，不进入任何计算或交付").

5. **ZIP & Delivery Packaging Mechanics:**
   - Implemented in `axis-{2,3,5}/step-01-generation-package/` across `build_package.py` + `verify.py` + `spot_check_excel.ps1` (`axis-2` lines cited; `axis-3` and `axis-5` follow the identical structure):
     1. `build_package.py:288-311` verifies the 4 pinned November baseline hashes, constructs `8760`-hour physical series (`physical_series`, `allocate_pellets`), writes 8 auxiliary verification workbooks (`publish/送发电提资包/<group>/厂用电计算以及验证/<stem>.xlsx`), writes `hydrosim-fill` TOML configs (`outputs/configs/<case_id>.toml`), runs `hydrosim-fill fill` in parallel (`ThreadPoolExecutor(max_workers=3)`) to produce 8 `hydrosim-input/<stem>.xlsx` workbooks from the pinned template, and writes `outputs/pellet-stats.json` + `publish/送发电提资包/README.md`.
     2. `verify.py:203-252` checks pinned hashes, verifies the November 153 MW control, audits every row of all 16 workbooks (verifying XML parity of non-input sheets and `0` Excel formula error cells), runs `hydrosim-fill verify`, and **only then** calls `seal(files)` (`verify.py:184-200`) to write `publish/送发电提资包.zip` atomically via `.zip.tmp`, verifying `archive.namelist()`, `testzip() is None`, and byte-for-byte equality of all **17** ZIP entries (`README.md` + 8 `hydrosim-input/*.xlsx` + 8 `厂用电计算以及验证/*.xlsx`) against the expanded `publish/送发电提资包/` tree, emitting `outputs/verification.json`.
     3. `spot_check_excel.ps1:1-88` copies 2 representative pairs (4 `.xlsx` files) into `%TEMP%` (comment at line 37: *"Excel has a shorter path limit than Windows"*), opens them read-only via Excel COM (`Excel.Application`), checks displayed `.Text` cells for `#REF!`/`#VALUE!`/etc., and writes `outputs/excel-display.json`.
     4. `workdir` result integration + delivery then copies `publish/送发电提资包.zip` twice more into `publications/<axis>/generation-package/revisions/r1-.../members/publish/` and `deliveries/<target>/delivery-1/publish/` (`workdir-dag.yaml:1344-1400,2753-2843`).

6. **Verification Artifacts Inventory (Present vs Missing across All 3 Workdirs):**
   - **Code & machine-readable verification (present everywhere):**
     - `verify.py` in **every step** (`4/4` in `dingyuan`, `2/2` in `tenggeli`, `11/11` in `kangping`).
     - JSON verification receipts exist in `tenggeli` (`r1` and `r2` `verification/checks/hourly-ppu-calibration.json` + `stdout.txt`/`stderr.txt`) and `kangping` (`step-01-generation-package/outputs/{verification,pellet-stats,excel-display}.json`; `step-01-dispatch-v523/outputs/cases/*/native.json`; `step-01-minutes-story-and-evidence/outputs/evidence_metrics.json`), plus `logs/` (`14` `.log` files in `kangping`) and `point_audit.csv` (`26` rows per variant in `kangping`).
   - **Prose documentation:** `README.md` at workdir root and every step (`5` in `dingyuan`, `5` in `tenggeli` including revision READMEs, `23` in `kangping` including imported READMEs, package READMEs, and 6 publication READMEs), plus 2 memo `.md` + 2 `.docx` deliverables in `kangping/axis-4`.
   - **Human-facing visual verification artifacts (`HTML`, `PNG`/`SVG`/`JPG`): completely missing (`0` HTML files, `0` PNG/image files across all 1,003 files in the 3 workdirs).** Note that `kangping/axis-2/step-01-generation-package/README.md:38` mentions an ad-hoc OfficeCLI HTML preview check was run for one workbook pair, but no `.html` or `.png` verification report is stored in any of the 3 workdirs.
