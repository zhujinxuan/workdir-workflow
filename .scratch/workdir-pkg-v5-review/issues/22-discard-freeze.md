# Refuse recursive Draft removal before touching any nested frozen tree.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

Draft discard and Seal preflight all actual recursive removal targets before cleanup. Draft run preflights the out tree it would clear. Test 04 preserves both earlier siblings and nested frozen files, and proves removing a directory alias never walks or removes its target, including a Windows junction.
