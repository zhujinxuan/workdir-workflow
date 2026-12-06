# Source ingest hashes a file then rereads it for install, admitting drift under stale identity.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Ingest hashes and publishes the same staged Source bytes. The passed mutation-at-copy CLI regression in `tests/02-identity-ingest-blobs.test.ts` proves Manifest, CAS and Source output describe that installed snapshot.
