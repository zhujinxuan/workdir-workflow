# Keep required secret values out of saved and emitted Self-Check diagnostics.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

Self-Check redacts exact declared secret values before byte-tail truncation, including diagnostics on failure. It suppresses a stream if a marker substitution could itself disclose a declared value. Test 05 covers success, failed JSON/human checks, a truncation boundary, overlapping values, marker collision, and the persisted Manifest.
