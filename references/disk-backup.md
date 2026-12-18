# Back up one sealed Package to a removable disk

Choose a [configured independent HDD](source-storage.md) by its `mirror_uuid`. Check the physical disk with the user before authorizing a write. Its OS volume ID and `.wpkg-mirror.json` must agree. A drive letter, a mounted RustFS directory and an ordinary folder are not proof of identity.

```bash
bun-wpkg pkg backup <pkg_ref> --case <dir> --mirror <uuid> --json
```

Use a Package ID, unique prefix or Store directory name. Set `hostId` before ingest. For an existing unpinned Package, [establish the observed baseline](../commands/workdir-inspect.md#establish-a-portable-v5-baseline-writes-evidence) first. This command includes the exact recursive inputs and **all** outputs even for a one-file Input Slot. It does not run Recipes, copy mutable titles or project selections, publish to RustFS, or authorize pruning.

A local-only installation needs no RustFS account. With `packageRemote` configured, keep receiver access available for the backup: it checks the original Host's publication and collects the original archive, commit and repair evidence. A registered photo location alone is not a backup. The actual bytes must be readable locally, already present on this disk, or retrievable from storage.

**Keep the disk UUID and `data.backupId` separately.** Accept only exit 0, `data.status: verified`, the requested mirror and an empty `data.unfinished`. A backup ID pins that inventory, not the current state of RustFS. To recheck later, even with the original Case and network unavailable, run from outside the Case:

```bash
bun-wpkg pkg backup <backupId> --mirror <uuid> --verify-only --json
```

This reads the disk again. Match the returned exact records, slot bindings and outputs against the intended closure. For [authorized repair](portable-packages.md), the reported archive, commit and repair paths are relative to `wpkg-packages/` at the disk root. Output bytes use the HDD's existing `sha256/` tree. A later backup can add evidence without replacing the earlier inventory.

**Failure or interruption:** retain originals. Check `error.details.unfinished` and `reason`; restore access or reconnect the correct disk and explicitly repeat the original command. Nothing waits for insertion. Matching objects are reusable, and conflicts are not overwritten. If a disk object disagrees, preserve both copies, investigate and use another qualified disk rather than deleting evidence. Even a successful backup is not a prune command; apply the [separate Source protection and authorization rules](source-storage.md#plan-local-cache-reclamation).
