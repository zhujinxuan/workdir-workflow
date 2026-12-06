# Self-Check can change sealed output after hashing; final identity and side effects must stay correct.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Seal runs Self-Check against staged Package files, verifies their post-check parity, and refuses mutated witnessed bytes. A failed assertion or mutating check leaves the original Draft and witness intact. The passed CLI regressions in `tests/05-witness-purity-selfcheck.test.ts` preserve those bytes and avoid repeating Recipe side effects.
