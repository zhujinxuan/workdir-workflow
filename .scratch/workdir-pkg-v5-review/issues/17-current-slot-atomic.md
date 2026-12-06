# Slot YAML and exposed output can diverge on failure, interruption, alias conflict or concurrency.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

One managed directory pointer publishes a fully prepared metadata/output generation. Windows retargets its same-type reparse record in a single filesystem operation; POSIX atomically renames the staged symlink. OS-held writer locks serialize predecessor updates and release upon process exit. Readers pin a local generation; project moves repair exact committed junction targets without repurposing ordinary paths. ADR-0010 records the process-crash guarantee and boundaries.

`bun test tests/01-scaffold-and-freeze.test.ts tests/13-current-slot-review.test.ts`: 10 passed, including concurrent promotion, missing target with previous coherent state, real path conflict, and moved junction repair.
