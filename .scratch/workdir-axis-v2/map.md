# Workdir axis v2 — technical decision map

**Labels:** wayfinder:map
**Baseline:** [workflow-baseline.md](workflow-baseline.md) — the confirmed prerequisite for every ticket here; it is the sole store of already-confirmed workflow decisions. Read it before any ticket work.

## Destination

Purpose: chart the remaining **technical** decisions that stand between the settled axis-workflow choices and an implementation-ready workdir axis-v2 specification. One map, eight separate tickets under `issues/`. No spec writing, no implementation, no implementation-ticket decomposition in this effort.

## Notes

- **User sequence:** read [workflow-baseline.md](workflow-baseline.md) first; then pick the frontier ticket — scan `issues/` for files that are open, unblocked (every listed blocker `resolved`) and unclaimed; first by number wins. Do not rely on any open-ticket index here; the scan is the source of truth.
- **Skills:** every decision-ticket session reads both `grilling` and `domain-modeling`; research sessions read `research`. Consult `workdir-workflow` and `codebase-design` for existing contracts and seam decisions.
- **Ticket kinds:** the two research tickets are AFK evidence audits — they cite primary sources and record limits, never design choices; the six grilling tickets are HITL and need the user to settle the choices. Claim a ticket (`Status: claimed`) before starting work; on resolution append the answer under `## Answer`, set `Status: resolved`, and append a one-line gist + relative link to Decisions so far below.
- **Concurrency ownership of this map:** the map file is shared — append to Decisions so far only when resolving a ticket, one line per decision, and never rewrite other writers' lines. Each ticket file is owned by its claimant.
- **Agreed versus unresolved:** already-confirmed product decisions live in the baseline and in each ticket's "Agreed inputs" section; only each ticket's "Unresolved decisions"/"What to establish" section is open. Do not re-open user decisions without a concrete contradiction and explicit user approval.
- **Environment deviation:** this skill directory is **not** a Git repository (`git rev-parse` observed fatal). Research branches are unavailable; findings are recorded as isolated files under `research/` (see [research/README.md](research/README.md)). Do not initialize Git and do not move anything.

## Decisions so far

- [Audit current persistence and mutation contracts](issues/01-current-contract-evidence.md): current parser/serializer and write paths expose field-loss and whole-file concurrency risks; primary-source findings and runtime limits recorded.
- [Audit historical data and frontend retirement boundaries](issues/02-boundary-evidence.md): mixed historical references/shared sources and actual package service seams are documented; external consumers, startup and event-retention limits remain explicit.
- [Decide canonical identities and persisted axis relationships](issues/03-persisted-model.md): format v4 fixes stable IDs and explicit paths, branch/continuation lineage, step-output versus published-result boundaries, input+method+output revision hashes, consumer pins, immutable integrations and explicit delivery targets.
- [Decide immutable publication and editable review storage](issues/04-publication-review.md): self-contained staged revision copies, explicit current selection, canonical method/evidence links, registry-anchored review provenance and immutable intake snapshots, cryptographic integrity checks and retained visible history.
- [Decide freshness evidence and scoped delivery readiness](issues/05-freshness-readiness.md): per-check immutable evidence, exact follow/pin comparisons with pin-pruned freshness, hashed unpublished handoffs, derived scoped readiness and structured actionable blockers.
- [Decide concurrent mutation and crash-consistent delivery protocol](issues/06-transaction-protocol.md): soft lease-aware exclusive-create lock files, short revalidated commits, registry-last publication/integration/delivery, explicit orphan recovery and portable per-platform primitive conformance.
- [Decide lossless conversion and frontend retirement cutover](issues/07-conversion-retirement.md): journaled source-hash-checked atomic conversion with verbatim legacy invariants, a retained standalone converter, clean live-frontend retirement and archived event history.
- [Decide observable CLI contracts and specification handoff criteria](issues/08-cli-handoff.md): canonical lifecycle command groups, cwd/explicit selectors, universal JSON and exit semantics, complete scenario matrices; ready for specification with platform and external-consumer limits explicit.

## Not yet specified

No additional fog is identified beyond the child tickets. Newly exposed constraints may produce further decision questions as evidence arrives; sharp questions belong in tickets, not duplicated here.

## Out of scope

Generated HTML design/build; specification authoring; implementation or implementation-ticket decomposition; live legacy repairs or data migration; speculative retries, telemetry, schedulers or other automation; reopening confirmed workflow choices without a concrete contradiction and user approval.
