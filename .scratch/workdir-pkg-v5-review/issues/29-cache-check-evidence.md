# Require honest durable Self-Check evidence before retiring a Draft on immutable Store reuse.

Type: bug
Status: withdrawn

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Disposition

Spec re-review withdrew the finding after reconciling the intact-cache short-circuit and immutable Store evidence (spec lines 156–160; decision 04 lines 50, 57, 68–71, 77). The current Draft check runs against verified cached bytes. Success returns the current receipt in CLI JSON, reuses the Package byte-for-byte, and retires the Draft; failure keeps the Draft. The immutable Manifest records its installation receipt, not subsequent checks. `references/recipe.md` documents retaining the CLI receipt or authoring a real terminal Verify against an existing Build for durable new evidence; a Verify cannot consume a Verify. No refusal or shadow ledger was added.
