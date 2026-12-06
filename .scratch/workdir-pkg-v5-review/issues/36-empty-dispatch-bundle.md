# Reject an empty --bundle with equivalent human and JSON usage errors.

Type: bug
Status: resolved

Review base: `7eaf0ecd54`.

Acceptance: Prove the behavior through the CLI on an isolated temporary filesystem.

## Evidence

Dispatch validates a blank bundle before path resolution. The public CLI returns Exit 2 `INVALID_USAGE` with equivalent human and JSON diagnostics, and the Delivery ledger remains byte-identical.

`bun test --timeout 15000 tests/13-current-slot-review.test.ts tests/13-delivery-review.test.ts`: 13 passed.
