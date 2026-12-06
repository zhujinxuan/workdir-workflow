# Preflight digest-specific frozen Ingest paths before even creating an OS temporary snapshot.

Type: bug
Status: resolved

Review base: `7eaf0ecd54`.

Acceptance: Prove the behavior through the CLI on an isolated temporary filesystem.

## Evidence

Ingest computes read-only Source digests and checks every digest-specific cache and online mirror destination before creating scratch. Private snapshots must match the entire digest plan before publication; late Source drift returns typed Exit 3 `SOURCE_CHANGED`, leaves originals and managed storage untouched, and can be retried with the updated bytes.

The File/CLI regression deliberately blocks scratch creation in a fixture temporary root. Both frozen later-address cases passed (`bun test tests/02-identity-ingest-blobs.test.ts -t 'before creating OS scratch'`); the late-change and valid retry case passed in the broader Source/mirror run.
