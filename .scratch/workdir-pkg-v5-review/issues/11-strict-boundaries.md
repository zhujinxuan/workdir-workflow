# Case/Ingest/Blob, CLI error details, persisted Source Recipe, and tests bypass structured validation.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Concrete result schemas validate Case, Ingest, and Blob output; recursive JSON and known code-specific details validate CLI envelopes. Source Recipe serialization validates the same strict persisted schema used by readers. Existing test assertions parse typed schemas instead of trusting `.data` casts. Strict typecheck and the local CLI regressions passed; the specific malformed Source Recipe test confirms Case Doctor's typed blocker details, Closure Copy's structured Exit 4 refusal, and no Store output on failure.
