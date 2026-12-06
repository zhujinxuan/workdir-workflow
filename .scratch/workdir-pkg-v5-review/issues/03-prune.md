# Case-scoped prune chmods retained links and overstates reclaimed cache bytes.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Case-scoped prune removes only the selected materialization without making retained hardlinks writable or counting retained bytes as reclaimed. The passed CLI regression in `tests/03-blob-mirrors-cli.test.ts` checks inode identity, mode, link count, and reclaim accounting.
