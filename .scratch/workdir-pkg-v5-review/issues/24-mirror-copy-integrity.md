# Validate staged mirror bytes before publishing a content-addressed blob.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

Mirror writes verify the size and SHA-256 of the staged bytes before publishing. Test 03 proves that a corrupt cache file cannot be published under the Manifest's expected digest.
