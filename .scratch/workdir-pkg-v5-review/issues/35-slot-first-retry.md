# Permit explicit retry after a first Current Slot publication is interrupted before the active selector is committed.

Type: bug
Status: resolved

Review base: `7eaf0ecd54`.

Acceptance: Prove the behavior through the CLI on an isolated temporary filesystem.

## Evidence

With no active selector, the exact local pending public alias can be reused by explicit `slot set`; repair cannot infer a committed generation. The CLI regression terminates after creating the public alias, confirms repair refuses to select the orphan, then explicitly sets a different Package. The retry retains the alias, publishes the chosen bytes, and omits `previous_pkg_id`.

`bun test --timeout 15000 tests/13-current-slot-review.test.ts tests/13-delivery-review.test.ts`: 13 passed.
