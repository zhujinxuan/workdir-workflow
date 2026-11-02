# Migration Guide — legacy workdirs → v4 (axis workflow)

## The write-scope hard rule (read first)

Migration may write **only** the workdir-root `workdir-dag.yaml` (plus its own journal dir under `workdir-convert-journal/`). It MUST NOT:

- rename or move any step folder
- touch any non-md file (GPKG, parquet, xlsx, scripts, plots, …)

QGIS projects and other applications hold references to those paths. A migration that moves bytes breaks living projects invisibly. (ADR-0003 — still in force under the v4-only runtime.)

Consequences:

- Step ids are the literal existing directory names — legacy non-padded `step-0-raw-data` stays as-is. Zero-padding is a NEW-step convention only.
- All `inputs`/`outputs` paths carry over verbatim, including absolute paths, cross-workdir references, and `(copied)` annotations. Nothing is normalized or reclassified.
- Legacy steps keep their recorded statuses; nothing is repaired or invented.

## `workdir migrate` — REMOVED

The legacy v1/v2→v3 `migrate` command (single workdir or `--all`) and the rewrite-to-v3-on-mutation behavior no longer exist (ADR-0008). No maintained tool writes v3: steady-state commands operate only on format-v4 roots and refuse legacy roots with `workdir convert --workdir <dir>` (exit 2). Any document or habit describing lazy v3 migration is retired history.

## The only migration entry point: `workdir convert`

`workdir convert` is the explicit, journaled conversion of a legacy/v1/v2/v3 root to deterministic v4 — and the **only** migration entry point:

```bash
bun {SKILL}/src/cli/workdir.ts convert --workdir path/to/workdir
```

- **Journaled**: evidence lives under `workdir-convert-journal/` — the verbatim source snapshot (`source-snapshot.yaml`), the v4 candidate (`candidate-v4.yaml`) and the invariant report (`journal.json`). The journal is retained forever as historical evidence; it is never a runtime compatibility file and never read at runtime.
- **Verbatim**: every recorded step lands exactly once on the `main` axis — ids, paths (`path` = the legacy id, existing directory name), statuses, input/output strings, supersession, environment blocks and provenance edges carry over unchanged. Nothing is invented: the main axis gets purpose `''` and path `.`.
- **Deterministic**: identical input → identical v4 bytes.
- **Interruptible**: a crash before the authoritative replacement resumes on rerun; a crash after it is finalize-only (`finalized_after_interruption: true`). If the source changes while convert waits for the lock, it aborts with exit 3 and the legacy root untouched.
- **One-way**: a v4 root never reconverts. Legacy CLI mutations (`new-step`, `io`, …) refuse a converted root with an upgrade instruction.
- **Write scope unchanged**: only `workdir-dag.yaml` + the journal dir; every other file stays byte-identical (enforced by `tests/convert.test.ts`, the same mandatory property the old `migrate` tests pinned).

## Verifying a conversion

The mandatory safety property: after `convert`, every non-md file is byte-identical and every folder name unchanged; only `workdir-dag.yaml` plus the journal dir differ. This is enforced by `tests/convert.test.ts`. Spot-check by diffing the workdir-dag.yaml before/after — step ids and paths must be verbatim.

## The converter is retained standalone

`workdir convert` is deliberately kept maintained — with its fixtures and tests — for **late archives**: legacy roots discovered after the v4 cutover stay explicitly convertible, while the normal runtime contains no legacy reader/writer fallback (ADR-0008). The retained old writers (`new-step`, `step-status`, `supersede`, `io`, `adopt`) serve un-converted v1/v2/v3 archives only and refuse a v4 root; they are not a migration path — conversion is the only one.
