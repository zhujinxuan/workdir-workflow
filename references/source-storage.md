# Source Blob Cache and mirrors

**Source ingest and reuse are local only.** `bun-wpkg pkg ingest` copies the specified inputs without moving or altering originals, discovering mirrors or uploading. It hashes inputs read-only, checks the exact local cache destinations, then stages the inputs and verifies each copy against the planned hash and size. If a file changed between planning and staging, ingest refuses without publishing the batch. Finish writing all inputs, then retry; ingest does not take an atomic snapshot of a directory. Files deduplicate by SHA-256 under `<workdirs-root>/.wpkg-blobs/sha256/`; same-volume Source outputs use read-only hardlinks (`+R` on Windows, `0444` on POSIX). Treat every Source materialization as read-only. Build and Verify outputs are not managed by this cache.

- In the [local wpkg config](../SKILL.md#run-wpkg), omit `mirrors` if you have none. A RustFS mount is available for reads only with its `.keep` sentinel (optional `mirrors.rustfsKeepPath` override). A removable mirror needs the configured Volume UUID as reported by the OS and the same `mirror_uuid` in a regular `.wpkg-mirror.json` at the mount root. Use the volume GUID reported by `mountvol` on Windows, the filesystem UUID reported by `findmnt -o TARGET,UUID` on Linux, or `Volume UUID` from `diskutil info` on macOS. Drive letters and markers alone are not stable identifiers. `WPKG_MIRROR_SCAN_DIRS`, if set, limits the mount paths considered; it cannot supply a Volume UUID.
- `bun-wpkg blob push [project-or-case]` copies only Source blobs to admitted online HDDs. Without one online it exits 3. It does not back up Package records. For RustFS, use [Package Push](manual-push.md) or explicit `register` or `backfill` for individual blobs. A missing binding never turns the mount into a write target.
- `bun-wpkg blob prune [--budget <size>] [--case <path>]` can remove cold Source outputs and cached bytes only after matching local content to the Manifest and verifying an independent copy. **Reading the right bytes through a RustFS mount is not enough.** The VFS can return a pending write even when RustFS has no such object. A sentinel, a successful rename, an empty upload queue or a previous `verify` result is not deletion authority.
- Prune retains changed materializations and does not follow linked output paths outside managed storage. A mirror root must not alias or overlap the local cache, and another hardlink to a local file is not a backup. An independently admitted removable mirror still qualifies after a complete hash and size check. Case-scoped pruning retains shared cache bytes still in use elsewhere. Reported savings exclude retained bytes; a partial result is preferable to losing the last copy.
- All active Current Slots in the workdirs root protect their entire upstream Source closure, including Baseline Bundle members. Protection follows the digest across Projects and Cases, even for `--case` pruning. Slot publication and the final local deletion check are serialized. An unreadable active selection or incomplete closure can block eviction. Pruning doesn't pull missing bytes or promote old generations.
- `bun-wpkg blob pull <case-or-pkg-ref>` restores local outputs from verified bytes. Draft run, Seal, and Closure Copy can pull when they need a Dehydrated Source; if required bytes cannot be recovered, restore mirror access or supply the missing authoritative input in a new Source instead of patching its Store directory.
- Ingest, blob push, pull, and prune check the actual paths they could change, including linked ancestors of missing destinations. If any is in a frozen v1–v4 tree, the command refuses before writing. Ingest checks digest-specific local cache paths before creating OS temporary snapshots; blob push checks HDD destinations separately. Using a verified mirror only as a read source is still allowed.
- The Viewer can serve verified bytes from cache or an online mirror without writing cache files, Links, or timestamps. Doctor also reads without writing. Use explicit pull when a local consumer needs materialized files.

## Back up one Package to a removable disk

Use only the disk the user authorized. Configure its `mirror_uuid` under `mirrors.removableHdds` and match the OS volume and marker as above. For older v5 Packages, including previously local-only Sources, [pin the observed baseline](../commands/workdir-inspect.md#establish-a-portable-v5-baseline-writes-evidence) before backup or Push.

```bash
bun-wpkg pkg backup "$pkg_ref" --case "$case_dir" --mirror "$mirror_uuid" --json
```

Check that the selected record and its exact upstream closure were verified on that disk, including original bytes, recovery records, input bindings and any publication and repair evidence. A pointer back to the original archive isn't an independent copy. This command does not publish to RustFS, sync Current Slots or titles, or authorize deletion.

If the disk is missing, wrong or disconnected, or any part is incomplete, report the gaps and retain local originals. Reconnect the correct disk, resolve missing inputs or conflicts without overwriting evidence, then repeat the explicit command. Connecting a disk does not start a backup. Even after verification, [reclaim Source cache](#plan-local-cache-reclamation) only with separate approval.

## Retrieve one Source blob

Use a complete SHA-256 (64 lowercase hex digits, with or without `sha256:`), not a Package ID. On the receiving machine you need the digest, storage configuration and read access, not the original Case, Manifest or photo database.

```bash
bun-wpkg blob read "$sha256" --to "$new_file" --size "$bytes"
bun-wpkg blob verify "$sha256"
```

`read` verifies as it streams, then publishes to a **new** file in an existing directory. Omit `--size` when unknown. `verify` always reads RustFS itself; it cannot succeed on a local copy. A separate verification costs another full read, with possible request, retrieval and egress fees. Neither command writes to RustFS. With `--json`, inspect the actual location and time, and the reasons for earlier failed attempts. A successful read proves only what was read then.

Add `blobRemote` for direct RustFS operations. Keep the same logical store IDs on both machines. Choose **either** `endpointEnv` or a fixed `endpoint` (the RustFS S3 origin, not its web console). Provide the named variables to the `wpkg` process, not just the mount process. For temporary credentials, set `credentials.sessionTokenEnv` to the token variable name. The region defaults to `us-east-1`. For direct access without a mount, omit `mirrors` and `mountBinding`.

```json
{
  "defaultRoot": "./workdirs",
  "mirrors": {
    "rustfsRoot": "D:/mounted/wpkg-blobs",
    "rustfsKeepPath": "D:/mounted/.keep"
  },
  "blobRemote": {
    "endpointEnv": "RUSTFS_ENDPOINT",
    "credentials": {
      "accessKeyIdEnv": "RUSTFS_ACCESS_KEY",
      "secretAccessKeyEnv": "RUSTFS_SECRET_KEY"
    },
    "mountBinding": { "root": "D:/mounted", "bucket": "engineering", "prefix": "shared" },
    "managedStore": "managed",
    "stores": {
      "managed": { "bucket": "engineering", "prefix": "shared/wpkg-blobs" },
      "fsp-archive": { "bucket": "engineering", "prefix": "shared/field-survey-photos" }
    }
  }
}
```

### Bind a mounted mirror for safe local pruning

`mirrors.rustfsRoot` locates the mounted directory for reads and `pull`. To count that mirror for local pruning, bind its mount root to the real bucket and prefix. In the example, adding the relative directory `wpkg-blobs` to `shared` must yield exactly the managed store's prefix `shared/wpkg-blobs` in the same bucket. After switching networks, check that the endpoint reaches the same storage. Don't bind another store just because its keys look similar.

Prune checks the exact managed key directly and reads the full object to compare SHA-256 and size during this run. Missing or inaccessible objects, credentials or bindings prevent pruning on that evidence. A different photo location, even a valid one, doesn't prove the mounted managed object can be restored. Without a binding, ordinary mounted reads still work.

### Read-only local locations

`read` tries the cache, local locations, online mirrors, shared record and managed address, in that order. To change it, set `blobRemote.order` to a permutation of `["cache", "locations", "mirrors", "shared", "managed"]`. An unavailable or corrupt candidate is skipped. The first match ends the search. `verify` only uses `shared` and `managed`.

Keep `blobRemote.locations` on the reading machine. Each key is the full lowercase SHA-256 **without** `sha256:`. Values are ordered lists of exact paths relative to a configured root. For example, an external disk entry looks like this:

```json
{
  "kind": "volume",
  "host": "asus",
  "volume": { "kind": "windows-volume-guid", "id": "2eca078d-5cbc-43d3-aff8-7e8511f60d0e" },
  "path": "field-survey-photos/pano.jpg"
}
```

Use the registering machine's hostname and the OS-reported `windows-volume-guid` or `linux-filesystem-uuid`, not the current drive letter. On another machine, explicitly add the entry's `host` and `volume` pair to that machine's `blobRemote.volumeBindings` array. A missing or ambiguous mount is skipped. No disk marker is created. This does **not** make the disk a writable mirror or authorize `prune`.

For a fixed directory, set `blobRemote.roots` to a mapping such as `{"imports":"D:/imports"}` and use `{"kind":"host","host":"asus","root":"imports","path":"pano.jpg"}` in the same list. A host name restricts local use; it never initiates a remote connection. Neither local location type is published to RustFS.

### Write permissions and concurrency

**Before switching an existing mount to the new policy:** stop all older writers to the managed prefix, allow pending VFS uploads to finish, resolve write-back errors, and check affected objects directly at the intended bucket and prefix. Don't force-unmount or delete the cache to clear a backlog. A new lock cannot coordinate with an old client that ignores it. Leave the managed prefix read-only through the mount; this does not change how `fsp` manages its own separate archive.

Register archived photos **before** considering backfill. An unregistered photo cannot be identified from its SHA-256 alone. Registration refuses a digest already present at the managed content address.

In addition to each action's permissions below, both writers need conditional create and delete access under the managed `locks/sha256/` prefix. No delete access to blobs, records or the archive is needed. Writers take a temporary lock for the digest, recheck the other object's state, and release only their own lock. A busy lock blocks the write. Reads, previews and ordinary ingestion do not acquire locks.

If a writer crashes, there is no automatic takeover. Before an operator removes a stale lock, confirm that no writer on any machine is still working on that digest, check the record and managed object, and identify the exact stale lock. Never delete content to clear a conflict.

### Register an existing `fsp` photo

On the sending machine, bind the actual RustFS backend to its logical archive store, e.g. set `blobRemote.fspBackends` to `{"rustfs":"fsp-archive"}`. Keep the archive separate from the managed root. Do not map an external disk backend to RustFS. Use the exact `backend` and `rel_path` from `fsp`, never a path guessed from dates or short hashes.

```bash
bun-wpkg blob register --backend "$backend" --rel-path "$rel_path" \
  --blake3 "$full_blake3" --sha256 "$sha256"
```

Pass each known digest; omit only unknown ones. Registration reads the original once to compute SHA-256 and size and check the supplied digests. To also ingest a local Source from that download, add `--ingest "$slug" --case "$case_dir"`. Plain `pkg ingest` does not register anything.

Registration requires archive and location-record read access, a metadata check on the managed content address and permission to create a JSON record under the managed `locations/sha256/` prefix. Matching records are reused; conflicting records aren't overwritten. The receiver only needs the shared stores and read access. The record is a lookup hint, **not** another copy or proof the original remains available.

### Preview or backfill an ordinary blob

```bash
bun-wpkg blob preview "$sha256"
bun-wpkg blob backfill "$sha256"
```

`preview` lists candidates and checks registration and target metadata. It can incur request charges. It neither downloads the blob nor probes write access. A same-size object is not proof of matching content. An inaccessible target is not a missing one.

`backfill` is a separate write authorization. It checks the target afresh, verifies a source such as the cache or an online older mirror, and uses **rclone 1.72+** on `PATH` to conditionally create the missing managed object. Allow read access and conditional writes only to the managed content prefix. Registered photos are excluded even if the originals are missing. Do not use a mirror push as a substitute.

An upload receipt means **uploaded, not read back**. Use `read` when you need the bytes or `verify` for an explicit remote check. Retry only the failed digest: existing content is checked, not blindly uploaded again. A conflict requires investigation; backfill never repairs or deletes either copy. These operations do not publish a Package or change the rules for `pull`, automatic restoration or `prune`.

## Queue a transfer on a slow connection

```bash
bun-wpkg blob backfill "$sha256" --enqueue --json
bun-wpkg blob work --background
bun-wpkg blob status --json
```

Enqueue records local intent, not remote availability. Keep the returned `taskId`. Enqueue more than one digest before launching the worker if convenient. `work --background` starts a one-shot drain and returns without waiting for the network. A PID is not a completion receipt. `work` without that flag runs the drain in the foreground.

`blob status` consults only the machine's cache and queue. It shows the observation time, progress, last outcome and retryability, not current remote reachability. In JSON the unprobed mirror `online` flags, `onlineMirrorCount` and `unsyncedBlobCount` are `null`, not zero. For an immediate online check use `blob preview` or `blob verify`.

To fetch missing bytes in advance, use `bun-wpkg blob prefetch "$sha256" [--store <id>] [--size <bytes>]`, then run the worker. The default target is the managed store. For a registered photo, specify its archive store, e.g. `--store fsp-archive`. The worker only accepts data from the selected storage namespace. A verified download populates the local cache, not Package outputs. Use `blob pull` to materialize a Dehydrated Source. Enqueue and prefetch do not count as use.

After a crash or restart, run `blob work` again using the same Workdirs root and storage config. Jobs are local, not part of a Package or a cross-machine handoff. Restore the original endpoint, bucket and prefix before retrying a job; changing the destination requires new authorization. Don't remove the local policy database or the bytes needed for pending work to clear an error.

`blob work --retry <taskId>` runs just that task in the foreground. A successful upload normally stops at `uploaded_unverified`, without an automatic download. Retrying that receipt reads the exact target and verifies it. If the object has disappeared, this **can upload again** after fresh registration and absence checks. Use `blob verify` instead when you intend only to read.

## Plan local cache reclamation

**Reaching the high-water mark only prompts.** `blobCache.budgetBytes` defaults to 10 GiB. `blobCache.lowWaterBytes` defaults to half that amount (5 GiB) and must be nonnegative and strictly lower. The total counts unique local Source digests including protected ones, not duplicate hardlinks, Build or Verify outputs, or the rclone VFS cache.

1. Check `bun-wpkg blob status --json`. At or above the threshold, `watermark.reached` is true. Review the local estimate of protected, potentially reclaimable and possible read-back bytes. A slow link can make direct confirmation expensive.
2. Run `bun-wpkg blob prune` to preview the order. It no longer evicts by default.
3. With the user's explicit approval, run `bun-wpkg blob prune --confirm`. This queues and launches **one** root-wide background round. If already below the high-water mark it does not start a new one. A task receipt does not mean any bytes have been reclaimed.
4. Check `blob status` for the outcome. A round stops at or below low water, or reports what was retained and why. Resume interrupted work with `blob work`; a completed partial round won't keep retrying to force the target.

`bun-wpkg blob prune --plan --json` explains the order without contacting remote storage or removing anything. Use `--case` to narrow the scope or `--budget` for a specific target. The estimate is an upper bound: final verification or a newly active Slot may block removal. `blob prune --budget <size>` is an **immediate manual request**, not a preview.

Protected Slot closures, running consumers and inputs required by pending backfills are excluded before ranking. Each unique digest gets two ranks: fewest successful uses in the past 30 days and oldest last successful use. Lower sums go first. Equal values get their average rank; an equal sum favors the older digest, then the lower hex digest. Without history the count is zero and the cache file's modification time stands in for last use.

Usage is local to this Workdirs root. A successful explicit blob read or a successful Draft execution using a declared Source input counts once per digest per operation. Scans, verification, background prefetch, Doctor and Viewer don't count. This is not a record of every application opening the file.
