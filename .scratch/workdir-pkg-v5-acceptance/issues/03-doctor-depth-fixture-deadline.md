# Give the Doctor depth integration fixture its own deadline

Type: bug
Status: resolved

The final full `bun test` passed 125 tests; the Doctor depth and linked-directory fixture alone took 5278.52 ms and exceeded Bun's default 5 s deadline. The fixture launches many real CLI subprocesses before checking Doctor's read-only and non-traversal behavior.

Acceptance: Give the full fixture a bounded, test-local integration deadline. Preserve all CLI and filesystem snapshot assertions and retain an explicit short deadline for the Doctor subprocess that checks recursion safety. No production or global timeout changes.

## Evidence

The depth fixture uses the existing 30 s integration-test convention. Its Doctor child processes are separately capped at 5 s, so slow subprocess setup does not obscure the traversal guard. No assertions, global settings, or production files changed.

- Focused Doctor depth test: 1 passed, 0 failed, 11 assertions (5.12 s for the suite).
- `bun run typecheck`: passed.
