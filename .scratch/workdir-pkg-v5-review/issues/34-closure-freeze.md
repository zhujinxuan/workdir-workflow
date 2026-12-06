# Preflight the complete Source closure before Draft run, Seal, or Closure Copy makes the first managed write.

Type: bug
Status: resolved

Review base: `7eaf0ecd54`.

Acceptance: Prove the behavior through the CLI on an isolated temporary filesystem.

## Evidence

Draft run and Seal resolve and preflight all Source Inputs before hydration. Closure Copy plans the entire lineage, including reused packages and destination cache paths, and reserves collision-safe Store names before any hydration or staging. Its CLI regressions cover a late frozen Source output, a reused Source, a frozen destination cache, and a same-prefix Store collision. A freeze refusal leaves earlier dehydrated Sources, the Draft, and Store staging untouched.

Strict typecheck passed. The final targeted run across tests 02–06 and both 13 suites passed all 76 tests.
