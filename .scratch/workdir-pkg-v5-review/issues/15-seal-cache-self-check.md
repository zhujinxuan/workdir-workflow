# Cache hits omit requested Self-Check and retire Drafts whose checks would fail.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Current Draft Self-Check runs against verified cached outputs and reports its receipt without rewriting the existing Manifest. The passed CLI regressions in `tests/05-witness-purity-selfcheck.test.ts` prove a failed check retains the Draft and that Recipe execution is not repeated.
