# Manual Push

**Choose the authorized scope before running Push.** With no Package argument, Push covers all v5 Cases in the configured `defaultRoot`, **even when run inside one Case**. For one job or one accepted result, name the Package. Never substitute a bare Push for a failed selection or an interrupted round.

Configure the [RustFS target, stable Host ID and receiver credentials](portable-packages.md) first. For old local Packages without a pin, complete [explicit onboarding](../commands/workdir-inspect.md#establish-a-portable-v5-baseline-writes-evidence) before retrying. Push cannot attest to stopped writers or drained writeback on your behalf.

```bash
bun-wpkg pkg push <pkg_ref> --case <case-dir> --json
bun-wpkg pkg push --json
bun-wpkg pkg push --background --json
```

- A Package ID, unique prefix or Store directory selects one record in the specified Case (default: enclosing Case). It includes every actual Input Slot recursively, **all** outputs even for a single-file input, and no downstream trial or revision history. Keep `hostId`, `pkgId` and `recordId` together.
- A root round fixes the Case list at acceptance, then scans each Store once. A new Seal in a pending Case can join; one in a scanned Case waits for the next fresh Push. Source, Build and terminal Verify count, including trials. Frozen trees, Drafts, loose files and staging directories do not. Neither scope authorizes HDD backup, pruning, adoption or delivery.
- `--background` also works with an explicit selection or resume. `accepted` and a PID are **not** publication evidence. There is no watcher. Keep `roundId` from `data` or `error.details`.

## Inspect or resume

```bash
bun-wpkg pkg push --status latest --json
bun-wpkg pkg push --status <roundId> --json
bun-wpkg pkg push --resume <roundId> --json
```

Status is local. After losing the foreground process, inspect `latest` and confirm scope, target, start time and IDs before resuming by exact round ID. Resume requires the original root, Host, target and bindings. It reopens only recorded selections; **unscanned Cases stay unscanned**. If interrupted before a Case was recorded, or after an onboarding gap, a new authorized Push is needed to include it. Never substitute another Case's copy by Package ID alone.

Read `records`, `issues`, `unscanned` and `recoveryObstacles` even when the command exits nonzero. Unrelated successes remain committed. Pending transfer, pending verification and unknown commit are not proof of publication. Retry the same round to reconcile a lost response. Preserve missing or conflicting evidence; do not overwrite objects or rerun the Recipe.

`fullCoverage` concerns publication of the selected scope only. A routine root round can reuse previous receipts: `lastPublishedAt` records history, `rechecked: false` and `current: unchecked` do **not** prove availability now. New dependencies are verified. Use an [exact receiver check](portable-packages.md) before relying on recovery. `catalogs` and `titleSync` report separate metadata outcomes; a stale catalog or failed title update does not revoke a commit.
