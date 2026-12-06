# Blob route duplicates the shared GlobalFlags and CommandSuccess contracts.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Blob routes now use the shared `GlobalFlags` and `CommandSuccess` contracts instead of redefining them. Strict typecheck and the public Blob CLI tests passed.
