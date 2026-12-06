# Before unlinking a Source output, verify actual bytes against the mirrored Manifest entry.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

Prune checks the actual output by verified inode or size and digest, counts retained drift, and leaves changed bytes and out-of-scope linked paths untouched. Test 03 covers a changed Source output while its original digest is independently backed up.
