# HDD identity uses a matching marker without confirming actual OS Volume UUID.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Removable media matching requires both OS-reported Volume UUID and a strict root marker. The passed CLI regression in `tests/03-blob-mirrors-cli.test.ts` injects isolated OS volume output: matching pair, mismatched OS UUID, mismatched marker, and marker-only candidate. No real removable media were accessed.
