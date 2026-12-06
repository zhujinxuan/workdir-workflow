# Preflight cache, mirror, and actual Source output paths before any Blob mutation, including linked ancestors.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

Ingest, push, pull, and prune preflight the actual candidate CAS, mirror, and output paths before changing managed storage. Tests 02/03 protect linked destinations and confirm no partial mutation when a later candidate encounters freeze. Read-only lookups remain available.
