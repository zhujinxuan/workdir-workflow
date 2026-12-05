# Research 11 — Real Workdir File Formats, Metadata Conventions & Non-Blocking Viewer Preview Requirements

Date: 2026-12-04
Status: factual evidence record (no design choices or stack lock-in; informs [ticket 08](../issues/08-visualization-and-governance-handoff.md); consistent with [workflow-baseline.md](../workflow-baseline.md)).

---

## Executive Summary of Empirical Findings

1. **Workdirs census (`C:/Users/zhu_j/workspace/workdirs/`):** `40,142` project files totaling `30,119,559,447 B` (`28.051 GiB`) across `9` project directories (`43` project cases + `12` `_misc` cases; `0` `.sisyphus/` files; `0` `OSError` drops when walked via `\\?\` extended-length paths). Excluding a single embedded Python `.venv/` and ASR `model/` inside `toubiaobaojia/2026-11-22-price-library-meeting-asr` (`2,741` files / `1,890,655,266 B`), engineering project artifacts total `37,401` files / `28,228,904,181 B` (`26.290 GiB`).
2. **Delivery/publish/report/map surface:** `1,249` files totaling `823,349,044 B` (`785.21 MiB`), dominated by `.xlsx` (`813` files, `54.9%` of subset bytes), `.7z`/`.zip` archives (`22` files, `32.8%`), `.txt` (`18`), `.csv` (`41`), `.kml` (`16`), `.docx` (`60`), `.parquet` (`10`), `.md` (`165`), `.png` (`9`), `.json` (`61`), and `.shp` sets (`2`). Outside `publish/`/`deliveries/`, `.html` reports reach `97.19 MB` (`92.69 MiB` single-file XLSX-to-HTML table dump) and `10.13 MB`, `.png` figures reach `4.68 MB`, and `.csv` reaches `23.32 MB`.
3. **Parquet metadata (`12,135` in `workdirs/`, `75` in `jz-toolshed/`):** **Zero** files embed YAML in Parquet metadata (`0 / 12,210`). JSON is embedded in `turbine_profile.metadata` (`252` files in `workdirs/`, `9` in `jz-toolshed/`) and `pandas` (`18` files in `workdirs/`). Crucially, `2,639` files in `workdirs/` (`21.7%`) store flat string provenance (`source_txt`, `source_txt_sha256`, `gpkg_reference`, `position_x`, `position_y`, `turbine_name`, `legacy_baseline`) **only** in Thrift `FileMetaData.key_value_metadata` (Polars `write_parquet(..., metadata=...)`), **not** inside `ARROW:schema`. Any previewer reading only `ARROW:schema` misses them.
4. **Geospatial & Tianditu feasibility:** `workdirs/` contains `128` `.gpkg` (`340` total layers across SQLite inspections; **all projected in CGCS2000 3-degree Gauss-Kruger zones** `EPSG:4524` / `4529` / `4541`, **zero** WGS84), `18` `.kml` (`558` placemarks max, `2.25 MB` max, WGS84 with Chinese labels + `<ExtendedData>`/`<Schema>`), `10` `.shp` (all CGCS2000 GK), `1` `.rsf` (`7.48 MB`), `1` `.tif` (`64.96 KB`), `0` `.geojson`, `0` `.kmz`, and `0` `.wrg`. No `TIANDITU_API_KEY` / `TDT_*` env var is set in this environment; `qgis-map-render` reuses live QGIS `cia_w` + `img_w` layers because Tianditu XYZ URIs embed per-user `tk` tokens.
5. **Non-blocking & prior viewer lessons:** Real `97.19 MB` HTML dumps, `23.32 MB` CSVs (`212` with UTF-8-SIG BOM), `12.71 MB` ZSTD Parquets, and `49` paths `>= 260` chars (max `353`) require Web Workers + `Worker.terminate()`, `AbortController` + generation guards, HTTP `206` Range slicing, `<iframe sandbox>` for HTML, and hard size/row/timeout caps with "Open in Explorer" fallback. `workdir-index` was retired in `ADR-0005` because maintaining a live daemon + dual mutation path + SQLite liveness store broke the CLI-first contract.

---

## Part 1: Empirical File-Format & Size Census (`C:/Users/zhu_j/workspace/workdirs/`)

### 1.1 Collection Method & Scope

- **Method:** Read-only Python `os.walk` + `os.stat` using Windows extended-length path prefix (`\\?\C:\Users\zhu_j\workspace\workdirs`) so paths exceeding `MAX_PATH` (`>= 260` chars) never fail. `.git` was skipped if present; `.sisyphus/` was tracked separately (`0` files found).
- **Totals:**
  - Top-level project directories (excluding `_misc` and dotfiles): `9` (`chenxi`, `daan`, `dingyuan`, `guangxi-zhangmu`, `hydrosim`, `kangping`, `songyuan`, `tenggeli`, `toubiaobaojia`).
  - Case directories: `43` under the `9` projects + `12` under `_misc` (`55` total case-level directories).
  - **All files in `workdirs/`:** `40,142` files, `30,119,559,447 B` (`28.051 GiB`), `0` unreadable/errored paths.
  - **Embedded runtime anomaly:** `toubiaobaojia/2026-11-22-price-library-meeting-asr/` contains a local `.venv/` (`2,736` files, `268,989,283 B` / `256.53 MiB`) and Whisper `model/` (`5` files, `1,621,665,983 B` / `1,546.54 MiB`, including `model.bin` at `1,617,884,929 B`), accounting for all `.bin`, `.dll`, `.pyd`, `.pyc`, `.pyi`, `.onnx`, `.exe`, `.h`, `.lib`, `.c`, `.pxd`, `.f90`, `.f`, `.cpp`, `.css`, `.bat`, `.ps1`/shell activation scripts, and most `.py` files.
  - **Engineering files excluding `.venv/` & `model/`:** `37,401` files, `28,228,904,181 B` (`26.290 GiB`).

### 1.2 Complete Extension Breakdown (All `40,142` Files)

| Format Group | Ext | Count | % Files | Total Bytes | % Bytes | Min (B) | Median p50 (B) | p95 (B) | Max (B) | Largest Observed Example (relpath) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Text / TS | `.txt` | 5,810 | 14.47% | 18,070,968,001 | 60.00% | 0 | 5,203,709 | 5,203,724 | 18,206,831 | `songyuan/2026-08-27-songyuan-pa-report/axis-1-pa-report-2026-08-27/step-00-raw/0_E124.03_N44.61_T20260827164950_ERA5_100.txt` |
| Tabular | `.parquet` | 12,135 | 30.23% | 7,951,739,619 | 26.40% | 4,426 | 557,683 | 934,305 | 12,713,000 | `kangping/2026-10-06-kp-h150-d13-rediscount/step-06-hourly-ppu/outputs/hourly-ppu.parquet` |
| Tabular | `.csv` | 719 | 1.79% | 283,042,155 | 0.94% | 158 | 28,005 | 2,736,301 | 23,324,420 | `daan/2026-08-12-daan-merra2-repyear-ppu/step-00-raw-data/DaanVNorth1MERRA2_LAT_45137947_LON_123484419.csv` |
| Tabular | `.tsv` | 0 | 0.00% | 0 | 0.00% | — | — | — | — | — |
| Office / Bundle | `.xlsx` | 1,992 | 4.96% | 1,131,778,833 | 3.76% | 5,428 | 597,490 | 1,016,443 | 8,319,127 | `kangping/2026-05-30-multi-turbine-ppu-power/step-18-speed-scatter/康平130MW-中和院-逐时校核.xlsx` |
| Office / Bundle | `.xls` | 1 | 0.00% | 1,238,528 | 0.00% | 1,238,528 | 1,238,528 | 1,238,528 | 1,238,528 | `guangxi-zhangmu/2026-09-08-scada-ppu-fit/step-00-raw/misc/6.（定稿）2024全区发电、上网电量分析表2.xls` |
| Office / Bundle | `.docx` | 128 | 0.32% | 88,603,769 | 0.29% | 4,513 | 17,070 | 5,166,582 | 16,456,000 | `kangping/2026-11-27-green-direct-0819-replay/axis-1-main/step-00-raw/0819-申报原件.docx` |
| Office / Bundle | `.pdf` | 9 | 0.02% | 34,946,917 | 0.12% | 42,422 | 3,638,112 | 11,265,041 | 15,261,383 | `songyuan/2026-08-27-songyuan-pa-report/axis-1-pa-report-2026-08-27/step-00-raw/吉林油田项目勘察报告（风场）.pdf` |
| Office / Bundle | `.pptx` | 0 | 0.00% | 0 | 0.00% | — | — | — | — | — |
| Office / Bundle | `.7z` | 16 | 0.04% | 201,973,502 | 0.67% | 3,869 | 5,020,588 | 36,561,826 | 36,565,933 | `kangping/2026-10-06-kp-h150-d13-rediscount/step-08-tizibao/publish/送发电提资包.7z` |
| Office / Bundle | `.zip` | 13 | 0.03% | 101,964,589 | 0.34% | 4,939 | 9,061,514 | 9,063,182 | 9,063,182 | `kangping/2026-11-30-kp-land-risk-hybrid-v523/axis-2-regional-wind-discount/step-01-generation-package/publish/送发电提资包.zip` |
| Office / Bundle | `.gz` | 21 | 0.05% | 5,304,292 | 0.02% | 203 | 221,074 | 609,757 | 610,321 | `kangping/2026-11-30-kp-land-risk-hybrid-v523/axis-1-main/step-01-dispatch-v523/outputs/cases/gw10_cwt85_b130/hourly.csv.gz` |
| Report / Web | `.html` | 72 | 0.18% | 154,027,114 | 0.51% | 12,325 | 388,276 | 1,507,672 | 97,189,224 | `hydrosim/2026-12-01-kangping-soc-alpha/axis-1-main/step-00-compare-dispatch/alpha-preview.html` |
| Report / Web | `.md` | 903 | 2.25% | 7,899,592 | 0.03% | 0 | 2,335 | 14,542 | 1,918,537 | `kangping/2026-09-17-turbine-spec-bidding-rev/.scratch/ningming-huaite-spec-extracted.md` |
| Images | `.png` | 279 | 0.70% | 47,357,522 | 0.16% | 18,042 | 121,596 | 328,027 | 4,679,463 | `kangping/2026-10-20-power-report-sec31-rediscount/step-02-sec31-drafts/plots/fig-3-1-6-1-机位布置.png` |
| Images | `.jpg`/`.svg`/`.webp` | 0 | 0.00% | 0 | 0.00% | — | — | — | — | — |
| Geospatial | `.gpkg` | 128 | 0.32% | 15,282,176 | 0.05% | 98,304 | 98,304 | 180,224 | 299,008 | `kangping/2026-09-30-revise-ppu-n12-22/step-01-turbines-gpkg/outputs/turbines.gpkg` |
| Geospatial | `.kml` | 18 | 0.04% | 11,352,467 | 0.04% | 2,305 | 14,245 | 2,247,210 | 2,247,210 | `songyuan/2026-11-17-centralized-layout-energy/.../publish/点位.kml` |
| Geospatial | `.shp` (+`.dbf`/`.prj`/`.shx`/`.cpg`) | 10 sets (50 files) | 0.12% | 45,566 | 0.00% | `.shp`: 388 | `.shp`: 856 | `.shp`: 5,575 | `.shp`: 8,092 | `kangping/2026-10-13-kp-land-parcel-12pt/step-00-raw/用地预审范围_12点_track.shp` |
| Geospatial | `.tif` | 1 | 0.00% | 64,962 | 0.00% | 64,962 | 64,962 | 64,962 | 64,962 | `_misc/2026-03-29-rsf-experiment/step1-convert/output.tif` |
| Geospatial | `.geojson`/`.kmz`/`.tiff` | 0 | 0.00% | 0 | 0.00% | — | — | — | — | — |
| Wind-specific | `.rsf` | 1 | 0.00% | 7,483,152 | 0.02% | 7,483,152 | 7,483,152 | 7,483,152 | 7,483,152 | `_misc/2026-03-29-rsf-experiment/input/怀特-初步设计_map_S1_Mapping(1)_powerdensity.rsf` |
| Wind-specific | `.wtg` | 1 | 0.00% | 3,525 | 0.00% | 3,525 | 3,525 | 3,525 | 3,525 | `dingyuan/2026-11-24-hourly-ppu/axis-1-main/step-00-raw/source/WD6.25-220-125-CP0.42.wtg` |
| Wind-specific | `.wrg` / `.wtm` / `.nc` | 0 | 0.00% | 0 | 0.00% | — | — | — | — | — |
| Config / Structured | `.toml` | 12,501 | 31.14% | 19,856,387 | 0.07% | 67 | 1,249 | 2,270 | 7,551 | `kangping/2026-11-30-kp-land-risk-hybrid-v523/axis-2-regional-wind-discount/step-01-generation-package/outputs/configs/P05_CWT85.toml` |
| Config / Structured | `.json` | 1,237 | 3.08% | 11,194,467 | 0.04% | 85 | 2,581 | 17,492 | 2,710,337 | `toubiaobaojia/.../tokenizer.json` (non-model max: `212,394 B` in `step-00-raw`) |
| Config / Structured | `.jsonl` | 5 | 0.01% | 12,603,689 | 0.04% | 10,340 | 3,825,115 | 3,825,115 | 3,825,115 | `toubiaobaojia/2026-11-22-price-library-meeting-asr/axis-1-main/step-01-evidence-index/outputs/evidence-index.jsonl` |
| Config / Structured | `.yaml` | 101 | 0.25% | 1,491,731 | 0.00% | 43 | 1,298 | 109,062 | 191,755 | `kangping/2026-09-06-kangping-lineups-ppu-pipeline/workdir-dag.yaml` |
| Config / Structured | `.log` | 560 | 1.40% | 7,452,918 | 0.02% | 292 | 1,426 | 33,778 | 37,171 | `kangping/2026-10-06-kp-h150-d13-rediscount/step-04-pipeline-configs/outputs/validate-N22_183.48_GW-8.34-221.log` |
| Python / Pickle / Env | `.pkl` | 115 | 0.29% | 62,115,725 | 0.21% | 716 | 128,828 | 960,909 | 960,909 | `hydrosim/2026-12-01-kangping-soc-alpha/.../hourly_A.pkl` |
| Python / Pickle / Env | `.py` / `.ps1` | 2,057 | 5.12% | 27,719,471 | 0.09% | 0 | — | — | 696,491 | Mostly `.venv/Lib/site-packages/`; `verify.py` / compute scripts |
| Runtime / Model | `.bin`, `.dll`, `.pyd`, `.pyc`, `.pyi`, `.onnx`, `.exe`, etc. | ~1,419 | ~3.53% | ~1,861,680,000 | ~6.18% | — | — | — | 1,617,884,929 | `toubiaobaojia/2026-11-22-price-library-meeting-asr/{model/,.venv/}` |

### 1.3 Delivery / Publish / Report / Map Subset vs. Raw Inputs vs. Compute Steps

Partitioning all `40,142` files by path segments:

- **Delivery / Publish / Reports / Maps (`deliveries/`, `publish/`, `publications/`, `reports/`, `maps/`): `1,249` files, `823,349,044 B` (`785.21 MiB`)**:
  - `.xlsx`: `813` files, `451,772,396 B` (`p50 = 540,063 B`, `p95 = 911,641 B`, `max = 7,863,134 B`)
  - `.7z`: `10` files, `167,917,820 B` (`p50 = 6,966,336 B`, `max = 36,565,933 B`)
  - `.zip`: `12` files, `101,959,650 B` (`p50 = 9,061,951 B`, `max = 9,063,182 B`)
  - `.txt`: `18` files, `62,446,340 B` (`p50 = 5,203,721 B`)
  - `.csv`: `41` files, `14,279,147 B` (`p50 = 8,635 B`, `p95 = 1,828,293 B`, `max = 2,746,709 B`)
  - `.kml`: `16` files, `11,347,820 B` (`p50 = 15,710 B`, `p95 = 2,247,210 B`)
  - `.docx`: `60` files, `9,916,353 B` (`p50 = 16,083 B`, `p95 = 885,549 B`, `max = 4,083,723 B`)
  - `.parquet`: `10` files, `1,241,008 B` (`p50 = 67,975 B`, `max = 691,380 B`)
  - `.md`: `165` files, `1,082,878 B` (`p50 = 4,511 B`, `max = 25,929 B`)
  - `.png`: `9` files, `879,499 B` (`p50 = 79,870 B`, `max = 131,552 B`)
  - `.json`: `61` files, `366,891 B` (`p50 = 2,670 B`, `max = 47,732 B`)
  - `.py`: `10`, `.yaml`: `14`, `.shp`/`.dbf`/`.prj`/`.shx`/`.cpg`: `2` sets (`10` files).
- **Raw steps (`step-00*` / `raw/`): `5,775` files, `8,737,088,738 B` (`8.137 GiB`)** — dominated by Meteodyn/ERA5 `.txt` (`1,523` files, `7.69 GB`) and `.parquet` (`1,375` files, `691 MB`), plus `alpha-preview.html` (`97.19 MB` in `step-00-compare-dispatch`).
- **Other compute steps: `33,118` files, `20,559,121,665 B` (`19.147 GiB`)** — dominated by `.txt` (`4,269` files, `10.32 GB`), `.parquet` (`10,750` files, `7.26 GB`), `.xlsx` (`980` files, `539 MB`), `.html` (`68` files, `56.75 MB`, max `10,125,974 B` in `songyuan/2026-11-17-centralized-layout-energy/axis-1-main/step-04-revised-tech-economic-delivery/outputs/qa-发电量复算与厂家对比.html`), and `.png` (`254` files, `40.08 MB`, max `4,679,463 B`).

### 1.4 Real-World Encoding, Payload & Filename Quirks Observed on Disk

1. **UTF-8-SIG BOM ubiquity (`csv` and `txt`):**
   - `.csv` (`n = 719`): `212` (`29.5%`) carry a UTF-8-SIG BOM (`\xef\xbb\xbf`), `507` (`70.5%`) are plain UTF-8; `0` GBK/GB18030-only CSVs observed; `470` CRLF vs. `249` LF; `719 / 719` comma-delimited. BOM examples include `daan/2026-08-12-daan-merra2-repyear-ppu/step-00-raw-data/DaanVNorth1MERRA2_LAT_45137947_LON_123484419.csv` (`23.32 MB`) and `kangping/2026-08-10-kangping-primary-source/step-13-price-data/outputs/liaoning-prices.csv` (`8.19 MB`).
   - `.txt` (`n = 5,810`): `5,741` (`98.8%`) carry a UTF-8-SIG BOM (`\xef\xbb\xbf`), `69` are plain UTF-8; `5,760` CRLF vs. `48` LF (2 are 0-byte). Meteodyn `CompleteElementTimeSeries` files (`~5.20 MB` each, `3,532` files `>= 100 KB`, `2,278` files `< 100 KB`) use UTF-8-SIG + CRLF + 5-line preamble + Chinese 9-column header.
   - **Preview implication:** Naive JS CSV/text header checks or column-name matching against `"timestamp"` fail if the leading `\uFEFF` BOM is not stripped before parsing.
2. **Path lengths exceeding Windows `MAX_PATH` (`260` chars):**
   - `2,274` files have absolute paths `>= 200` chars; `420` are `>= 240` chars; **`49` are `>= 260` chars**, reaching **`353` chars** (`kangping/2026-11-30-kp-land-risk-hybrid-v523/axis-2-regional-wind-discount/step-01-generation-package/imported/.../N18_153_CWT-8.5-220.parquet`) and **`352` chars** (`kangping/2026-11-27-green-direct-0819-replay/publications/.../*.txt`).
   - **Preview implication:** Any local HTTP server or Python/Bun file reader on Windows that opens arbitrary workdir paths without `\\?\` long-path handling or shallow store paths (`<case>/store/<slug>-<short8>/`, settled in [ticket 03](../issues/03-package-model-and-identity.md)) hits `ENOENT`/`OSError`.
3. **Chinese & URL-sensitive filenames:**
   - `6,975` files (`17.4%`) have non-ASCII (Chinese) filenames (e.g., `点位.kml`, `送发电提资包.zip`, `fig-3-1-6-1-机位布置.png`, `qa-发电量复算与厂家对比.html`).
   - `114` files (`0.3%`) contain `#`, `%`, `+`, `(`, `)`, `&`, or `?` (most commonly `+` in mixed-capacity turbine names like `EN-8.5+7.5.parquet`, `B-CWT-8.5x10+7.5x2-100mwh.parquet`, and parentheses `(1)` in `综合数据报表_... (1).xlsx`). `9` files contain spaces (`Pasted image 20260901112212.png`, etc.).
   - **Preview implication:** Preview asset URLs must strictly use `encodeURIComponent` per path segment (or pass path in query/JSON body) so `+`, `#`, `%`, spaces, and UTF-8 Chinese characters do not break route matching or query parsing.
4. **Oversized single-file HTML dumps & PNGs:**
   - `hydrosim/2026-12-01-kangping-soc-alpha/axis-1-main/step-00-compare-dispatch/alpha-preview.html` is **`97,189,224 B` (`92.69 MiB`)** and consists of an XLSX-converted multi-sheet HTML `<table>` (`<title>kangping-alpha-h14500-soc50.xlsx</title>`) with inline `<script>` sticky-header DOM measurement at the tail.
   - `songyuan/2026-11-17-centralized-layout-energy/.../qa-发电量复算与厂家对比.html` is **`10,125,974 B` (`9.66 MiB`)** of the same XLSX-to-HTML pattern.
   - Largest `.png` files are `4,679,463 B` (`4.46 MiB`, `fig-3-1-6-1-机位布置.png`) and `4,185,754 B` (`3.99 MiB`, `100mw-三方案合并图.png`).
5. **Wind-specific formats observed:**
   - `.wtg` (`1` file, `3,525 B`): XML (`<WindTurbineGenerator FormatVersion="1.01" ...>`).
   - `.rsf` (`1` file, `7,483,152 B`): fixed-width ASCII WAsP resource grid (`怀特-初步设计_map_S1_Mapping(1)_powerdensity.rsf`).

---

## Part 2: Parquet Metadata & Domain-Specific Payload Inspection

### 2.1 Inventory Across `workdirs/` and `jz-toolshed/`

All `12,135` `.parquet` files in `workdirs/` and `75` `.parquet` files in `jz-toolshed/` (`12,210` total) were inspected by reading **only** Parquet footers (`pyarrow.parquet.ParquetFile`: `metadata`, `schema_arrow`) with `0` read errors.

| Metric | `workdirs/` (`n = 12,135`) | `jz-toolshed/` (`n = 75`) |
|---|---:|---:|
| **Size range** | `4,426 B` to `12,713,000 B` (`p50 = 557,683 B`, `p95 = 934,305 B`) | `2,033 B` to `364,860 B` (`p50` sub-MB) |
| **Compression codecs** | `ZSTD`: `12,108` (`99.78%`), `SNAPPY`: `27` (`0.22%`) | `ZSTD`: `71`, `SNAPPY`: `4` |
| **Writers (`created_by`)** | `Polars`: `11,860`, `parquet-cpp-arrow 23.0.1`: `152`, `24.0.0`: `121`, `DuckDB v1.5.0`: `2` | `Polars`: `64`, `parquet-cpp-arrow 23.0.1`: `9`, `21.0.0`: `2` |
| **Row groups** | `1`: `12,104` (`99.74%`), `6`: `20`, `5`: `11` | `1`: `75` (`100%`) |
| **Max rows / cols** | `683,280` rows (`farm.parquet`); `48` cols (`north_s7.parquet`) | `52,560` rows; `10` cols (`meteodyn_export.parquet`) |
| **Max footer (`serialized_size`)** | `13,187 B` (`CWT-8.5-220-mean-6.9.parquet`) | `4,095 B` (`SI-10-230_1.212.parquet`) |
| **Distinct schemas** | `48` | `14` |

Recurring domain schemas in `workdirs/`:
- **10-min / hourly wind timeseries (`5,355` + `2,303` + `1,625` + `1,014` + `354` = `10,651` files):** `timestamp[us]`, `wind_speed_ms`, `wind_direction_deg`, `ambient_turbulence_intensity`, `power_kw`, `ppu` / `discounted_ppu_kw` (`52,560` 10-min rows or `8,760` hourly rows; `683,280` rows in multi-turbine stacked `farm.parquet`).
- **Turbine power curve profiles (`252` files):** `4` columns (`wind_speed_ms`, `power_kw`, `ct`, `cp`), `~16–45` rows.
- **Meteodyn site exports (`131` files):** `48` columns (`turbine_type`, `x_m`, `y_m`, `longitude`, `latitude`, `weibull_a_m_per_s`, `annual_generation_mwh_per_year`, ...).
- **SOC / H2 dispatch simulations (`335` + `203` + `84` + `78` + `30` = `730` files):** `timestamp[us]`, `windfarm_ppu`, `chem_load_kwh`, `charge_soc_mwh`, `soc_mwh`, `grid_import_mwh`, etc.

### 2.2 Critical Finding: File-Level `key_value_metadata` vs. `ARROW:schema`

Testing both `pf.metadata.metadata` (Thrift `FileMetaData.key_value_metadata`) and `pf.schema_arrow.metadata` across all `12,210` files revealed a decisive split:

| Embedded Metadata Keyset | `workdirs/` Count | `jz-toolshed/` Count | Value Encoding | Present in `ARROW:schema`? | Primary Writer Source (`jz-toolshed`) |
|---|---:|---:|---|---|---|
| None (`ARROW:schema` only, or empty DuckDB `()`) | 9,226 (`9,224` + `2` DuckDB) | 52 | — | — | Polars / DuckDB default write |
| `turbine_profile.metadata` | 252 | 9 | **JSON** (`172–1,293 B`) | **Yes** (both) | `tools/turbine-profile-cli/src/turbine_profile_cli/shared/infrastructure/parquet_writer.py:52,86-98` (`table.replace_schema_metadata` + `pq.write_table`, enforced by `schemas/SPEC.md:271`) |
| `source_txt`, `source_txt_sha256` | 1,613 | 3 | Plain UTF-8 strings | **No** (`FileMetaData` only) | `tools/ppu-pipeline/src/ppu_pipeline/convert/parquet_writer.py:21-23,82-91` (`df.write_parquet(..., metadata=...)`; read via `pq.ParquetFile(...).metadata.metadata` at lines `106-123`) |
| `gpkg_reference`, `position_x`, `position_y`, `source_txt`, `turbine_name` | 1,014 | 10 | Plain UTF-8 strings | **No** (`FileMetaData` only) | `tools/windfarm-ppu/src/windfarm_ppu/preparation/infrastructure/timeseries_parquet_writer.py:75-86` (`df.write_parquet(..., metadata=...)`) |
| `pandas` | 18 | 0 | **JSON** (`1,248–1,890 B`) | **Yes** (both) | `pandas.DataFrame.to_parquet` |
| `legacy_baseline` | 12 | 0 | Plain UTF-8 string (`129–130 B`) | **No** (`FileMetaData` only) | Custom script in `kangping/2026-09-06-kangping-lineups-ppu-pipeline/step-05-legacy-equivalence` |
| `turbine_name` (only) | 0 | 1 | Plain UTF-8 string | **No** (`FileMetaData` only) | Test fixture |
| **YAML-formatted metadata** | **0** | **0** | — | — | None in `jz-toolshed` or `workdirs/` |

Additional writer pattern in `jz-toolshed` (not yet seen in `workdirs/`):
- `tools/windfarm-ppu/src/windfarm_ppu/repositories/timeseries_repository.py:50-52,145-160,313-324`: embeds `windfarm_ppu.metadata.*` and `windfarm_ppu.version` in Arrow schema metadata (`arrow_table.schema.with_metadata(...)` + `pq.write_table`).
- `tools/meteodyn-wt-xlsx-load/src/meteodyn_wt_xlsx_load/infrastructure/exporter.py:37-59`: embeds `processed_at`, `row_count`, `schema_version`, `tool` via Polars `pyarrow_options={"write_metadata": True, "metadata": ...}`.

Concrete `turbine_profile.metadata` JSON example (`daan/2026-08-12-daan-merra2-repyear-ppu/step-02-ppu-calculation/input/profiles/GWH-10-230_140m.parquet`, `1,121 B`):

```json
{
  "schema_structure_hash": "c51d02e40ead4c8f",
  "turbine": {
    "turbine_id": "027979c1-3bfe-4382-ac0e-65245b198a40",
    "manufacturer_name": "GW",
    "model_name": "unknown",
    "rated_power_kw": 10000.0,
    "blade_diameter_m": 230.0
  },
  "profile": {
    "profile_id": "9e7e1c27-61a8-435e-a168-8e75fa8cd0f2",
    "air_density_kg_m3": 1.228835,
    "max_cp": 0.37593783243449563
  },
  "num_data_rows": 44,
  "wind_speed_min_ms": 2.5,
  "wind_speed_max_ms": 24.0,
  "extracted_from": { "type": "parquet-file", "path": "...\\turbine_hub.db", "parent_metadata_hash": "fabc2fdc871c1f5a" },
  "transformations": [{ "type": "air-density-correction", "parameters": { "source_density_kg_m3": 1.21, "target_density_kg_m3": 1.228835, "applied": true } }],
  "data_hash": "7aff0727e49cd563"
}
```

### 2.3 Parquet Preview Requirements Derived from Evidence

1. **Read Thrift `FileMetaData.key_value_metadata` (not only Arrow schema metadata):** Otherwise `2,639` files (`source_txt`, `source_txt_sha256`, `gpkg_reference`, `position_x`/`y`, `legacy_baseline`) appear metadata-empty.
2. **Surface four sections from footer/first slice without full-file decode:**
   - **File summary:** file size, `num_rows`, `num_columns`, `num_row_groups`, compression codecs (`ZSTD` accounts for `99.78%` of `workdirs/` Parquets), `created_by`.
   - **Schema table:** column names (including Chinese headers like `结算时点`, `厂用电_kWh`, nested `struct`/`list` in `jz-toolshed` fixtures) and physical/logical Arrow types.
   - **Key-value metadata inspector:** pretty-print JSON values (`turbine_profile.metadata`, `pandas`), render plain strings (`source_txt_sha256`, etc.), hide or collapse raw binary/verbose `ARROW:schema` and `pandas` index blobs behind an expander, and support YAML formatting gracefully if future tools add YAML footer values.
   - **Bounded data preview:** paginated head/tail rows (e.g., first `50–100` rows) plus column min/max/null-count from row-group statistics when populated.

---

## Part 3: Geospatial & Map Preview Feasibility (KML / GPKG / SHP + Optional Tianditu)

### 3.1 Empirical Geospatial & CRS Census (`workdirs/`)

| Format | Count | Size Range | Observed Geometry & Attributes | Observed CRS |
|---|---:|---|---|---|
| `.gpkg` | 128 | `98,304 B` – `299,008 B` | `1` to `11` layers per file (`turbines.gpkg` has `N12`–`N22`; others have `primary`/`backup`/`boundary`/`death`/`keep`/`drop`). Mostly `POINT` (`10`–`160` rows); `3` files add `MULTIPOLYGON` `boundary` (`3` rows). | **100% projected CGCS2000 3-degree Gauss-Kruger:** `EPSG:4529` (zone 41, Kangping/Songyuan/Daan `step-04`), `EPSG:4524` (zone 36, `_misc`), `EPSG:4541` (CM 96E, Daan `step-02`). **Zero `EPSG:4326` GPKGs.** |
| `.kml` | 18 | `2,305 B` – `2,247,210 B` | `18` to `558` `<Placemark>` `<Point>` features, `2`–`6` `<Folder>`s, `<Style>`, `<ExtendedData>`, `<Schema>`, UTF-8 with Chinese names/labels. `0` `<NetworkLink>`, `0` `<GroundOverlay>`, `0` `<ScreenOverlay>`. | Implicit WGS84 (`EPSG:4326` lon/lat per KML spec). |
| `.shp` | 10 sets | `388 B` – `8,092 B` (`.shp`) | Wind turbine points (`点位.shp`, `正选-10pts.shp`) and land parcel polygons/lines (`用地预审范围_12点_track.shp`, `风机基础.shp`, `检修道路.shp`, `箱变.shp`). | **100% CGCS2000 3-degree Gauss-Kruger:** `.prj` WKT `CGCS2000_3_Degree_GK_CM_123E` / `CGCS2000_3_Degree_GK_Zone_41` (`EPSG:4529`). |
| `.geojson` / `.kmz` | 0 / 0 | — | None currently in `workdirs/`. | — |
| `.rsf` / `.tif` / `.wtg` | 1 / 1 / 1 | `7.48 MB` / `64.96 KB` / `3.53 KB` | Fixed-width ASCII resource grid (`.rsf`), GeoTIFF raster (`.tif`), XML turbine curve (`.wtg`). | `.rsf` coordinates in projected meters (`36412638.0, 2406607.0`). |

> **Read-only SQLite pitfall observed on `.gpkg`:** Opening WAL-mode `.gpkg` files in Python via `sqlite3.connect("file:...?mode=ro", uri=True)` still caused SQLite to materialize `-shm` (`32,768 B`) and `-wal` (`0 B`) sidecar files on disk (e.g., `_misc/2025-03-29-convert-gpkg-layers-to-multiple-csvs/input/wts.gpkg-{shm,wal}`). Read-only GPKG inspection against an immutable store or read-only directory must include `immutable=1` in the SQLite URI (or inspect a read-only copy) to guarantee zero directory writes.

### 3.2 Web Map Library Comparison: Leaflet vs. MapLibre GL JS

| Dimension | Leaflet | MapLibre GL JS |
|---|---|---|
| **Gzipped bundle** | `~41 KB` (`~143 KB` min); zero external deps | `~296 KB` (`~1.1 MB` min); WebGL engine |
| **Rendering engine** | DOM / SVG / optional HTML5 `<canvas>` | WebGL GPU-accelerated |
| **XYZ / WMTS raster tiles** | Native `L.tileLayer(url, { subdomains: '01234567', maxZoom: 18 })` | Native raster `source` (`type: "raster"`, `tiles: [...]`, `tileSize: 256`) |
| **GeoJSON capacity** | Smooth up to a few thousand features (matches `workdirs/` max `558` KML placemarks / `186` GPKG features); degrades at tens of thousands without Canvas/clustering | Higher GPU vector throughput; still parses GeoJSON JSON on main thread before upload |
| **CRS / projection handling** | Modular (`EPSG:3857` default, `EPSG:4326`, custom `L.CRS` via `proj4leaflet`), **but** Tianditu `_w` web tiles are `EPSG:3857`, so projected CGCS2000 (`EPSG:4524`–`4549`) overlays still require reprojection to WGS84 (`EPSG:4326`) unless using non-Mercator basemaps | Strictly `EPSG:3857` canvas; all vector layers (`GeoJSONSource`) must be supplied in `EPSG:4326` |

### 3.3 Vector Format Handling: Client-Side JS vs. Thin Server / Handoff

- **KML (`.kml`):** `@tmcw/togeojson` is dependency-free, ESM, tree-shakeable (a few dozen KB gzipped), and parses browser `DOMParser` XML documents synchronously into standard GeoJSON (`ExtendedData` properties preserved; `kmlGen` generator available for large KMLs). **Limitations:** no `<NetworkLink>` (synchronous I/O-free design) and no `.kmz` unzipping (requires `fflate`/`jszip` pre-step); `<GroundOverlay>` outputs a polygon tagged `"@geometry-type": "groundoverlay"` requiring custom image-overlay mapping. In `workdirs/`, `0 / 18` KMLs use `<NetworkLink>` or `<GroundOverlay>`.
- **GPKG (`.gpkg`) & SHP (`.shp`):**
  - *Client-side WASM (`@ngageoint/geopackage` + `sql.js`):* Bundles `~1.2–2 MB` (`sql-wasm.wasm` asset copying/path config), loads the **entire** SQLite file into JS `Uint8Array` RAM, and still requires `proj4js` (`~30–35 KB` gzipped, `~90–100 KB` min) with registered CGCS2000 definitions (e.g., `EPSG:4529`: `+proj=tmerc +lat_0=0 +lon_0=123 +k=1 +x_0=41500000 +y_0=0 +ellps=CGCS2000 +units=m +no_defs`) to transform every feature from CGCS2000 GK meters to WGS84.
  - *Thin local HTTP endpoint (Python `sqlite3`/`pyogrio`/`pyproj` or Bun + `proj4`):* Directly reads `gpkg_contents` / `gpkg_geometry_columns` / `gpkg_spatial_ref_sys` (`immutable=1`), reprojects CGCS2000 GK → `EPSG:4326`, returns compact WGS84 GeoJSON (capped at e.g. `5,000` features) in milliseconds with zero WASM payload in the browser.
  - *Out-of-scope / handoff formats:* `.rsf` (`7.48 MB` grid), `.tif`, and multi-layer styled GIS projects can either show metadata + bounding box / extent summary or hand off to QGIS (`workdir-map-to-qgis` / `qgis-map-render`), avoiding reimplementing a desktop GIS in the Viewer.

### 3.4 Tianditu WMTS/XYZ Basemap & `TIANDITU_API_KEY` Behavior

- **Environment check (read-only boolean only):** `TIANDITU_API_KEY`, `TIANDITU_KEY`, `TIANDITU_TK`, `TDT_API_KEY`, and `TDT_TK` are all **`NOT_SET`** in the current environment (no outbound HTTP requests were made).
- **Existing skill precedent (`qgis-map-render`):** `SKILL.md:40`, `references/qgis-pitfalls.md:30-36`, and `scripts/render_grouped_map.py:68-70,160-171` avoid hardcoding or storing tokens because *"Tianditu XYZ URIs embed the user's `tk` token"* and tokens rotate; `render_grouped_map.py` reuses live QGIS layers `"天地图-影像注记"` (`cia_w`) over `"天地图-影像地图"` (`img_w`).
- **Official Tianditu Web Mercator (`EPSG:3857`, zoom `0–18`) endpoints:**
  - XYZ (`DataServer`): `https://t{0..7}.tianditu.gov.cn/DataServer?T={img_w|cia_w|vec_w|cva_w}&x={x}&y={y}&l={z}&tk=<TK>`
  - OGC WMTS: `https://t{0..7}.tianditu.gov.cn/{img_w|cia_w|vec_w|cva_w}/wmts?tk=<TK>`
  - Paired overlay requirement: imagery requires `img_w` + `cia_w` (labels); vector map requires `vec_w` + `cva_w`.
- **Operational constraints & graceful no-key fallback:**
  1. **Referer / domain whitelist (`403` / `418`):** Browser-side Tianditu keys bind to a console domain whitelist and inspect the HTTP `Referer` header (`<meta name="referrer" content="no-referrer">` triggers `403`; `localhost`/`127.0.0.1` must be whitelisted or key whitelist left empty); missing/invalid `tk` or scraper-like headers trigger `403`/`418`; overseas/blocked networks fail tile fetches.
  2. **Graceful fallback when `TIANDITU_API_KEY` is unset or tiles fail (`403`/`418`/offline):** The vector layer (`GeoJSON` from KML/GPKG) renders cleanly on a blank/graticule coordinate canvas (auto-fit to feature bounding box with coordinate/CRS readout and layer/attribute inspector) plus a non-blocking banner explaining that basemap tiles are disabled because `TIANDITU_API_KEY` is unconfigured or tile requests returned an error — **never** failing the vector geometry preview itself.

---

## Part 4: Non-Blocking & Fault-Isolated Preview Architecture

### 4.1 Concurrency, Cancellation & Isolation Primitives (MDN / WHATWG Primary Docs)

Because Star-Map / Timeline navigation must remain instant even if a selected node references a `97.19 MB` HTML dump, a `23.32 MB` CSV, a `12.71 MB` Parquet, or a corrupt binary:

1. **Request cancellation (`AbortController` + `AbortSignal.timeout()` + `AbortSignal.any()`):**
   - When the user clicks a different Star-Map node or Timeline entry, abort the prior preview's `AbortController` immediately (`controller.abort("selection-changed")`), combine it with a hard timeout via `AbortSignal.any([selectionController.signal, AbortSignal.timeout(ms)])`, and check a monotonic `requestGen` token before committing DOM/canvas updates so late async completions never overwrite the newer selection.
2. **Off-main-thread parsing + watchdog termination (`Worker.terminate()`):**
   - Heavy client-side parsing (CSV via `PapaParse` `worker: true` + `preview: N` + `parser.abort()`, KML XML→GeoJSON, Parquet via `hyparquet`, JSON/YAML formatting) runs inside a dedicated Web Worker.
   - If a malformed file causes CPU spin beyond timeout or selection changes mid-parse, **`Worker.terminate()`** immediately kills the worker thread without waiting for JS event-loop cooperation.
3. **HTTP `206 Partial Content` (`Range` header) for footers & heads:**
   - Serving local files with `Accept-Ranges: bytes` + `206 Partial Content` enables:
     - `hyparquet` (`asyncBufferFromUrl` + `parquetMetadataAsync`) to read the Parquet footer (`~1–13 KB` in `workdirs/`) and only the first row group / requested slice without transferring `12.71 MB` over HTTP.
     - Text/log/CSV/YAML previews to fetch only the leading `64–256 KB` prefix (`Range: bytes=0-65535`) instead of transferring `18.21 MB` Meteodyn TXTs or `23.32 MB` CSVs.
4. **DOM & script isolation (`<iframe sandbox>`):**
   - HTML verification reports (and `.svg` if ever introduced) render inside `<iframe sandbox="allow-scripts">` (omitting `allow-same-origin` so embedded report scripts cannot read host viewer state/APIs or mutate host DOM), gated by a pre-mount byte-size check (`Content-Length` / `HEAD`) so `97.19 MB` `alpha-preview.html` is **refused inline** with a metadata card + "Open in Browser / Explorer" action rather than crashing the renderer tab.
5. **Per-pane error boundaries & explicit fallback:**
   - Every preview pane catches decode/network/abort errors locally (distinguishing silent `AbortError` on rapid switching from corrupted/unsupported file states), never propagating exceptions to the Star-Map / Timeline shell.

### 4.2 Hard Cap Matrix Grounded in `workdirs/` Percentiles

| Format | Observed `workdirs/` Sizes (`p50` / `p95` / `max`) | Safe Inline Cap / Strategy (Illustrative Thresholds) | Fallback on Exceed / Error |
|---|---|---|---|
| **Markdown / YAML / TOML / JSON / Log** | `p50`: `1.2–2.6 KB`; `p95`: `14.5–33.8 KB`; `max`: `2.71 MB` (`.json`), `1.92 MB` (`.md`) | Fetch first `256 KB` (`Range`) or full if `<= 512 KB`; strip UTF-8-SIG BOM | Show head slice + `"Truncated at 256 KB — Open in Editor/Explorer"` |
| **CSV / Meteodyn TXT** | `.csv`: `28 KB` / `2.74 MB` / `23.32 MB`; `.txt`: `5.20 MB` / `5.20 MB` / `18.21 MB` | Read first `256 KB` (`Range`), strip `\xef\xbb\xbf`, parse first `100` rows in Worker (`PapaParse` `preview: 100`) | Show table/text head + row-count/size notice + `"Open in Explorer"` |
| **Parquet** | `558 KB` / `934 KB` / `12.71 MB`; footer `<= 13.2 KB` | Always read footer (`FileMetaData.key_value_metadata` + schema) via Range/slice; read first `100` rows (cap columns at e.g. `50` or paginate) | Show schema + JSON/string metadata even if row decode fails or exceeds cap |
| **HTML Reports** | `388 KB` / `1.51 MB` / `97.19 MB` (`.xlsx` table dump) | `HEAD` / stat size check; render in `<iframe sandbox>` if `<= 5–10 MB` | Above cap (e.g., `10.13 MB`, `97.19 MB`): block inline mount; offer `"Open in Browser / Explorer"` |
| **PNG Images** | `122 KB` / `328 KB` / `4.68 MB` | Native `<img>` with `decoding="async"`, abortable blob/URL swap; warn/confirm if `> 10 MB` | Broken image icon + `"Open in Explorer"` |
| **KML / GeoJSON** | `.kml`: `14 KB` / `2.25 MB` / `2.25 MB` (`558` pts) | Parse in Worker if `<= 5 MB` and `<= 5,000` features; reproject/fit bounds | Summary metadata + `"Open in QGIS / Explorer"` |
| **GPKG / SHP** | `.gpkg`: `98 KB` / `180 KB` / `299 KB` (`<= 11` layers) | Server slice → WGS84 GeoJSON (`<= 5,000` features) or Client WASM only if `< 10 MB` | Layer/SRS table + `"Open in QGIS / Explorer"` |
| **PDF** | `3.64 MB` / `11.27 MB` / `15.26 MB` | Native `<iframe src>` (0 KB JS bundle) if `<= 25 MB`, or `pdfjs-dist` Worker (`~300–450 KB+` gz) if custom UI needed | `"Open in System PDF Viewer"` |
| **XLSX / DOCX / 7z / ZIP / RSF / PKL** | `.xlsx`: `597 KB`–`8.32 MB`; `.docx`: `17 KB`–`16.46 MB`; `.7z`: up to `36.57 MB` | Do **not** parse `8 MB` XLSX (`~100+ MB` JS heap via SheetJS `~300–400 KB` gz) on main thread; show archive/sheet listing via thin server endpoint or metadata card + `"Open in Explorer"` | Explicit `"Download / Open in Explorer"` button |

### 4.3 Client-Only Browser Libraries vs. Thin Local Read-Only HTTP Helper

*Consistent with [ticket 08](../issues/08-visualization-and-governance-handoff.md) owning the final Viewer stack decision, both implementation paths are compared factually:*

| Format / Task | Pure Browser / Static-Bundle Path | Thin Local Read-Only HTTP Helper (Python / Bun) |
|---|---|---|
| **Bundle & asset footprint** | `hyparquet` (`~10 KB` gz core) + `hyparquet-compressors` (WASM ZSTD/etc.); or `parquet-wasm` (`~456 KB–1.2 MB` br); `PapaParse` (`worker: true`); `@tmcw/togeojson`; `Leaflet` (`~41 KB` gz) or `MapLibre` (`~296 KB` gz); `proj4js` (`~30–35 KB` gz); `sql.js` (`~1.2–2 MB` WASM) for `.gpkg`; SheetJS (`~300–400 KB` gz) for `.xlsx`. | Browser needs only UI + `Leaflet`/`MapLibre` + `togeojson` (optional). Server uses existing Python (`pyarrow`, `sqlite3` `immutable=1`, `pyproj`, `openpyxl`, `zipfile`) or Bun to return bounded JSON slices / GeoJSON / Range bytes. |
| **Single-file HTML viability (`file://`)** | `fetch()` + HTTP `Range` + Web Workers + ESM imports are **blocked or restricted** under `file://` origin policies (`CORS` null origin), breaking `hyparquet` Range reads and `<iframe sandbox>`. Requires a local static HTTP server anyway (or full base64 inline, impossible for `28 GB` workdirs). | Local HTTP server (like `wayfinder-maps` `localhost:0` / `serve`) naturally supports `Range: bytes=...` (`206`), `encodeURIComponent` long-path `\\?\` resolution on Windows, and read-only slicing. |
| **Heavy formats (`.parquet` ZSTD, `.gpkg` CGCS2000, `.xlsx`, `.7z`/`.zip`)** | `.gpkg` via `sql.js` downloads whole SQLite DB into JS RAM and requires bundling `proj4` CGCS2000 zone definitions; `8 MB` `.xlsx` spikes JS heap `10–20×`; `.7z` cannot be read cheaply in JS. | Server reads Parquet footer + first 100 rows via `pyarrow`/`DuckDB`, reprojects `.gpkg`/`.shp` to WGS84 GeoJSON (`immutable=1`), lists `.xlsx` sheet names/head or `.zip` entries without sending multi-MB binaries to the browser. |
| **Security & fault isolation** | A malformed `.xlsx` or huge GeoJSON only crashes a Web Worker / browser tab if uncapped. | Server must run **strictly read-only** (no mutation endpoints, `immutable=1` on SQLite, path confinement to `<project>` root, per-request timeout + row/byte cap). |

---

## Part 5: Prior Workspace Viewer Lessons & Conventions

Primary-source audits across existing viewers in this workspace surface concrete UX patterns and past pitfalls:

1. **`workdir-workflow` retired `workdir-index` UI (`docs/adr/0005-live-frontend-retirement.md:1-32`, `.scratch/workdir-index/spec.md:1-127`, `.scratch/workdir-index/issues/04`–`12`):**
   - **Why it was retired (ADR-0005, 2026-11-02):** Maintaining a long-running `127.0.0.1:12721` Bun daemon, `bun:sqlite` `events.db` liveness store, SSE `/api/events/stream`, and server metadata mutation routes (`POST /meta`, `POST /reveal`, `POST /open`, CLI `POST /touch`) created a **second mutation path** and operational service dependency that violated the CLI+filesystem source-of-truth contract.
   - **UX evolution recorded in issues `10`–`12`:** The original per-step 5-column kanban was **removed** (`issue 12`, 2026-08-26) in favor of mtime-clustered deliverable batches (`BATCH_GAP_MS = 2h` in `src/core/derive.ts:83-263`), `?head=N` CSV head preview, and inline image previews; SSE reloads previously suffered duplicate legend DOM nodes until fixed with `replaceChildren()` (`issue 11`).
   - **Retained seams (`ADR-0005:11-17`):** `src/core/scanner.ts:1-92` and `src/core/derive.ts:83-263` were kept deliberately server-free so a future **generated-HTML overview** or read-only viewer can reuse filesystem scanning without reviving mutation daemons.
2. **`drone-pano-viewer` (`C:/Users/zhu_j/.agents/skills/drone-pano-viewer/`, `app/vite.config.ts`, `app/src/App.tsx`, `app/src/components/ReferenceOverlay.tsx`):**
   - **Path confinement & missing-file clarity (`vite.config.ts:65-97`):** Resolves `path.resolve(dir)` and blocks escape (`403`); distinguishes missing/broken links cleanly (`404`). Streams JPEG bytes with `fs.createReadStream(abs).pipe(res)` and `stream.on("error", () => res.destroy())` (lacks `Range` / `206` support).
   - **Degraded non-blocking metadata (`app/src/lib/metadata.ts:39-82`, `App.tsx:906-910`):** Client-side `exifr.parse` wraps errors in `try/catch` with a regex XMP fallback and surfaces a non-blocking `metaError` banner rather than aborting photo display.
   - **Cancellation & progressive rendering (`App.tsx:268-369`, `ReferenceOverlay.tsx:164-192,660-706`):** Every async `useEffect` carries a `cancelled` cleanup flag; large vector overlays (`>50,000` vertices) seed **hidden by default**, decimate geometry, and build progressively in `setTimeout(step, 0)` slices guarded by a monotonic `buildGen` counter so switching panoramas aborts stale GPU builds.
   - **Debounced watch & last-good cache (`vite.config.ts:208-213,253-411`):** Debounces file-watcher events (`300 ms`), retries once on transient parse error (`300 ms`), preserves last-good layer state with `status: "invalid"` on failure, and pre-computes `zlib.gzipSync` responses.
3. **`qgis-planning-map` layout editor (`C:/Users/zhu_j/.agents/skills/qgis-planning-map/`, `editor/server.py`, `editor/static/app.js`):**
   - **Read-only source isolation (`server.py:55-219`):** Source `--run-dir` stays strictly read-only while editor state lives in an isolated workspace dir.
   - **Synchronous whole-file caveat (`server.py:222-250`, `app.js:476-546`):** `_serve_file` reads entire files via `path.read_bytes()` with no `Range` support, and `app.js` has **no `AbortController`** (relying on `250–300 ms` `setTimeout` debouncing + explicit timer clearing on superseding actions). Suitable for small pre-rendered PNGs, unsafe for `97 MB` HTML or `23 MB` CSVs.
   - **Image preload error resilience (`app.js:510-530`):** `preloadImages()` tracks `onerror` per URL (`imgs[s] = null`) and resolves instead of rejecting `Promise.all`, preventing one missing stamp PNG from breaking the entire editor canvas.
4. **`rengwu/wayfinder-maps` (cross-referenced from [Research 02](wayfinder-maps-and-ppu-audit.md#part-1-rengwuwayfinder-maps-architecture--ux-patterns)):**
   - Zero-JS-build static assets + local HTTP server polling `/api/version` (`1500 ms`) with warm pinned relayout (`relayoutWarm`, `200` iters) and zoom-based label LOD (`<0.22` / `<0.42`).
   - **Asset serving gap (`wayfinder-maps-and-ppu-audit.md` §1.4.3):** `wayfinder-maps` parsed `assets:` frontmatter but omitted it from `/api/graph`, exposed no asset endpoint, and rendered relative file links as inert `<span class="xlink">` elements — directly showing what the v5 Viewer must add (an explicit read-only, range-capable, path-confined asset-serving or slice mechanism alongside non-blocking previewers).
