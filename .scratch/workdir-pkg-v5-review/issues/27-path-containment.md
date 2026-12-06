# Consolidate duplicated canonical path containment without changing seam-specific validation.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

Blob, Delivery, Doctor, and Viewer use one lexical containment primitive. Callers retain distinct canonicalization and filesystem trust checks. The passed CLI and HTTP containment cases in suites 02/03, 07–10, and 13 continue to reject protected or escaped paths.
