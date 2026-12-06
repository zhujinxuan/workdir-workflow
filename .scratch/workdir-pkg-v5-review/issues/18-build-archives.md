# Build Seal accepts redundant packaged archives beside expanded files.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Build Seal rejects packaged archive output in favor of expanded files; Verify remains free-form. The role distinction is covered by the passed public Seal regressions in `tests/04-draft-runner-seal.test.ts`.
