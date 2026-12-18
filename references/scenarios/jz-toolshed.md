# Scenario: jz-toolshed and PPU Cases

Use this guide for PPU, turbine profiles, or other analyses using the `jz-toolshed` CLI. Author Cases under the central workdirs root, outside the jz-toolshed checkout. In your [local wpkg config](../../SKILL.md#run-wpkg), set the `repos.jz-toolshed` entry to the absolute path to that checkout; use `repo_id: jz-toolshed` in the Recipe. Use the jz-toolshed skill to confirm actual tool argv and available subcommands.

1. Set a stable `hostId` in the producer's config before ingest. [Create the Case](../../commands/workdir-new-case.md). Ingest authoritative measurement files, layouts and power curves as Source Packages or use Closure Copy for inputs already in another Case Store. Ingest and reuse are local only, even with a backup disk attached.
2. [Author a Build Recipe](../recipe.md). With a Hosted `uv` runtime, write each jz-toolshed command as argv without a `uv run` prefix; the runner uses the configured checkout and its lock. Use Scripted mode to assemble per-turbine config, loop through scenarios, or transform hourly series. In Scripted mode, use `WPKG_REPO_PATH` with `uv run --locked --project` and read pinned input paths from `V5_CONTEXT`. Keep generated TOMLs and scratch in `work/`; external tools write intended datasets to `out/`.
3. Keep candidate Builds as siblings off the same accepted inputs. A downstream terminal Verify can consume several Builds and emit HTML/PNG comparisons of hours, losses, and assumptions. Use optional `check.py` for mechanical checks such as required columns, expected row counts, and finite numeric values.
4. [Deliver](../project-delivery.md) the selected Build. Place expanded recipient-specific exports in a separate Build if needed; keep spreadsheet formatting or archive packaging out of core computation. Use CSV or Parquet and HTML or PNG for self-review.

## Before dehydrating PPU inputs

For each Source you intend to dehydrate, get authorization for a specific [independent disk](../source-storage.md). Back up the Source in its Case and check the result **before** requesting any cache removal:

```bash
bun-wpkg pkg backup "$source_pkg_id" --case "$case_dir" --mirror "$mirror_uuid" --json
```

Require `data.status` of `verified`, the requested `data.mirror` and an empty `data.unfinished`. Keep `data.backupId` to recheck the disk independently with `bun-wpkg pkg backup "$backup_id" --mirror "$mirror_uuid" --verify-only --json`. If the disk is absent or wrong, verification fails, or any work is unfinished, **keep all local originals and stop**. Reconnect the correct disk and explicitly repeat the backup; plugging it in does not resume the operation.

Backup does not authorize deletion. Follow the [separate prune approval and protection rules](../source-storage.md#plan-local-cache-reclamation). Leave active Current Slot inputs protected and Build and Verify outputs materialized.

The [isolated PPU walkthrough](../../tests/12-ppu-walkthrough.test.ts) shows the single-Case and cross-Case v5 flows, including backup failure, retry and replay from disk.
[The PPU fixture](../../tests/fixtures/ppu-walkthrough.mjs) is self-contained demo computation, not the production jz-toolshed runtime.
[ADR-0009](../../docs/adr/0009-permanent-freeze-no-migrate.md) applies to any old DAG or `temp/` archive encountered along the way.

[Back to the skill](../../SKILL.md)
