# Format Specification — workdir-dag.yaml v3, step README

Canonical formats. `workdir-dag.yaml` is machine-managed: agents mutate it ONLY through the `workdir` CLI. `README.md` is hand-edited. (`tasks.yaml` is a legacy format no longer parsed or written — see `@references/stale-formats.md`.)

## workdir-dag.yaml v3

```yaml
version: 3
workdir: 2026-08-12-daan-merra2-repyear-ppu   # directory name
project: daan         # v3: project slug (branch-independent root layout); absent = never stamped
title: ""             # optional human alias (UI/CLI editable)
tags: [skill:greedy-turbine-select, ppu]      # skill:* CLI-owned; rest human-owned
created: 2026-08-12
archived: false       # the ONLY explicit workdir-level flag (absent = false)
steps:
  - id: step-01-extract               # directory name, VERBATIM
    description: one line
    status: in-progress               # pending|in-progress|done|failed|abandoned
    updated: 2026-08-13               # CLI-maintained
    superseded_by: step-04-extract-v2 # optional: id of the replacement step
    environment:                      # v3: optional — the tool checkout this step ran under
      repo: C:/Users/zhu_j/workspace/kp-more-analysis
      branch: main
      commit: 1a2b3c4
      dirty: false
      uv_lock_sha: 5f2a...            # sha256 of the checkout's uv.lock
      tools: [turbine-profile]        # tool entry points the step uses
      captured_at: 2026-08-12
      source: captured                # REQUIRED when the block is present: captured|assumed|unknown
    imported_from:                    # v3: optional — provenance edges (workdir import writes these)
      - workdir: 2026-08-10-kangping-primary-source  # source workdir dirname
        step: step-03-export                         # source step id
        path: outputs/timeseries.parquet             # path within that source step
        copied_at: 2026-08-12
        note: latest primary export                 # optional
    inputs:
      - ../step-00-raw-data/timeseries/*.parquet
      - C:/abs/path/ref.parquet (copied)      # non-workdir absolute + (copied) = cut edge
    outputs:
      - outputs/cleaned.parquet
    adhoc_outputs:
      - plots/diagnostic.png
```

### v3 add-on fields

Three optional fields, additive on the v2 shape. Absent means "not applicable" — never drift.

- **`project`** (top-level) — the project slug of the branch-independent layout: `<workdirs root>/<project>/<workdir>/`. Stamped by `workdir new --project` (which also places the directory) or `workdir adopt --project` (after a physical move). Absent = predates v3 stamping.
- **`environment`** (per-step) — record of the tool checkout the step ran under. Fields: `repo`, `branch`, `commit`, `dirty` (bool), `uv_lock_sha`, `tools` (list), `captured_at`, plus the required `source` discriminator:
  - `captured` — observed live by the CLI when the step was created (`new-step`, run from inside the checkout or with `--from-checkout`).
  - `assumed` — migration stamping (`workdir adopt --env-source assumed`): checkout facts captured now, but the workdir predates capture so they are labelled assumed, not observed (spec §4 ≤7-day rule).
  - `unknown` — history marker for older workdirs: the minimal `{ source: unknown }` (`workdir adopt --env-source unknown`).

  A step with no `environment` block was simply never captured (legacy steps) — normal, not drift. The block is record-only: nothing is enforced from it. When no checkout can be found the block is omitted — it never degrades to `unknown`.
- **`imported_from`** (per-step, list) — one edge per file imported from another workdir: `workdir` + `step` identify the source, `path` is the file's location within that source step, `copied_at` stamps the copy, optional `note`. Written by `workdir import` onto the receiving step (normally step-00); the bytes land under `<step>/imported/<src-workdir>/<src-step>/…`.

### v2-readability guarantee, rewrite-on-mutation

v3 is v2 plus optional fields — nothing moved, nothing retyped — so every v3 file stays readable by v2-era readers. Mixed-version fleets are safe to read as one.

Writing is one-way: **any CLI mutation of a v1/v2 workdir rewrites its `workdir-dag.yaml` as canonical v3** (that file only — write scope unchanged; see migration.md). v2 is a read format, not a write format.

### `(copied)` — reduced scope

`(copied)` marks an intentionally cut edge for **non-workdir absolute sources** only (`C:/abs/path/ref.parquet (copied)`). Cross-workdir data no longer flows through `inputs` at all — rule 5.

Rules:

1. `steps` is a **list** of `{id, ...}` — preserves creation order. (The old map form is legacy; see migration.md.)
2. `id` matches the step's directory name exactly — including legacy non-padded names (`step-0-raw-data`). Zero-padding binds NEW steps only; folders are never renamed (ADR-0003).
3. Step numbers are **creation order**, never dataflow order. Branching = a later step whose inputs point backwards.
4. `status` lifecycle: CLI sets `in-progress` at creation; agents close with `step-status`. Redo = new step + `supersede`.
5. `inputs`/`outputs`/`adhoc_outputs` are relative paths from the step; absolute references to **non-workdir** locations are legal, annotated `(copied)` = cut edge. **Cross-workdir `inputs` are deprecated** — data from another workdir enters via `workdir import` (hard copy + `imported_from` edge). Never hand-`cp` across workdirs.
6. Deliverable kinds are derived from directory prefix: `outputs/`→data, `plots/`→visual, `publish/`→report. No per-file metadata.
7. Derived, never stored: terminal outputs (consumed by nobody), consumed-by edges, workdir active/dormant status. **No mainline, no curated deliverables list.**

## Step README (hand-edited)

Unchanged from v1: `# step-NN-name` title, one-line summary, `## Inputs` / `## Outputs` tables, `## Timeline` (prepend-only), long analysis in linked `analysis.md`. The README is prose for humans; the indexer never parses it. Keep README tables and workdir-dag.yaml in sync — `lint-step` checks drift, fix via `workdir io`.

## Legacy formats (read-only support)

- **v2**: v3 minus the add-on fields. Fully readable; rewritten to v3 on first mutation.
- **v1-list**: `steps:` list with `id`, no `version`/`status` fields.
- **v1-map**: `steps:` map keyed by step name (old spec).

v1 formats parse with statuses inferred `done` + a drift note. Any CLI mutation of a legacy workdir rewrites its workdir-dag.yaml as v3 (that file only — see migration.md).
