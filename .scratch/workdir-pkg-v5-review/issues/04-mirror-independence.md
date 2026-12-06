# A mirror aliasing CAS can authorize removal of the only blob copy.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

A mirror must be independent of the local CAS at the canonical path and file-identity levels. The passed alias and shared-file CLI regressions in `tests/03-blob-mirrors-cli.test.ts` prove a local-only blob cannot authorize its own eviction.
