# Archive I/O and timeline parsing change independently of delivery orchestration.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Extracted archive I/O and authored timeline parsing to focused modules with direct caller imports. The archive CLI regressions and the authored timeline HTTP regression in `tests/13-delivery-review.test.ts` passed.
