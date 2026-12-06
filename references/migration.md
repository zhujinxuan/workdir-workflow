# Migration Guide — legacy conversion and physical axis relocation

> **Historical v4 record only.** None of these commands is supported by `wpkg`. Do not run the old writers, conversion, or physical moves against frozen trees. See [Permanent Freeze](../docs/adr/0009-permanent-freeze-no-migrate.md).

## The conversion write-scope hard rule (read first)

`workdir convert` may write **only** the workdir-root `workdir-dag.yaml` (plus its own journal dir under `workdir-convert-journal/`). It MUST NOT:

- rename or move any step folder
- touch any non-md file (GPKG, parquet, xlsx, scripts, plots, …)

QGIS projects and other applications hold references to those paths. Conversion preserves them (ADR-0003). Physical relocation is a separate, explicit operation below; it requires updating hardcoded callers.

Consequences:

- Step ids are the literal existing directory names — legacy non-padded `step-0-raw-data` stays as-is. Zero-padding is a NEW-step convention only.
- All `inputs`/`outputs` paths carry over verbatim, including absolute paths, cross-workdir references, and `(copied)` annotations. Nothing is normalized or reclassified.
- Legacy steps keep their recorded statuses; nothing is repaired or invented.

## `workdir migrate` — REMOVED

The legacy v1/v2→v3 `migrate` command (single workdir or `--all`) and the rewrite-to-v3-on-mutation behavior no longer exist (ADR-0008). No maintained tool writes v3: steady-state commands operate only on format-v4 roots and refuse legacy roots with `workdir convert --workdir <dir>` (exit 2). Any document or habit describing lazy v3 migration is retired history.

## The only legacy-format conversion entry point: `workdir convert`

`workdir convert` is the explicit, journaled conversion of a legacy/v1/v2/v3 root to deterministic v4 — and the **only** legacy-format conversion entry point:

```bash
bun {SKILL}/src/cli/workdir.ts convert --workdir path/to/workdir
```

- **Journaled**: evidence lives under `workdir-convert-journal/` — the verbatim source snapshot (`source-snapshot.yaml`), the v4 candidate (`candidate-v4.yaml`) and the invariant report (`journal.json`). The journal is retained forever as historical evidence; it is never a runtime compatibility file and never read at runtime.
- **Verbatim**: every recorded step lands exactly once on the selected initial owner axis — ids, paths (`path` = the legacy id, existing directory name), statuses, input/output strings, supersession, environment blocks and provenance edges carry over unchanged.
- **Deterministic**: identical source and ownership options → identical v4 bytes.
- **Interruptible**: a crash before the authoritative replacement resumes on rerun; a crash after it is finalize-only (`finalized_after_interruption: true`). If the source changes while convert waits for the lock, it aborts with exit 3 and the legacy root untouched.
- **One-way**: a v4 root never reconverts. Legacy CLI mutations (`new-step`, `io`, …) refuse a converted root with an upgrade instruction.
- **Write scope unchanged**: only `workdir-dag.yaml` + the journal dir; every other file stays byte-identical (enforced by `tests/convert.test.ts`, the same mandatory property the old `migrate` tests pinned).

### Initial axis ownership and resume

Without ownership options, conversion keeps the existing default: every legacy step belongs to `main`, whose purpose is `''` and path is `.`. To give the legacy work a named purpose container during its initial conversion:

```bash
bun {SKILL}/src/cli/workdir.ts convert --workdir path/to/workdir \
  --axis pa-report-2026-08-27 --axis-purpose "PA report dated 2026-08-27"
```

- `--axis <id>` selects ownership only; it does not relocate files. A non-`main` target requires a nonblank `--axis-purpose <text>`. The resulting v4 DAG keeps an empty `main` axis (purpose `''`, path `.`) plus the named axis (supplied purpose, path `.`), which owns all legacy steps at their unchanged paths.
- `--axis main` is also valid; omitting `--axis-purpose` keeps purpose `''`, while supplying a nonblank purpose sets it. An explicitly blank purpose is refused, as is `--axis-purpose` without `--axis`.
- Saved conversion candidates retain their recorded ownership and purpose on resume, including older main-owned candidates. Omitted options reuse that saved selection; an explicit axis or purpose must match the saved value exactly or conversion refuses. Purpose comparison is exact, not whitespace-normalized. The same conflict rule applies when finalizing a committed conversion after interruption; historical journal evidence is retained, not rewritten to select another owner.
- These options apply only to initial legacy conversion. They do not regroup or rename axes/steps in an existing v4 root, and never create or move a physical axis folder. Conversion still writes only the root DAG and its journal; every step path and every other file's bytes stay unchanged.

## Verifying a conversion

The mandatory safety property: after `convert`, every non-md file is byte-identical and every folder name unchanged; only `workdir-dag.yaml` plus the journal dir differ. This is enforced by `tests/convert.test.ts`. Spot-check by diffing the workdir-dag.yaml before/after — step ids and paths must be verbatim.

## Physical relocation: `workdir axis relocate`

After conversion, use this separate command when a root-backed axis (`path: .`) must actually own a physical folder. Unlike `convert --axis`, it moves directories and updates the live DAG:

```bash
bun {SKILL}/src/cli/workdir.ts axis relocate pa-report-2026-08-27 \
  --workdir path/to/workdir --path axis-1-pa-report-2026-08-27 \
  --include "step-0-raw-data"
```

### Selection and movement

- `<id>` selects an existing v4 axis; its current path must be `.` (except a validated same-target rerun). This is not a general axis move, rename or regrouping command. Axis and step ids, ownership, purposes and statuses stay unchanged.
- `--path` is required: one root-level `axis-N-<id>` directory, with `N` a positive integer without leading zeroes and `<id>` exactly the selected axis id. The destination must not already exist; there is no merge or alias left at the old paths.
- Every registered step on the axis moves; there is no subset selection. `--include` adds semicolon-separated **unregistered companion directory paths relative to the workdir root**. Include raw data explicitly when it is unregistered; companions are neither discovered automatically nor registered as steps.
- Each source directory moves unchanged to `<destination>/<source-basename>`. The axis path becomes the destination, and every registered step path becomes its new workdir-root-relative location. Payload file contents are not rewritten.
- Sources must be canonical forward-slash relative paths: no empty, `.` or `..` components, Windows-invalid characters, reserved device names, or trailing dots/spaces. All source components must be real directories with exact casing; links anywhere in their trees are refused. Source overlap and duplicate destination basenames are refused case-insensitively.
- The destination and sources must not overlap another axis's physical path or registered steps, or registered publication/review/delivery storage. Managed root entries (`publications`, `reviews`, `deliveries`, `workdir-convert-journal`, the DAG and lock paths, including lock quarantine/temp paths) cannot be sources.
- Standard `--workdir` and `--json` apply; mutations under an archive root require `--branch-coupled`. In JSON, a successful move reports `committed: true`, `changed: true`, `axis_id`, `old_path`, `new_path` and the `moved` old/new path pairs.

### Live path remapping and caller updates

Relocation remaps only legacy string `inputs`, `outputs` and `adhoc_outputs` across **all axes' steps**, using the explicit source→destination mappings above. A string qualifies only if it has no whitespace, backslash or colon and no empty, `.` or `..` slash-separated component. It must equal an old source path or begin with that exact, case-sensitive prefix followed by `/`; unrelated lookalike prefixes stay unchanged.

For example, `step-01-calc/outputs/a.csv` becomes `axis-1-pa-report-2026-08-27/step-01-calc/outputs/a.csv` when that source moves. Step-relative `outputs/a.csv`, sibling-relative `../step-0-raw-data/a.csv`, absolute paths, prose/annotations such as `(copied)`, and provenance/environment records are not rewritten. This is a narrow root-prefix remapping, not general path normalization or content rewriting.

Moving sibling steps and their explicitly included raw companion together preserves references such as `../step-0-raw-data/...`. Inspect and update hardcoded callers separately: QGIS projects, scripts, README links, external consumers and absolute/root-relative paths embedded in payload files are not repaired. References to companions left behind, or other root entries, may no longer resolve from the moved location. Conversion journals remain immutable historical evidence at their original root paths; their source snapshots, candidates and reports are not rewritten to match relocated live paths.

### Refusals, reruns and failure handling

- A first move refuses an axis with published result revisions, step integrations, or captured typed-input fingerprints: relocation would invalidate immutable contracts. It also refuses captured typed-input or integration-handoff fingerprints **anywhere in the workdir** whose paths overlap a moved source. It does not rewrite evidence to bypass these limits.
- Missing sources, existing destinations (including case-only collisions), unsafe paths, links, overlaps and invalid candidate DAGs are validation refusals (exit 2). A non-root-backed axis at a different destination is refused rather than moved again.
- Rerunning with the same target is a no-op only when the axis is already registered there, each registered step is a direct child, the destination and requested moved directories exist without links, and the old source locations are absent. Pass the original `--include` paths again to validate companions too. It returns `changed: false`, `committed: false` and `moved: []`, without rewriting the DAG or payload.
- Under the workdir lock, the command preflights and validates the candidate, creates the destination, renames directories, then atomically replaces the root DAG. An ordinary thrown failure attempts reverse-order directory rollback and removes only the empty destination. If rollback cannot finish, the error reports `rollback incomplete` and unresolved locations; retained payload is not recursively deleted.
- This is **not** an atomic multi-directory OS transaction or a journaled process-death recovery protocol. The conversion journal and `convert` resume behavior do not recover an interrupted relocation. After process death or incomplete rollback, inspect the reported/on-disk locations before any further mutation.

## Path-preserving repartition: `workdir axis split`

Use this when selected registered steps should have a different owning axis but working paths must remain stable for existing scripts and applications.

```bash
workdir axis new deprecated --purpose "Superseded steps retained for provenance"
workdir axis split main deprecated --steps "step-01-old;step-03-obsolete" --dry-run
workdir axis split main deprecated --steps "step-01-old;step-03-obsolete"
workdir doctor
```

The destination must be empty. The split preserves paths, status, file bytes, and captured fingerprints. It qualifies existing cross-axis typed handoffs and supersession targets as `AXIS/STEP`; new cross-axis inputs still use named intakes. It refuses migrations that cannot preserve existing evidence or a branch anchor. `axis list` reports logical ownership; the folder on disk can still be under the former axis. Do not follow this with a physical rename of either axis sharing those paths; the rename guard refuses overlapping ownership.

## The converter is retained standalone

`workdir convert` is deliberately kept maintained — with its fixtures and tests — for **late archives**: legacy roots discovered after the v4 cutover stay explicitly convertible, while the normal runtime contains no legacy reader/writer fallback (ADR-0008). The retained old writers (`new-step`, `step-status`, `supersede`, `io`, `adopt`) serve un-converted v1/v2/v3 archives only and refuse a v4 root; they are not a migration path — conversion is the only one.
