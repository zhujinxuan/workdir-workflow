# Emit a strict JSON success envelope for help under --json.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

Successful `--help --json` and `--version --json` preserve Stricli's informational text under `data.text` in a single strict envelope. Test 01 compares both root and nested help and version output with the unchanged human output.
