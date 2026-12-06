# Pack destination can overwrite sealed Store and Project evidence.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Pack confines the canonical destination, refuses protected Store/Project locations and recorded bundle paths, and publishes without replacing existing entries. `tests/13-delivery-review.test.ts` passed its CLI cases for protected destinations, including linked ancestors, without changing the existing evidence.
