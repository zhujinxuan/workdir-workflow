# Hosted execution is not bound to the resolved checkout and lock.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

Hosted uv/repo execution uses the checkout mapped from the logical repo ID and uv's locked environment. Active Recipe docs describe cwd and command semantics; the passed hosted CLI fixtures in `tests/04-draft-runner-seal.test.ts` check resolved checkout behavior without hashing host paths.
