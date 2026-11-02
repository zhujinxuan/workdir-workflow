# 05 — Decide freshness evidence and scoped delivery readiness

**Type:** grilling
**Status:** resolved
**Blocked by:** 03, 04
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [workdir axis v2 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first; it is the sole store of already-confirmed decisions. Do not reopen settled product decisions without a concrete contradiction and user approval.

HITL decision ticket: requires human-in-the-loop grilling with the user; agents may prepare evidence but the user settles the choices.

Blocked by [03 — Decide canonical identities and persisted axis relationships](03-persisted-model.md) and [04 — Decide immutable publication and editable review storage](04-publication-review.md): freshness evidence attaches to the settled identities and the published/review storage format; unblocked when both are resolved.

## Question

What freshness evidence exists, what invalidates it, and when is a selected deliverable genuinely ready for managed delivery? Concretely:

- the evidence records connecting exact inputs, member bytes, contracts, validator and environment to a published revision;
- how tracked-current versus pinned revisions are represented, and how staleness propagates transitively through required dependencies;
- distinguishing an unintegrated new result from a stale final artifact;
- required-dependency closure and review readiness as delivery preconditions;
- what on-disk changes invalidate recorded evidence;
- how the CLI reports actionable blockers (which file/result is stale, why, and what refresh/reintegration is needed).

Choose the evidence model and readiness rules here without writing the specification text for them.

## Agreed inputs (settled, do not reopen)

- Missing verification/freshness evidence is reported as unknown/not verified — never healthy; all-main conversion invents no evidence.
- Automatically following upstream detects staleness; refresh/reintegration/rebuild is required before use or delivery — no immediate background computation, no background scheduler.
- Managed final delivery is blocked on: a missing required integration, stale required inputs, or final artifacts not rebuilt from current integrated revisions. Explicit pins determine expected revisions; unrelated branches do not block.
- Freshness/provenance checks alone cannot prove report contents; result-specific verification must cover the important numerical/textual invariants. Gates apply to managed delivery, not arbitrary manual file copying.
- One read-only doctor validator serves whole-workdir overview, axis-level diagnosis and selected-deliverable gating; scoped checks trace required cross-axis dependencies; shared checks also run automatically in the managed final-delivery gate. No silent repair, recomputation, unpinning, integration or publication.
- Verification runs explicitly in recorded environments using existing validators before publication.

## Unresolved decisions (this ticket)

- Concrete evidence record format/contents and their linkage to inputs, bytes, contracts, validators and environment.
- Representation and comparison rules for tracked-current versus pinned revisions, including transitive staleness computation.
- The on-disk invalidation rule set: which changes (member bytes, inputs, contracts, environment) mark which evidence stale.
- Exact unintegrated-result versus stale-artifact semantics for readiness.
- Doctor/CLI blocker output shape and the shared-enforced-gate rule set.

## Not asked here

Whether missing evidence counts as healthy (settled: no), whether a scheduler refreshes in the background (settled: no), or whether doctor repairs (settled: read-only).

## Comments

- **2026-11-01 — Q1 accepted:** revision-bound contracts declare required verification check IDs. Immutable per-check records name the full revision ID and producer manifest hash, check ID and outcome, verifier code/command/environment, and evidence-file hashes. Producer inputs, members, README/contracts, method and environment remain bound transitively through the referenced manifest rather than duplicated. Every required check must pass; missing evidence is unknown and blocks managed delivery.
- **2026-11-01 — Q2 accepted:** follow edges resolve the source result's explicit `current_revision`; pins resolve their exact selected revision. A pin stops upstream current-revision movement from propagating through that edge, but the selected historical dependency closure still receives integrity and required-evidence checks. Follow-edge mismatches propagate transitively.
- **2026-11-01 — Q3 accepted:** required human review binds the exact selected delivery revision. Every captured intake for that required review must be resolved, including later intakes; acceptance never carries silently to a new revision. Uncaptured live edits are informational rather than an automatic blocker.
- **2026-11-01 — Q4 accepted:** an unpinned delivery target selects the result's explicit `current_revision` and requires an integration for that exact output revision. It never falls back to an older integrated revision when current is unintegrated. Pinned targets select their exact revision and also require integration.
- **2026-11-01 — Q5 accepted:** unpublished same-axis handoffs use consumer-recorded content fingerprints: producer step and declared output name plus canonical relative paths, lengths and SHA-256 digests for the consumed files. Doctor compares current producer bytes with those fingerprints; publication manifests bind the same descriptors. No synthetic publication, revision ID, current pointer or generation counter is introduced.
- **2026-11-01 — Q6 accepted:** changed, missing or unexpected immutable publication, verification, evidence or intake bytes are integrity findings; absent required evidence is unknown; upstream current-revision movement is staleness. Later working-source, installed-tool or environment changes do not retroactively invalidate intact historical evidence.
- **2026-11-01 — Q7 accepted:** readiness is derived on every doctor/managed-gate run and never persisted as a readiness stamp. Unintegrated means the selected output lacks a required integration; stale means an integration exists but a followed expected revision or step-output fingerprint differs in its required chain. Integrity, verification failure, unknown evidence and unresolved review remain distinct blocker classes.
- **2026-11-01 — Q8 accepted:** doctor and managed delivery share structured findings containing stable code, severity, scope/target, canonical subject or path, expected versus actual values where applicable, dependency path, reason and required action. Human and machine output render the same findings; downstream cascades reference root causes. Exact command names, output modes and exit codes remain ticket 08.

## Answer

Verification evidence consists of immutable per-check records keyed to the revision-bound contract's required check IDs. Each record names the full revision ID and producer manifest hash, check outcome, verifier code/command/environment and hashed evidence files. The referenced producer manifest supplies the exact input, member, README/contract, method and environment linkage without duplicating its hashes. A selected revision is verified only when every required check has intact passing evidence; missing evidence remains unknown, and a failed check is a verification blocker.

Freshness compares exact expectations with recorded dependencies. Followers expect the source's explicit `current_revision`; pins expect their selected revision. Follow mismatches propagate transitively through the required dependency chain. A pin prunes freshness propagation above that edge but never bypasses integrity or evidence validation of the pinned historical closure. Ordinary unpublished step inputs record producer step/output identity and canonical file fingerprints (relative path, length and SHA-256); changed current bytes make consumers stale, and later publication manifests bind the same fingerprints.

An unpinned delivery target selects its result's `current_revision`; a pinned target selects its exact revision. Both require an immutable integration binding the selected output to its expected inputs, with no fallback to an older integrated revision. Readiness is recomputed by doctor and the managed-delivery gate, never stored. An unintegrated selected output is distinct from a stale integrated output whose followed revision or fingerprint no longer matches. Managed readiness requires the complete scoped closure to have sound integrity, passing required verification, current expected dependencies and satisfied review checkpoints; unrelated axes remain excluded.

Changed, missing or unexpected immutable publication, verification, evidence or intake bytes are integrity failures, not staleness. Missing required evidence is unknown; upstream movement is stale; failed verification and unresolved review are separate blockers. Later working-source, tool or environment changes do not retroactively invalidate evidence for an intact immutable revision. Required review acceptance is exact-revision-bound and requires every captured intake to be resolved; uncaptured live edits remain informational.

Doctor and the managed gate emit the same structured actionable findings: stable code, severity, scope/target, canonical result/revision or step-output/path subject, expected and actual values where applicable, dependency path, reason and required action. Cascading findings identify their root cause. The gate refreshes, integrates, rebuilds, verifies, resolves reviews or restores bytes only through explicit workflow actions—never through doctor. Exact CLI commands, rendering modes and exit semantics remain ticket 08.

