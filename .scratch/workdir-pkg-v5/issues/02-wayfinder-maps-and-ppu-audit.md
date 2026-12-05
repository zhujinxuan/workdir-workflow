# 02 — Audit wayfinder-maps visualization and real PPU workdir contracts

**Type:** research
**Status:** resolved
**Blocked by:** none
**Labels:** wayfinder:research, ready-for-agent
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.

AFK evidence ticket: agent-runnable, no human input required. Set `Status: claimed` before starting work.

Environment constraint: do NOT switch git branches or modify tracked repo files; write findings strictly under `../research/`.

## Question

What concrete visualization patterns from `rengwu/wayfinder-maps` and what real inputs, stages, outputs, and pain points from existing PPU workdirs should inform the v5 package schema, prototype, and viewer?

## What to establish

1. **`rengwu/wayfinder-maps` architecture & UX patterns** (inspect via web/repo sources):
   - How it parses declarative local files into a graph without a heavy persistent backend.
   - How it renders a star-map / dependency graph, handles frontier/status visual hierarchy, folds or filters secondary nodes, and serves or previews markdown/asset contents.
2. **Real PPU workdir & tool contract audit** (inspect primary sources on disk):
   - `C:/Users/zhu_j/workspace/jz-toolshed/tools/ppu-pipeline/ToolSpec.md` and `C:/Users/zhu_j/.agents/skills/jz-toolshed/references/ppu-workflow/SKILL.md` (inputs, TOML configs, validation checks, stage outputs, equivalence/audit artifacts).
   - Existing PPU workdirs in `C:/Users/zhu_j/workspace/workdirs/`:
     - `dingyuan/2026-11-24-hourly-ppu` (simple single-line PPU: `step-00` → `step-03`)
     - `tenggeli/2026-11-23-hourly-ppu-tiered-discount` (re-runs `r1` → `r2` on calibration)
     - `kangping/2026-11-30-kp-land-risk-hybrid-v523` (multi-variant cross-workdir reuse + ZIP delivery packaging)
   - Document exact file counts, sizes, repeated `imported_from` / fingerprint boilerplate, and where human-facing verification artifacts currently live or are missing.

## Scope and constraints

- Source-cite every claim (file paths, line numbers, URLs).
- Record factual evidence only — no design choices here (used by tickets 07 and 08).
- Findings file: `../research/wayfinder-maps-and-ppu-audit.md`.
- On resolution, append the summary under `## Answer`, set `Status: resolved`, and append a one-line gist + link to `../map.md`.

## Answer

Primary-source inspection of `rengwu/wayfinder-maps` (tree `c252110ee01e36f4e17e4c9b0c6fc8cd1beb7aa0`), `ppu-pipeline` specs, and three real PPU workdirs is recorded in [wayfinder-maps-and-ppu-audit.md](../research/wayfinder-maps-and-ppu-audit.md). Key established facts:

1. **`rengwu/wayfinder-maps` architecture & UX:** Pure Go `net/http` + `embed.FS` + optional WebView2/WKWebView (`serve`/`app`) with zero JS build step and no persistent backend beyond `recents.json`; re-reads `.plan/<effort>/{map.md,tickets/NN-*.md}` on `/api/version` 1500ms polls, derives ticket status from prose (`## Answer` / `## Ruled out` / `claimed_by`) using a fence-safe scanner, computes topological rank (`Effort.Layers()`) + seeded `mulberry32(1337)` 420-iteration rank-biased force layout (`relayoutWarm()` on updates), emphasizes `frontier`/`claimed` over `resolved`/`blocked`/`out_of_scope` on an HTML5 `<canvas>`, has no interactive node collapse/filter controls (relying on zoom label LOD and greedy vertical label nudging), and parses `assets:` frontmatter without exposing an asset endpoint or rendering non-ticket relative asset links.
2. **`ppu-pipeline` contract:** Supports 10-minute Meteodyn TXT conversion (`convert`), dry-run `validate`, and `calculate` with strict `extra=forbid` project + per-turbine TOMLs, 5 target-driven stage methods (`uniform`, `tiered`, `tiered_ramp`, `wind_discount`, `period_uniform`), `[0, ×1.05]` calibration boost cap, fail-fast density/capacity/`±10%` pairing checks, and recomputed `achieved_discount` in `stages/{id}.toml`. Real 8,760-hour workdirs (`dingyuan`, `tenggeli`) bypass the CLI via custom scripts, while `kangping` wraps `ppu-pipeline` in `build_regional_ppu.py` / `build_uniform_ppu.py`.
3. **Real PPU workdirs audit:**
   - `dingyuan/2026-11-24-hourly-ppu`: 51 files, `29,873,431 B` (75.5% raw `.txt`/`.wtg`), 4 steps (`depth = 4`), `typed_inputs` = 47.2% of `workdir-dag.yaml`, 0 `publications/`, 0 `deliveries/`.
   - `tenggeli/2026-11-23-hourly-ppu-tiered-discount`: 32 files, `7,887,303 B`; `r1 -> r2` re-copied the unchanged `1,828,293 B` `hourly_ppu.csv`, `manifest.json` `code_files` mixed scripts/docs/outputs, `publications/` consumed 57.8% of total bytes, and evidence paths reached 254 chars.
   - `kangping/2026-11-30-kp-land-risk-hybrid-v523`: 920 files, `351,904,279 B` (316 duplicate file copies = `138,856,567 B` / 39.5%), 5 axes / 11 steps / 8–9 layers deep across upstream workdirs, `workdir-dag.yaml` = `2,843 lines` (85.2% lineage/delivery boilerplate, `403` hashless `imported_from` entries), 27 paths `>= 245` chars (max 353 chars) forcing `\\?\` and `replay_inputs/` workarounds plus hardcoded `PINNED` SHA-256 dicts, and 9 copies (`77.78 MB`) of `送发电提资包.zip`.
   - **Verification gap:** All 17 steps across the 3 workdirs have `verify.py` + `README.md`, and `tenggeli`/`kangping` have JSON receipts, but all 3 workdirs have **0 `.html` and 0 `.png` human-facing verification reports**.
