# 11 — Audit real workdir file formats and non-blocking Viewer preview requirements

**Type:** research
**Status:** resolved
**Blocked by:** none
**Labels:** wayfinder:research, ready-for-agent
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.

AFK evidence ticket: agent-runnable, no human input required. Set `Status: claimed` before starting work.

Environment constraint: do NOT switch git branches or modify tracked repo files; write findings strictly under `../research/`.

## Question

Across real projects in `C:/Users/zhu_j/workspace/workdirs/`, `jz-toolshed`, and existing local viewer/visualization tools, what concrete file formats (and embedded metadata conventions such as YAML/JSON inside Parquet footers) should the read-only v5 Viewer preview, and what lightweight non-blocking architectures prevent slow or failing file reads from freezing navigation across Star-Map and Timeline?

## What to establish

Run primary-source read-only audits over `C:/Users/zhu_j/workspace/workdirs/`, `C:/Users/zhu_j/workspace/jz-toolshed`, existing workspace UIs/skills, and browser/local-viewer library docs, citing exact file paths, counts, sizes, and primary references:

1. **Empirical file-format & size census across real `workdirs/`:**
   - Inventory file extensions, counts, and byte-size distributions (median, p95, max) across real project workdirs under `C:/Users/zhu_j/workspace/workdirs/` (especially outputs, `publish/`, `deliveries/`, and reports/maps).
   - Identify recurring engineering artifacts beyond HTML/PNG/Markdown: images (`png`/`jpg`/`svg`/`webp`), tabular files (`csv`/`tsv`), `parquet`, geospatial (`kml`/`kmz`/`geojson`/`gpkg`/`shp`/`tif`, plus wind-specific `.wtg`/`.wrg`/`.rsf`), configs/text (`yaml`/`toml`/`json`/`txt`), and Office/archive bundles (`xlsx`/`docx`/`pdf`/`zip`).
   - Note real-world encoding/path quirks observed on disk (e.g., UTF-8-SIG vs. GBK CSVs, large multi-MB PNGs, long Chinese filenames).
2. **Parquet metadata & domain-specific payload inspection:**
   - Inspect real `.parquet` files across `workdirs/` and `jz-toolshed` (schemas, row/column counts, file sizes, and PyArrow/Parquet file-level key-value metadata — specifically checking for **YAML and JSON metadata** embedded in Parquet footers/headers such as turbine profile metadata or pipeline provenance).
   - Identify what a Parquet previewer must surface (schema + key-value YAML/JSON metadata inspector + paginated head/tail rows + summary stats) without loading entire multi-MB files into the main UI thread.
3. **Geospatial / map preview (GeoPackage `.gpkg` + KML/KMZ + optional Tianditu basemap):**
   - Audit real **GeoPackage (`.gpkg`, primary/most robust engineering vector format)** and KML/KMZ (plus secondary GeoJSON) files in `workdirs/` (layer counts, typical feature counts, geometry types, attribute tables, and CRS such as CGCS2000 Gauss-Kruger zones vs. WGS84).
   - Compare lightweight web map libraries (e.g., Leaflet vs. MapLibre GL JS) and concrete `.gpkg` / `.kml` loading paths (client-side SQLite/WASM vs. thin local read-only server endpoint converting `.gpkg` layers & CRS on the fly) with Tianditu WMTS/XYZ basemap tiles via optional runtime `TIANDITU_API_KEY` (including graceful fallback when the env var is not yet configured).
4. **Non-blocking & fault-isolated preview architecture:**
   - Survey concrete techniques so a slow, oversized, malformed, or unreadable file **never blocks** Star-Map / Timeline browsing or switching to another node: e.g., isolated preview pane/worker (`Web Worker` or async local server range/slice endpoints), `AbortController` cancellation on selection change, hard byte/row/timeout caps with explicit "truncated / too large — Open in Explorer" fallback, and per-preview error boundaries.
   - Compare client-only browser libraries (e.g., `hyparquet` / `parquet-wasm`, `PapaParse`, `togeojson` + Leaflet/MapLibre) vs. thin local read-only HTTP helper endpoints (Python/Bun) for heavy formats (`parquet`, `xlsx`, `gpkg`).
5. **Prior workspace viewer lessons & conventions:**
   - Check existing local viewers/UIs in this workspace (e.g., `workdir-workflow`'s retired `workdir-index` UI, `drone-pano-viewer`, `qgis-planning-map` layout editor, `rengwu/wayfinder-maps` findings from ticket 02) for reusable preview patterns or past UX pitfalls.

## Scope and constraints

- Facts, empirical inventories, and architectural trade-offs only — do NOT lock final Viewer tech stack or UI scope decisions here (those decisions belong to ticket 08).
- Findings file: `../research/viewer-file-formats-and-preview-requirements.md`.
- On resolution, append the summary under `## Answer`, set `Status: resolved`, and append a one-line gist + link to `../map.md`.

## Answer

Primary-source empirical audit of `C:/Users/zhu_j/workspace/workdirs/`, `C:/Users/zhu_j/workspace/jz-toolshed`, existing workspace viewers, and web-platform/library documentation is recorded in [viewer-file-formats-and-preview-requirements.md](../research/viewer-file-formats-and-preview-requirements.md) (no Viewer stack or UI scope decisions locked here; deferred to [ticket 08](08-visualization-and-governance-handoff.md)). Key established facts:

1. **Empirical `workdirs/` census:** `40,142` project files totaling `30,119,559,447 B` (`28.051 GiB`) across `9` project dirs (`43` project cases + `12` `_misc` cases; `37,401` files / `26.290 GiB` excluding one embedded `.venv/` + ASR `model/` in `toubiaobaojia`). The `deliveries/`/`publish/`/`publications/`/`reports/`/`maps/` subset comprises `1,249` files (`785.21 MiB`), led by `.xlsx` (`813` files, `54.9%` of subset bytes), `.7z`/`.zip` (`22`, `32.8%`), `.txt` (`18`), `.csv` (`41`), `.kml` (`16`), `.docx` (`60`), `.parquet` (`10`), `.md` (`165`), `.png` (`9`), `.json` (`61`), and `.shp` sets (`2`). Notable hazards: `212 / 719` `.csv` and `5,741 / 5,810` `.txt` carry UTF-8-SIG BOMs; `49` paths exceed `260` chars (max `353`); `6,975` filenames are non-ASCII and `114` contain URL-sensitive characters (`+`, `(`, `)`, etc.); `.html` dumps reach `97.19 MB` (`alpha-preview.html`) and `10.13 MB`; `.png` reaches `4.68 MB`; `.csv` reaches `23.32 MB`.
2. **Parquet metadata (`12,135` files in `workdirs/`, `75` in `jz-toolshed/`):** `99.78%` ZSTD (`12,108` in `workdirs/`), max `12.71 MB` (`p50 = 558 KB`, `p95 = 934 KB`), `683,280` max rows, footer `<= 13.2 KB`. **Zero** files embed YAML (`0 / 12,210`). `turbine_profile.metadata` (`252` in `workdirs/`, `9` in `jz-toolshed/`) and `pandas` (`18`) embed JSON in both `ARROW:schema` and Thrift `FileMetaData.key_value_metadata`, whereas `2,639` `workdirs/` files (`21.7%` — `source_txt` + `source_txt_sha256`, `gpkg_reference` + `position_x`/`y` + `turbine_name`, `legacy_baseline`) store provenance strings **only** in `FileMetaData.key_value_metadata` via Polars `write_parquet(..., metadata=...)` (missed if a previewer inspects only `ARROW:schema`).
3. **Geospatial & Tianditu feasibility:** `workdirs/` holds `128` `.gpkg` (all CGCS2000 3-degree GK `EPSG:4524`/`4529`/`4541`; `0` WGS84; opening WAL-mode `.gpkg` with bare `mode=ro` without `immutable=1` creates `-shm`/`-wal` sidecars), `18` `.kml` (`<= 558` `<Point>` placemarks, `<= 2.25 MB`, WGS84, Chinese labels + `<ExtendedData>`, `0` `<NetworkLink>`/`<GroundOverlay>`), `10` `.shp` sets (CGCS2000 GK), `1` `.rsf` (`7.48 MB`), `1` `.tif` (`65 KB`), and `0` `.geojson`/`.kmz`/`.wrg`. No `TIANDITU_API_KEY` env var is set; `qgis-map-render` reuses live QGIS `img_w` + `cia_w` layers because XYZ URIs embed per-user `tk` tokens. Leaflet (`~41 KB` gz) and MapLibre GL JS (`~296 KB` gz) both require `EPSG:4326` input over `EPSG:3857` Tianditu tiles, meaning CGCS2000 `.gpkg`/`.shp` must be reprojected (via thin server endpoint or client `sql.js`+`proj4js`) and vector preview must degrade gracefully onto a blank/graticule canvas when `TIANDITU_API_KEY` is unset or returns `403`/`418`.
4. **Non-blocking preview patterns & trade-offs:** `AbortController` + `AbortSignal.timeout()`/`AbortSignal.any()` + generation tokens on selection change; Web Workers + `Worker.terminate()` watchdog for CSV (`PapaParse` `worker: true`, `preview: N`), KML (`@tmcw/togeojson`), and Parquet (`hyparquet` `~10 KB` gz core + `hyparquet-compressors`); HTTP `206 Partial Content` (`Range`) for Parquet footers and text/CSV prefixes; `<iframe sandbox="allow-scripts">` gated by pre-mount size caps (blocking `97.19 MB` HTML dumps); and hard byte/row/feature/timeout caps with `"Open in Explorer"` fallback. Under `file://`, `fetch` Range + Workers + ES modules are blocked/restricted, favoring either a thin local read-only HTTP server or bounded server-side slice endpoints for `.gpkg`/`.xlsx`/`.7z`.
5. **Prior workspace viewer lessons:** `workdir-index` was retired (`ADR-0005`, 2026-11-02) because a live daemon + SQLite liveness store + server mutations broke the CLI single-writer model, while `scanner.ts` and `derive.ts` (`BATCH_GAP_MS = 2h`) were retained for read-only/generated views (`issue 12` replaced kanban with deliverables batches + `?head=N` CSV previews). `drone-pano-viewer` contributes path confinement, `try/catch` degraded metadata banners, `cancelled` cleanup guards, `buildGen` progressive rendering, and `>50,000`-vertex hidden seeding; `qgis-planning-map` contributes read-only source isolation and non-fatal `onerror` image preloading (while flagging synchronous `read_bytes()` and missing `AbortController`); `wayfinder-maps` supplies zero-build static serving and `relayoutWarm()` while highlighting the missing asset-serving endpoint.
