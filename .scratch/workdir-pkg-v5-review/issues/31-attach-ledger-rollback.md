# Roll back a newly created Verify Link if its ledger publication fails.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

The Delivery lock covers both Link creation and ledger publication. An injected ledger write failure in the public CLI regression leaves the original YAML unchanged, removes the new unrecorded Verify Link without touching its target, and permits a retry.
