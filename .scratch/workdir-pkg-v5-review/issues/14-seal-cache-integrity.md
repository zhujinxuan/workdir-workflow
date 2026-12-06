# A Store hit with missing or corrupt output retires the Draft.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Seal verifies existing Store identity, Recipe, and physical contents before cache reuse. The passed CLI regressions in `tests/05-witness-purity-selfcheck.test.ts` distinguish an intact hit from corrupt/missing content and retain the Draft on refusal.
