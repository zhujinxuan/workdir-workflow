# Validate fixed-shape error details, including BUNDLE_FACT_MISMATCH.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

Registered the fixed Bundle, Pack, Link parity, and Slot recovery error details. Test 01 checks `BUNDLE_FACT_MISMATCH` rejects missing, malformed, and additional fields. Delivery and Slot CLI suites also passed with the stricter response validation.
