# Check a Push catalog or recover from a stale listing

Inspect `catalogs` in the [Push result](portable-packages.md#publish) (`data`, or `error.details` on failure). Read each source separately, including origins of upstream inputs. The labels use stable configured Host IDs, not machine names.

- `updated`: the receiver read back a complete new snapshot for that source. `records` counts all its indexed commits, not just the selected Package.
- `unchanged`: reconciliation found no change. A retry need not upload a catalog.
- `stale`: report `host`, `checkedAt` and `reason`. Do not describe that source as fully searched. If the current snapshot is invalid, `fallback` identifies a readable previous version and its record count. It is **stale**, never promoted to current. A missing row does not prove nonpublication; a row does not prove that bytes are still recoverable.

**Need an original now?** Use [exact check or fetch](portable-packages.md#check-and-fetch) with the original Host and both IDs. Catalog failure does not undo a commit. Never substitute another record with the same Package ID or rerun a Recipe to repair a listing.

**Refresh a stale source.** Restore access to its original publication commits and recovery archives. With authorization, repeat Push for a pinned Package from that source. Even a single selection reconciles all the source's commits, including entries missed by another producer. A local index alone is insufficient. If a previously indexed commit disappeared or changed, preserve the evidence and investigate the original; do not erase rows to make the warning go away.

## Discover records by Project or ID prefix

```sh
bun-wpkg pkg discover --project wind --role build --expand --json
bun-wpkg pkg discover 76bc --host asus --case 2026-12-18-survey --json
bun-wpkg pkg discover --record 91af --offline --expand --json
```

The optional positional prefix filters Package IDs; `--record` filters Record IDs. Use 1–64 hex digits, optionally prefixed by `sha256:`. Project, dated Case, role and `--location Project/Case/store/directory` are exact origin filters. `--since` and `--until` are inclusive seal timestamps with an ISO zone, for example `2026-12-18T00:00:00+08:00`.

1. **Check scope.** Online discovery refreshes each configured origin, or just `--host`. Read `sources` for `syncedAt`, basis, version, failure reason and stale status. `unchecked` includes excluded sources. An absent catalog can be rebuilt from commits and recovery metadata without a mirror write. An interrupted or invalid refresh keeps the previous local observations and timestamp. If there is no local snapshot, an available previous catalog is marked stale, not a complete sync.
2. **Compare results within a full Package ID.** Each result shows the number of records and a representative origin. `--expand` shows every record, its exact input bindings, output inventory and latest observed Project title. Inspect `differences` for changed files and upstream slot chains, including unselected files. A null `resultId` means evidence is incomplete: inspect `missing` and include the necessary sources before comparing.
3. **Choose the original.** For a new computation, supply the selected `hostId,pkgId,recordId` to `case restore --record` so downstream work records the actual choice. For an existing Slot, Delivery, Dispatch, pending report or handoff, use the original binding even when another result compares equal. If it is ambiguous or unavailable, stop. Use [exact check or fetch](portable-packages.md#check-and-fetch) rather than interpreting a catalog miss as proof of absence.

On a weak connection use `--offline` for historical metadata, with no network or writes. This is not permission to begin a new remote task. Online discovery maintains a disposable, per-target SQLite file at `indexPath` under the configured local workdirs root. Never share it through a mount. If that cache was removed, run online discovery again. Keep the separate policy database and all permanent binding and publication evidence.

## Storage prerequisites

Use direct S3, not a writable mount. The receiver must be able to list the source's `publications/` prefix, read metadata, check bucket versioning, list versions of `wpkg-packages/<host>/index/catalog.jsonl` and read catalog versions. The writer needs conditional PUT and permission to delete **only superseded catalog versions**. Do not grant version deletion for publication, recovery or repair evidence.

The catalog is uncompressed JSONL. Bucket versioning must already be enabled for safe replacement. `wpkg` does not change bucket configuration. Validate the target's conditional-write and version-retention behavior in an isolated namespace before use. An unsupported operation or uncertain result is not permission to overwrite. The current and immediately preceding successful snapshots are retained; interrupted cleanup is retried at the next reconciliation.
