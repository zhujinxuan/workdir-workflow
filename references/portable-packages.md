# Publish and recover an exact Package

**Check the scope before pushing.** Without a Package argument, `pkg push` starts a [whole-root round](manual-push.md), even from a Case. For a limited authorization, use `pkg push <pkg_ref>` in the exact Case. This publishes only the pinned Source, Build or terminal Verify and its actual inputs across hosts. A slot selecting one file still requires the whole upstream Package. It does not follow revision history or downstream links.

Neither scope writes an HDD mirror, adopts a Project baseline or starts a Recipe. Publication alone does not prove handoff. Check [source catalog freshness](publication-catalog.md) separately from the exact commit.

## Configure RustFS

The managed `blobRemote` store must end in `wpkg-blobs`. Its sibling `wpkg-packages` contains records and publication commits. Set a stable `hostId` on the producer. `packageRemote.sources` lists the allowed origin IDs, in search order. Configure the original archive stores too if the Source uses [registered photos](source-storage.md).

Example producer configuration (replace the local root, bucket, prefix and environment variable names as appropriate):

```json
{
  "defaultRoot": "/data/workdirs",
  "hostId": "asus",
  "blobRemote": {
    "endpointEnv": "WPKG_S3_ENDPOINT",
    "credentials": {
      "accessKeyIdEnv": "WPKG_S3_WRITER_ID",
      "secretAccessKeyEnv": "WPKG_S3_WRITER_SECRET"
    },
    "managedStore": "managed",
    "stores": {
      "managed": { "bucket": "example", "prefix": "data/wpkg-blobs" },
      "photos": { "bucket": "example", "prefix": "data/field-survey-photos" }
    },
    "fspBackends": { "rustfs": "photos" }
  },
  "packageRemote": {
    "sources": ["asus", "e14"],
    "receiverCredentials": {
      "accessKeyIdEnv": "WPKG_S3_READER_ID",
      "secretAccessKeyEnv": "WPKG_S3_READER_SECRET"
    }
  }
}
```

Use the S3 HTTP(S) origin, not a mount path. Provide secrets through the named environment variables only. Each credential block also accepts `sessionTokenEnv`. The producer needs conditional creation and digest lock permissions, and a separate explicit receiver read configuration for independent proof. The reader needs direct GET access to the records, commits and outputs, including reliable absence responses. A denial does not establish absence.

**Read-only machine:** set its own `defaultRoot`, omit the producer's `hostId`, put only the reader credential block in `blobRemote.credentials`, and omit `packageRemote.receiverCredentials`. Keep `packageRemote.sources` and the matching store mappings. No producer credentials, local index, photo database or shared filesystem are needed.

## Publish

From the exact Case, first complete local `pkg verify` onboarding if the binding is not already pinned. Confirm its preconditions only after stopping legacy writers, draining writeback and checking the affected objects directly. Push does not attest these for you.

```sh
bun-wpkg pkg push <pkg_ref> [--case <case-dir>] --json
```

Select a Package ID, unique prefix or Store directory name. Retain the returned `hostId`, full `pkgId` and full `recordId`. One ID alone is not an exact reference. Inspect `history`, `current`, `checkedAt`, `transfers` and `unchecked` in `data` or `error.details`. A queued or uploaded-but-unverified transfer is not a publication. Retry the same pinned selection after an interruption; the command checks the existing commit and bytes before filling gaps. It will not overwrite conflicting objects or create a managed copy for an unavailable registered original.

Each upstream Package commits separately before the selected root. Pushing a Build does not publish a Verify that reviews it; select that Verify explicitly. A Verify cannot be a compute input. `records` lists per-record IDs, origin, role, input bindings, check time and status. If an input fails, `blockedBy` identifies the immediate blocker and `affected` traces slots from the selected root. Other successful commits remain available. Restore access or missing originals, then retry the same selection. A missing commit referenced by a published dependent needs investigation, not a new substitute record.

## Check and fetch

For a complete, computable Case use [Case restoration](restore.md). Fetching a file is not a substitute.

Use both complete lowercase `sha256:` IDs. `--host` targets one allowed origin. Without it, the command probes exact commit keys in the configured source list, not the whole bucket.

```sh
bun-wpkg pkg check <pkg_id> <record_id> [--host asus] --metadata-only --json
bun-wpkg pkg check <pkg_id> <record_id> [--host asus] --json
bun-wpkg pkg fetch <pkg_id> <record_id> [--host asus] --path 'survey/wind.csv' --to ./wind.csv --json
```

Metadata-only follows the exact cross-host bindings, checks each publication and recovery archive, and lists Manifest paths without downloading outputs. Full check also verifies output sizes and SHA-256 throughout the closure using direct receiver reads. To fetch from any upstream Package, use its own full ID pair and origin from `records`. Fetch verifies the closure metadata and only the requested file, using a path relative to that Package's `out/`. The parent directory must exist and the destination must be new. It does not create a Store entry or certify the whole package.

`history: published` means a matching commit was observed; subsequent loss or corruption of bytes does not erase it. `unpublished` requires an explicit absence response at the exact keys. `unknown` requires investigation, not a blind write. `current: recoverable` is a point-in-time observation, not permission to prune. Missing objects, conflicting bytes, denied access and unavailable service require different responses; review the reason and unverified scope before proceeding.
