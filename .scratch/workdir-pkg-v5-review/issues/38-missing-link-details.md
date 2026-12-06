# Make the LINK_TARGET_MISSING producer and strict schema agree in JSON and human modes.

Type: bug
Status: resolved

Review base: `7eaf0ecd54`.

Acceptance: Prove the behavior through the CLI on an isolated temporary filesystem.

## Evidence

The strict `LINK_TARGET_MISSING` schema admits the Link creation producer's exact `{ targetPath }` variant without weakening the two repair variants. Removing a fixture Build's `out/` makes Delivery create emit the same Exit 3 precondition and diagnostic in both modes, with typed JSON details and no leftover Delivery.

`bun test --timeout 15000 tests/13-current-slot-review.test.ts tests/13-delivery-review.test.ts`: 13 passed.
