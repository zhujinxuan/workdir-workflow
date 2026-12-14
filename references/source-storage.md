# Source Blob Cache and mirrors

`bun-wpkg pkg ingest` copies authoritative inputs without moving or altering originals. It hashes inputs read-only, checks the exact cache and participating mirror destinations, then stages the inputs and verifies that each copy matches the planned hash and size. If a file changed between planning and staging, ingest refuses without publishing the batch. Finish writing all inputs, then retry; ingest does not take an atomic snapshot of a directory. Files deduplicate by SHA-256 under `<workdirs-root>/.wpkg-blobs/sha256/`; same-volume Source outputs use read-only hardlinks (`+R` on Windows, `0444` on POSIX). Treat every Source materialization as read-only. Build and Verify outputs are not managed by this cache.

- The [local wpkg config](../SKILL.md#run-wpkg) can override the default 10 GiB LRU target with `blobCache.budgetBytes`. Omit `mirrors` if you have none. A RustFS mirror is online only with its `.keep` sentinel (optional `mirrors.rustfsKeepPath` override). A removable mirror needs the configured Volume UUID as reported by the OS and the same `mirror_uuid` in a regular `.wpkg-mirror.json` at the mount root. Use the volume GUID reported by `mountvol` on Windows, the filesystem UUID reported by `findmnt -o TARGET,UUID` on Linux, or `Volume UUID` from `diskutil info` on macOS. Drive letters and markers alone are not stable identifiers. `WPKG_MIRROR_SCAN_DIRS`, if set, limits the mount paths considered; it cannot supply a Volume UUID.
- **Choose the write policy before ingest.** `bun-wpkg pkg ingest <slug> --from <path> --local-only` skips mirror discovery and writes, even for a reused Source. Use this for per-blob RustFS transfers and already archived photos. It does not exempt the Package from a later explicit mirror push.
- Without `--local-only`, ingest copies missing blobs to online mirrors and can succeed while offline. `bun-wpkg blob status` reports usage, mirror availability, unsynced blobs, and Dehydrated Sources. Run `bun-wpkg blob push [project-or-case]` when a mirror returns. Mirror writes verify the staged copy’s hash and size before publishing it at its content address.
- `bun-wpkg blob prune [--budget <size>] [--case <path>]` can unlink cold Source outputs and reclaim local blobs only when the local bytes match the Manifest and at least one mirror verifies the same hash and size from an independent copy. Prune retains changed materializations and does not follow linked output paths outside managed storage. A mirror root must not alias or overlap the local cache, and another hardlink to a local file is not a backup. Prune leaves Package identity and metadata intact. Case-scoped prune can dehydrate the selected Case while retaining shared cache blobs and keeping all other materializations read-only; retained bytes are not reported as reclaimed, so the result can be partial.
- `bun-wpkg blob pull <case-or-pkg-ref>` restores local outputs from verified bytes. Draft run, Seal, and Closure Copy can pull when they need a Dehydrated Source; if required bytes cannot be recovered, restore mirror access or supply the missing authoritative input in a new Source instead of patching its Store directory.
- Ingest, push, pull, and prune check the actual paths they could change, including linked ancestors of missing destinations. If any is in a frozen v1–v4 tree, the command refuses before writing. Ingest checks digest-specific cache and mirror destinations before creating OS temporary snapshots. Using a verified mirror only as a read source is still allowed.
- The Viewer can serve verified bytes from cache or an online mirror without writing cache files, Links, or timestamps. Doctor also reads without writing. Use explicit pull when a local consumer needs materialized files.

## Retrieve one Source blob

Use a complete SHA-256 (64 lowercase hex digits, with or without `sha256:`), not a Package ID. On the receiving machine you need the digest, storage configuration and read access, not the original Case, Manifest or photo database.

```bash
bun-wpkg blob read "$sha256" --to "$new_file" --size "$bytes"
bun-wpkg blob verify "$sha256"
```

`read` verifies as it streams, then publishes to a **new** file in an existing directory. Omit `--size` when unknown. `verify` always reads RustFS itself; it cannot succeed on a local copy. A separate verification costs another full read, with possible request, retrieval and egress fees. Neither command writes to RustFS. With `--json`, inspect the actual location and time, and the reasons for earlier failed attempts. A successful read proves only what was read then.

Add `blobRemote` to the local config. Use the same logical store IDs on both machines. Set the named environment variables outside the config; for temporary credentials, also set `credentials.sessionTokenEnv` to the token variable name. Use the RustFS S3 endpoint, not the web console. The region defaults to `us-east-1`.

```json
{
  "defaultRoot": "./workdirs",
  "blobRemote": {
    "endpoint": "https://rustfs.example.org",
    "credentials": {
      "accessKeyIdEnv": "WPKG_ACCESS_KEY",
      "secretAccessKeyEnv": "WPKG_SECRET_KEY"
    },
    "managedStore": "managed",
    "stores": {
      "managed": { "bucket": "engineering", "prefix": "wpkg-blobs" },
      "fsp-archive": { "bucket": "field-survey-photos" }
    }
  }
}
```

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
