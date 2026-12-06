# Pack invents or rewrites sends; prior receipts, evidence and bundles must stay immutable.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Pack no longer writes the ledger. Explicit Dispatch appends actual send facts and hashes the chosen archive; serialized updates preserve prior receipts and reject archive/fact replacement. Passed CLI regressions in `tests/07-delivery-registry-links.test.ts`, `tests/13-delivery-review.test.ts` and the `tests/12-ppu-walkthrough.test.ts` walkthrough verify archive digest/contents, unchanged ledger after Pack, and sequential/concurrent sends.
