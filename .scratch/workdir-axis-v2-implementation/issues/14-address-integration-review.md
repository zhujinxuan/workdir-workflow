# 14: Address integration review findings

**What to build:** The integrated v4 implementation satisfies the approved specification and repository standards under final code review, including correctness fixes and focused cleanup without new product scope.

**Blocked by:** 13 — Contract to the v4-only runtime and finalize decisions

**Status:** resolved

- [ ] Publication manifests bind exact published-input revisions, and branch followers cannot resolve revisions outside the inclusive source-anchor eligibility contract.
- [ ] Lock quarantine rechecks operation identity so concurrent recovery cannot create two writers.
- [ ] Import installation/recovery cannot leave unowned partial final-path bytes, and conversion validates the candidate before committing it.
- [ ] CLI output/exit behavior matches the human-default, JSON, gate and platform-error contracts; failed required checks never publish or advance current.
- [ ] Retired frontend documentation contains no live-board instructions, and scoped status/doctor behavior matches the approved ticket contracts.
- [ ] Remove unused legacy writers, keep recovery v4-only without runtime journal consultation, and reconcile drift documentation with the accepted corrupt-state contract.
- [ ] Resolve concrete duplicated-code and CLI divergent-change findings without changing public behavior.
- [ ] Verification covers every corrected behavior through the public CLI/filesystem seam; no findings are hidden by deleting or weakening tests.
- [ ] Final integration records resolve implementation tickets and reference the relevant ticket numbers in commits.

## Comments

- Sources: integration Spec and Standards reviews on branch `feat/axis-workflow-v4` after ticket 13; findings are recorded in the review agent outputs.
