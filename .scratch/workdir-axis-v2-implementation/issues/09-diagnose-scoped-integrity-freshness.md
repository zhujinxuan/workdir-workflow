# 09: Diagnose integrity and freshness across scoped dependencies

**What to build:** Agents and analysts can use one read-only doctor to understand integrity, evidence and freshness throughout a root, axis or selected-result dependency closure.

**Blocked by:** 06 — Bind command methods and verification evidence; 07 — Capture and reconcile independent human reviews; 08 — Branch and continue axes with followed or pinned intakes

**Status:** ready-for-agent

- [ ] Root, axis and selected-result `status`/`doctor` forms render the same structured findings through human and JSON output.
- [ ] Follow edges compare current revisions transitively, pins prune only upstream freshness, and historical pinned closures retain integrity and required-evidence checks.
- [ ] Unpublished fingerprints, publication/verification/evidence bytes and review/intake provenance produce distinct stale, integrity, verification, unknown and review findings.
- [ ] Findings include stable code, severity, scope/target, subject, expected/actual values, dependency path, reason, required action and root-cause links.
- [ ] Informational findings permit exit `0`, scope-blocking findings and immutable integrity failures exit `1`, and unreadable/corrupt workflow state exits `4`.
- [ ] Doctor executes no arbitrary code and leaves every file and metadata value unchanged; unrelated axes remain visible in root scope.
- [ ] Scenario tests cover follow update, consumer pin, evidence loss, immutable corruption, late review, cascaded root causes and independent side axes.
