# Repair trusts a claimed manifest package ID rather than recomputing it.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Repair recomputes Package Identity and validates recorded hashes before rebuilding Links. The passed forged-ID CLI regression in `tests/13-delivery-review.test.ts` leaves the link unrepaired when the claimed ID and actual identity disagree.
