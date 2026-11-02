# Migration Guide — legacy workdir-dag.yaml → v3

## The write-scope hard rule (read first)

Migration may write **only** the workdir-root `workdir-dag.yaml` (and, when intentionally needed, step-level `*.md` files). It MUST NOT:

- rename or move any step folder
- touch any non-md file (GPKG, parquet, xlsx, scripts, plots, …)

QGIS projects and other applications hold references to those paths. A migration that moves bytes breaks living projects invisibly. (ADR-0003)

Consequences:

- Step ids are the literal existing directory names — legacy non-padded `step-0-raw-data` stays as-is. Zero-padding is a NEW-step convention only.
- All `inputs`/`outputs` paths carry over verbatim, including absolute paths, cross-workdir references, and `(copied)` annotations.
- Legacy steps get explicit `status: done` (they had no status field; the indexer inferred it).

## Lazy migration

You don't need to migrate: the indexer reads legacy formats (v1-list, v1-map) directly, and v2 files remain first-class readable. Migrate when convenient:

```bash
# one workdir
bun {SKILL}/src/cli/workdir.ts migrate --workdir path/to/workdir

# everything under a root (or all configured roots)
bun {SKILL}/src/cli/workdir.ts migrate --all --root jz-toolshed
bun {SKILL}/src/cli/workdir.ts migrate --all
```

`--all` scans a root's immediate subdirectories, skips workdirs already on v2/v3, skips directories without workdir-dag.yaml, and refuses drifted files (fix by hand first — humans are the recovery path). `migrate` rewrites v1 formats straight to canonical v3. **v2 files are left untouched** — v2→v3 upgrading happens on the next mutation via the CLI's serializer, not here.

Note: any CLI mutation (`new-step`, `io`, `step-status`, …) on a v1/v2 workdir also rewrites its workdir-dag.yaml as v3 — same write-scope rule applies.

## Verifying a migration

The mandatory safety property: after `migrate`, every non-md file is byte-identical and every folder name unchanged; only `workdir-dag.yaml` differs. This is enforced by `tests/migrate.test.ts`. Spot-check by diffing the workdir-dag.yaml before/after — step ids and paths must be verbatim.
