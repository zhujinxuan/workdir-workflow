# Help and canonical ancestry bypass permanent freeze, including Delivery Retitle and missing descendants of aliases.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

`wpkg` refuses frozen working directories before Stricli dispatch, including help. The shared path guard checks lexical paths and canonical ancestors, even when the requested descendant has not been created. Delivery/Package Retitle preflights the actual metadata/README targets. The CLI tests cover refused help, alias-target Case creation, and aliased Delivery Retitle with unchanged fixture trees and evidence.

`bun test tests/01-scaffold-and-freeze.test.ts tests/13-current-slot-review.test.ts`: 10 passed.

The final CLI rerun also passed explicit `delivery:` lookup and Draft creation through an aliased Case `drafts/` directory, with no fixture changes.
