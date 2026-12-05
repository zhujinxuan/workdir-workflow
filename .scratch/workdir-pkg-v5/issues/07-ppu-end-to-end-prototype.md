# 07 — Prototype PPU end-to-end walkthrough in v5 package model

**Type:** prototype
**Status:** resolved
**Blocked by:** 02, 03, 04, 05, 06
**Labels:** wayfinder:prototype, ready-for-human
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.

HITL prototype ticket: use `prototype` + `jz-toolshed` (`ppu-workflow`) against real project data to validate the settled design choices before locking the final spec. Set `Status: claimed` before starting work.

Blocked by [02 — Audit wayfinder-maps visualization and real PPU workdir contracts](02-wayfinder-maps-and-ppu-audit.md) and design tickets 03–06.

## Question

Does the proposed v5 model (`Draft -> Store Package -> Delivery Zone`) feel ergonomic, concise, and faithful across both simple single-case PPU and multi-variant cross-case PPU workflows?

## What to prototype and verify

Build a throwaway concrete walkthrough (manifest/spec examples + directory tree + simulated commands/outputs in a non-mutating scratch prototype) modeled on two real cases from ticket 02:

1. **Simple PPU (`dingyuan/2026-11-24-hourly-ppu` equivalent):**
   - `Source` (26 Meteodyn TXTs + 1 WTG) → `Build` (Hosted `ppu-pipeline` + Scripted Excel export, or Prep + Build) → `Verify` (HTML/PNG visual checks) → `<project>/deliveries/` Link + `dispatch.yaml`.
   - Test mid-way clarification vs. post-seal parameter revision (`--from` + `revised_from`), verifying depth stays `<= 4` layers.
2. **Multi-variant cross-case reuse (`kangping/2026-11-30-kp-land-risk-hybrid-v523` equivalent):**
   - Upstream N18 PPU package brought in via Closure Copy (eliminating `imported_from` boilerplate), shared across 3 parallel Build variants, compared in 1 multi-input `Verify` package, and linked cleanly into `kangping/deliveries/`.
3. **Ergonomics & friction audit:**
   - Measure total YAML/metadata lines authored vs. v4 (`dingyuan` 235 lines, `kangping` 2,843 lines).
   - Surface any awkward seams between Hosted `ppu-pipeline` commands, `jz-toolshed` `--project` pinning, and the Draft → Seal workflow for ticket 08 / final spec.

## Scope and constraints

- Read existing PPU inputs read-only; do NOT modify any existing frozen/v4 directories under `C:/Users/zhu_j/workspace/workdirs/`.
- On resolution, record prototype artifacts/links and findings under `## Answer`, set `Status: resolved`, and append a one-line gist + link to `../map.md`.

## Answer

Validated the settled `workdir-pkg-v5` architecture (`Draft -> Store Package -> Delivery Zone + Project Registry`) against both single-case (`dingyuan`) and multi-variant cross-case (`kangping`) PPU workflows using a self-contained pure-JS interactive logic prototype: [ppu-v5-walkthrough-prototype.html](../prototypes/ppu-v5-walkthrough-prototype.html) (all scenarios and guardrails verified via `bun` CLI without touching any existing files under `C:/Users/zhu_j/workspace/workdirs/`).

### 1. Verdict & v4 vs. v5 Ergonomics Audit

The v5 model feels concise, faithful, and eliminates v4's main failure modes (`imported_from` boilerplate, `MAX_PATH` breakage, redundant Store ZIPs, and linear step/axis chains):

| Metric | v4 Measured (Ticket 02) | v5 Prototype Measured | Delta |
|---|---:|---:|---|
| `dingyuan` authored YAML lines | 235 (`47.2%` `typed_inputs`) | **86** (incl. r2 revision, `Verify`, `delivery.yaml`) | **-63.4%**; zero per-file fingerprints |
| `kangping` authored YAML lines | 2,843 (`403` `imported_from` = `85.2%`) | **167** across all variants (`Input Slot` package refs) | **-94.1%** boilerplate |
| Max path length | `353` chars (`27` paths `>= 245`, `\\?\` hacks) | `dingyuan` **133** / `kangping` **144** chars | Safely under Win32 `MAX_PATH` & Excel `~218`-char limit |
| Store ZIP bloat | `9` copies (`77.78 MB`), `132.42 MB` dupes | **0** Store ZIPs (on-demand dereferenced `outbound/`) | Transparent per-file Store `out/` |
| Lineage compute depth | `8–9` layers cross-workdir | `dingyuan` **depth 2** / `kangping` **depth 3** (`<= 4`) | Shallow DAG (`Verify` adds `0` hops) |
| Human-facing QA reports | `0` HTML / `0` PNG across all 3 workdirs | Terminal `Verify` (`index.html` + PNG) attached to Delivery | Zero `Build` `pkg_id` churn |

### 2. Three User-Confirmed Architectural Refinements (for Ticket 08 & Final Spec)

1. **Non-hashed cross-machine `manifest.json` `meta` provenance (Syncthing + `~/agent-route-home`):**
   - Record optional non-hashed birthplace fields in `manifest.json` `meta`: `created_host` (lowercase runtime hostname matching `~/agent-route-home`), `origin_workdirs_root`, and `origin_case` (paired with existing `ingested_from`).
   - External tool local checkout paths are **explicitly omitted** from `meta`; external tools always resolve via `identity.impl.runtime.repo_id`.
   - Keeps Windows (`jzasus`) ↔ Linux (`thinkpad-e14`) `pkg_id` bit-identical while allowing remote agents to map synced paths deterministically via `agent-route-home`. Operational note: Syncthing `.stignore` should exclude `*/drafts/` and `*/store/.staging-*`, and `repair-links` regenerates native POSIX symlinks on Linux from `delivery.yaml` / `slot.yaml` relative paths.
2. **Concurrent-safe Draft workspace naming (`drafts/<slug>-<draft6>/`):**
   - Each `draft new` generates a fixed 6-hex ephemeral `draft_id` stored in `.draft.json` (`drafts/<slug>-<draft6>/`), preventing collisions when multiple agents or branches draft the same logical `slug` concurrently inside one Case without drifting mid-Draft when `spec.yaml` is edited.
   - CLI accepts bare `<slug>` when only one active Draft matches that `slug`, requires `<slug>-<draft6>` when ambiguous, and retires `<draft6>` cleanly on `seal` so immutable Store directories remain `<slug>-<pkg8>/`.
3. **Thin CLI Runner vs. Agent Execution Boundary:**
   - **Exploratory probing:** Agents remain free to run ad-hoc Python/shell checks inside `drafts/<slug>-<draft6>/work/`.
   - **Canonical execution (`draft run` / `seal`):** A thin v5 CLI runner—not the Agent—executes `spec.yaml` (`Hosted` `commands` or `Scripted` `entrypoint`) across `uv` (`uv run --locked --project <repo_path>`), `repo`, and `system` runtimes, resolves `repo_id` via a per-machine config mapping aligned with `agent-route-home`, checks git-clean + `impl.env_required`, injects resolved inputs/params/config/out/work paths to `Scripted` scripts via an ephemeral `V5_CONTEXT=work/.v5-context.json`, and signs `.run-witness.json`.

### 3. Concrete PPU Seams Handed Off to Ticket 08

- **`ppu-pipeline convert` vs. `validate/calculate` TOML paths:** `ppu-pipeline convert` works cleanly in pure `Hosted` mode (`--timeseries-dir {inputs.raw_txt} --output-dir {out}`), whereas `validate`/`calculate` expect hardcoded relative/absolute `timeseries` and `[output].directory` paths inside `project.toml` + 26 per-turbine `turbines/*.toml`. Under v5, `Scripted` entrypoints render runtime TOMLs into Draft `work/` and invoke `ppu-pipeline` cleanly (avoiding premature template-engine complexity in `Hosted` or pre-work changes in `jz-toolshed`).
- **Hourly PPU (`dingyuan`/`tenggeli`) confirms `Scripted` as first-class:** Real 8,760h datasets bypass 10-min `ppu-pipeline`, validating that `Scripted` with `scripts/` tree hashing + `V5_CONTEXT` is an equal first-class mode alongside `Hosted`.
- **Cross-Case `Closure Copy` depth inheritance:** Kangping stays at `depth = 3` (`octConvert[1] -> kpUni97[2] -> genPack97[3]`), while chaining 2+ new `Build` layers onto a depth-3 upstream triggers the non-blocking `depth > 4` advisory—nudging parallel multi-input composition over serial chaining.
