# Format Specification — workdir-dag.yaml v4 (axis workflow)

Canonical formats. `workdir-dag.yaml` is machine-managed: agents mutate it ONLY through the `workdir` CLI. `README.md` is hand-edited. (`tasks.yaml` is a legacy format no longer parsed or written — see `@references/stale-formats.md`.)

**v4-only runtime (ADR-0008).** Steady-state commands operate only on format-v4 roots; a legacy (v1/v2/v3) root refuses with exit 2 and the instruction `workdir convert --workdir <dir>`. Conversely, the retained old writers (`new-step`, `step-status`, `supersede`, `io`, `adopt`) read and write only v2/v3, refuse a v4 root with an upgrade instruction, and never emit v3 against a v4 root. There is no dual-read and no conversion-on-read. Format v3 (below) is converter input — no longer written by any maintained tool.

## workdir-dag.yaml v4 (current)

```yaml
version: 4
workdir: 2026-08-12-daan-merra2-repyear-ppu   # directory name
project: daan         # optional project slug (branch-independent root layout)
title: ""             # optional human alias
tags: [skill:greedy-turbine-select, ppu]      # skill:* CLI-owned; rest human-owned
created: 2026-08-12
archived: false       # the ONLY explicit workdir-level flag (absent = false)
axes:                 # purpose containers (ADR-0006)
  - id: main
    title: PPU report             # optional display title
    purpose: main delivery story  # REQUIRED consumer-facing purpose
    path: .                       # workdir-root-relative axis location
    branch_origin: {axis: raw, anchor: step-03-extract}  # optional, branch axes only — anchor INCLUSIVE
    continues_from: prep          # optional, continuation axes only — acyclic lineage, no inherited contract
    steps:                        # numbering restarts per axis; append-only
      - id: step-01-extract       # directory name, VERBATIM
        path: step-01-extract     # explicit workdir-root-relative location, independent of id
        description: one line
        status: in-progress       # pending|in-progress|done|failed|abandoned
        updated: 2026-08-13       # CLI-maintained
        superseded_by: step-04-extract-v2    # optional replacement step
        environment: {...}        # converted v3 blocks preserved verbatim (record-only)
        imported_from: [...]      # converted v3 provenance edges preserved verbatim
        inputs: [...]             # legacy string inputs preserved verbatim on converted steps
        outputs: [...]            # (outputs / adhoc_outputs likewise)
        declared_outputs:         # named bundles of step-relative members — the handoff contract
          - name: cleaned
            members: [outputs/cleaned.parquet]
        typed_inputs:             # same-axis consumption: producer {step, output} + captured fingerprints
          - step: step-00-raw-data
            output: timeseries
            fingerprints:         # consumer-recorded {path, length, sha256}; absent = unknown, never fresh
              - {path: step-00-raw-data/outputs/timeseries.parquet, length: 84213, sha256: "9f2a…64"}
        intake_inputs: [primary]  # names of this axis's intakes the step consumes
        integrations:             # immutable exact-input→output records (`workdir integrate`)
          - output: {result: report, revision: "r1:sha256:3c…64"}
            inputs:               # exact resolved intake revisions / handoff fingerprints at integrate time
              - {kind: intake, intake: primary, source: {axis: raw, result: export}, revision: "r2:sha256:ab…64"}
            created: 2026-08-14
    results:                      # named published-result registries (absent until first publication)
      - name: report
        superseded_by: report-v2  # optional result-name supersession (existing pins stay valid)
        current_revision: "r1:sha256:3c…64"  # explicit selector — publication advances by default, `result select` reselects
        revisions:
          - revision: "r1:sha256:3c…64"       # canonical id r<index>:sha256:<hash>; index from 1, never reused
            produced_by: {axis: main, step: step-03-report}   # registered, outside the hash preimage
            path: publications/main/report/revisions/r1-sha256-3c…64/   # storage token: colons → hyphens
            manifest_sha256: "e7…64"            # RFC 8785 canonical manifest identity = revision hash preimage
            created: 2026-08-14                 # excluded from revision identity
            verification:                       # per-check record bindings (path/length/sha256)
              - {check: unit-metrics, path: publications/…/verification/checks/unit-metrics.json, length: 412, sha256: "b1…64"}
    intakes:                      # named cross-axis consumer dependencies (absent until first intake)
      - name: primary
        source: {axis: raw, result: export}
        pin: {revision: "r2:sha256:ab…64", reason: freeze the expensive rerun}   # absent = follow current
    reviews:                      # per-result human-review registries (absent until first review)
      - result: report
        reviews:
          - review: 1             # monotonic per-result review-<n>, without reuse
            source_revision: "r1:sha256:3c…64"
            members: [{path, length, sha256}, …]        # exact published bytes under review
            path: reviews/main/report/review-1          # independent editable live/ + intakes/<decimal>/
            created: 2026-08-14
            intakes:              # immutable numbered snapshots + mutable reconciliation state
              - intake: 1
                created: 2026-08-15
                source_revision: "r1:sha256:3c…64"
                snapshot: intakes/1
                members: [{path, length, sha256}, …]    # binds every snapshot byte transitively
                working_baseline: [{path, length, sha256}, …]
                reconciliation: {state: pending|in-progress|resolved, dispositions: [], references: []}
delivery_targets:     # explicit root-level mappings — never inferred (ADR-0006)
  - name: final-report
    axis: main
    result: report
    pin: {revision: "r1:sha256:3c…64", reason: annual report baseline}   # optional exact pin
    review_required: true             # fresh review + resolved intakes per newly selected revision
deliveries:           # immutable audit records — NEVER a readiness stamp
  - delivery: 1
    target: final-report
    axis: main
    result: report
    revision: "r1:sha256:3c…64"       # the exact integrated output revision delivered
    integration: {step: step-03-report, output: {result: report, revision: "r1:sha256:3c…64"}, inputs: []}
    path: deliveries/final-report/delivery-1
    members: [{path, length, sha256}, …]   # delivered bytes
    created: 2026-08-15
```

`{path, length, sha256}` above is the canonical byte descriptor (same shape everywhere). Fields marked *absent until first use* are omitted entirely — converted and never-touched roots keep their bytes.

### Rules

1. Exactly one authoritative root DAG at `version: 4`; the filesystem is the source of truth. Workdir, axis and step ids are immutable identity; titles and paths are not.
2. **Axes are purpose containers (ADR-0006).** `main` is the delivery-story container, NOT a topology judgment; side axes are first-class. Axis ids are lowercase slugs; new axes live in physical `axis-N-<id>` folders. Legacy conversion selects initial ownership without moving files; explicit `axis relocate` can later move a root-backed axis and update live paths (limits and caller updates: `@references/migration.md`). Branch origins and continuation lineage are recorded relationships — never rewiring, rerouting or inherited contracts.
3. Steps stay append-only with explicit supersession; numbering restarts within each axis (a split/continuation is *proposed*, never forced, at twelve non-raw steps). Every registered step carries one explicit root-relative `path`; scope inference resolves through registered paths and refuses ambiguous/unregistered selections.
4. Same-axis handoffs use declared outputs + typed inputs with consumer-captured fingerprints; cross-axis consumption uses named intakes (follow `current_revision`, or pin the exact revision with a mandatory reason). Conversion preserves legacy string inputs/outputs verbatim; only explicit physical relocation applies the narrow root-prefix remapping documented in `@references/migration.md`, without rewriting immutable evidence.
5. Revision ids are `r<index>:sha256:<hash>`; indices begin at one per result and visible indices are never reused; identical hashes under different indices remain distinct revision events. `current_revision` is explicit — never "newest directory or timestamp".
6. Publication bytes are immutable ordinary-copy revision directories under `publications/<axis>/<result>/revisions/<revision>/`, installed completely before registry-last registration; verification records bind to the exact revision — missing evidence is unknown, failed checks are blockers, and doctor never executes verifiers.
7. Readiness is derived, never stored: `unintegrated` (no exact integration) and `stale` (followed input moved) gate managed delivery alongside integrity, verification and required reviews. Delivery targets and records are the what-shipped evidence — **superseding the old "no mainline, no curated deliverables list" rule on v4 roots (ADR-0006)** — and a delivery record is audit evidence, not a readiness stamp.
8. Derived, never stored (unchanged): terminal outputs (consumed by nobody), consumed-by edges, workdir active/dormant status, deliverable batches.

On-disk companions of the root: `publications/<axis>/<result>/revisions/<revision>/` (canonical `manifest.json`, `members/`, revision-bound `README.md`, optional `contracts/`, `verification/`), `reviews/<axis>/<result>/review-<n>/` (editable `live/` copies, immutable `intakes/<decimal>/` snapshots), `deliveries/<target>/delivery-<n>/`, and `workdir-convert-journal/` — the retained conversion evidence (source snapshot + v4 candidate + invariant report), kept forever as historical evidence and never read at runtime.

## Step README (hand-edited)

Unchanged from v1: `# step-NN-name` title, one-line summary, `## Inputs` / `## Outputs` tables, `## Timeline` (prepend-only), long analysis in linked `analysis.md`. The README is prose for humans; the CLI never parses it. Keep README tables and workdir-dag.yaml in sync — `lint-step` checks drift, fix via `workdir step io`.

## workdir-dag.yaml v3 (legacy — converter input only)

Format v3 is what `workdir convert` reads and preserves verbatim onto the `main` axis; the v4-only runtime refuses v3 roots (ADR-0008). The field documentation below remains the reference for what conversion carries over.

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

Three optional fields, additive on the v2 shape. Absent means "not applicable" — never drift. Conversion preserves all three verbatim onto `main`.

- **`project`** (top-level) — the project slug of the branch-independent layout: `<workdirs root>/<project>/<workdir>/`. Stamped by `workdir new --project` (which also places the directory) or `workdir adopt --project` (after a physical move). Absent = predates v3 stamping.
- **`environment`** (per-step) — record of the tool checkout the step ran under. Fields: `repo`, `branch`, `commit`, `dirty` (bool), `uv_lock_sha`, `tools` (list), `captured_at`, plus the required `source` discriminator:
  - `captured` — observed live by the CLI when the step was created (`new-step`, run from inside the checkout or with `--from-checkout`).
  - `assumed` — migration stamping (`workdir adopt --env-source assumed`): checkout facts captured now, but the workdir predates capture so they are labelled assumed, not observed (spec §4 ≤7-day rule).
  - `unknown` — history marker for older workdirs: the minimal `{ source: unknown }` (`workdir adopt --env-source unknown`).

  A step with no `environment` block was simply never captured (legacy steps) — normal, not drift. The block is record-only: nothing is enforced from it. When no checkout can be found the block is omitted — it never degrades to `unknown`.
- **`imported_from`** (per-step, list) — one edge per file imported from another workdir: `workdir` + `step` identify the source, `path` is the file's location within that source step, `copied_at` stamps the copy, optional `note`. Written by `workdir import` onto the receiving step (normally step-00); the bytes land under `<step>/imported/<src-workdir>/<src-step>/…`.

### Retired v3-era behavior (history, not guidance)

v3 was designed so v2 files stayed readable and **any CLI mutation of a v1/v2 workdir rewrote its `workdir-dag.yaml` as canonical v3**; `workdir migrate` rescanned legacy formats in bulk. That lazy-rewrite machinery is removed with the v4-only runtime (ADR-0008): no maintained tool writes v3 anymore, steady-state commands refuse v1/v2/v3 roots, and the only path forward is `workdir convert` (see `@references/migration.md`). The byte-preservation hard rule is unchanged — conversion writes only root metadata plus its journal; folders are never renamed, non-md files stay byte-identical (ADR-0003).

### `(copied)` — reduced scope

`(copied)` marks an intentionally cut edge for **non-workdir absolute sources** only (`C:/abs/path/ref.parquet (copied)`). Cross-workdir data no longer flows through `inputs` at all — rule 5. Converted values are preserved verbatim; preserved cross-workdir strings are historical records, not permission for new non-self-contained references.

Rules (v3 — as preserved by conversion):

1. `steps` is a **list** of `{id, ...}` — preserves creation order. (The old map form is legacy; see migration.md.)
2. `id` matches the step's directory name exactly — including legacy non-padded names (`step-0-raw-data`). Zero-padding binds NEW steps only; folders are never renamed (ADR-0003).
3. Step numbers are **creation order**, never dataflow order. Branching = a later step whose inputs point backwards.
4. `status` lifecycle: CLI sets `in-progress` at creation; agents close with `step-status`. Redo = new step + `supersede`.
5. `inputs`/`outputs`/`adhoc_outputs` are relative paths from the step; absolute references to **non-workdir** locations are legal, annotated `(copied)` = cut edge. **Cross-workdir `inputs` are deprecated** — data from another workdir enters via `workdir import` (hard copy + `imported_from` edge). Never hand-`cp` across workdirs.
6. Deliverable kinds are derived from directory prefix: `outputs/`→data, `plots/`→visual, `publish/`→report. No per-file metadata.
7. Derived, never stored: terminal outputs (consumed by nobody), consumed-by edges, workdir active/dormant status. **No mainline, no curated deliverables list** — on v3 roots. Superseded on format-v4 roots, where the `main` axis and explicit delivery targets exist by design (ADR-0006).

## Legacy formats (v1/v2 — converter input only)

- **v2**: v3 minus the add-on fields.
- **v1-list**: `steps:` list with `id`, no `version`/`status` fields.
- **v1-map**: `steps:` map keyed by step name (old spec).

The v4-only runtime refuses all of them: steady-state commands require conversion (`workdir convert --workdir <dir>`, exit 2), and only the retained old writers (`new-step`, `step-status`, `supersede`, `io`, `adopt`) still operate on v1/v2/v3 roots — v1 statuses are inferred `done` there, with a drift note. The old bulk v3 rewrite is gone (ADR-0008).
