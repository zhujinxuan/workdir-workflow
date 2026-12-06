# UI counts packages referenced by other Deliveries or Current Slots as discarded trials.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Global Delivery and Current Slot references protect prior revisions from trial folding without broadening the active Delivery selection. Passed HTTP (`tests/09-viewer-http.test.ts`) and UI-state (`tests/11-viewer-state.test.ts`) checks distinguish delivered/current revisions from true unreferenced trials and retain explicit overlays.
