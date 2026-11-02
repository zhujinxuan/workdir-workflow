# 07 — Decide lossless conversion and frontend retirement cutover

**Type:** grilling
**Status:** resolved
**Blocked by:** 02, 03, 06
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [workdir axis v2 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first; it is the sole store of already-confirmed decisions. Do not reopen settled product decisions without a concrete contradiction and user approval.

HITL decision ticket: requires human-in-the-loop grilling with the user; agents may prepare evidence but the user settles the choices.

Blocked by [02 — Audit historical data and frontend retirement boundaries](02-boundary-evidence.md), [03 — Decide canonical identities and persisted axis relationships](03-persisted-model.md) and [06 — Decide concurrent mutation and crash-consistent delivery protocol](06-transaction-protocol.md): conversion targets the audited legacy shapes and the canonical model, and the cutover follows the settled write protocol; unblocked when all three are resolved.

## Question

How does the one-time v1→v2 conversion run losslessly, and what exactly is retired when the current frontend goes away? Concretely:

- the deterministic one-way conversion from current/legacy formats to one canonical new model, assigning all recorded steps to the main axis; which preservation guarantees apply to ids, paths, statuses, input forms, outputs, supersession, environment and provenance;
- interrupted-conversion behaviour: what a half-converted workdir looks like and how it is detected/resumed/restarted;
- explicit invariant acceptance criteria the conversion must satisfy (not a migration execution task — this ticket defines the criteria only);
- separation of the retained converter from obsolete steady-state compatibility code (what stays as a maintained tool versus what is deleted once conversion completes);
- exact retirement scope for the current UI/server/notifications based on actual consumers and event-history retention: web routes/assets, server routes (12721/touch/teleport), events.db/startup artifacts — decided on evidence, where unresolved consumer information prevents any claim of safe removal.

## Agreed inputs (settled, do not reopen)

- Existing workflow generation = v1; axis generation = v2; simple one-way v1→v2 conversion assigns all recorded steps to main, and only v2 is operated/maintained afterwards.
- Preserve ids, paths, statuses, inputs, outputs, supersession, environment and provenance verbatim; no inferred historical branches, file moves, invented imports or dependency repair.
- Unregistered directories remain untouched; existing invalid/missing metadata stays unchanged, never silently legitimized; missing evidence stays unknown — conversion invents none.
- Converted main axis may refer to existing root-level steps through ordinary v2 path metadata without moving files and without retaining a v1 reader.
- Missing external-consumer proof must remain unknown, not a declared safe removal.

## Unresolved decisions (this ticket)

- Converter invocation/durability design: interruption detection, resume/restart semantics.
- The invariant acceptance-criteria list (byte/path/status/supersession/provenance invariants).
- Retained-converter versus obsolete-compatibility boundary after cutover.
- Retirement scope per frontend/server component, tied to the boundary evidence on actual consumers and events.db retention.

## Comments

- **2026-11-02 — Q5 accepted:** leave `data/events.db` untouched as archived liveness/activity history. Retirement stops its server and 90-day pruning, maintains no runtime reader, and imports nothing into v4 provenance/readiness; it never becomes authoritative workflow evidence.
- **2026-11-02 — Q1 accepted:** conversion is explicit per workdir and staged. A retained journal holds the original root snapshot, v4 candidate and invariant report. Generation/validation occur outside the lock; the locked commit rechecks the source hash before atomic root replacement. Before replacement the legacy root remains authoritative and conversion may resume/restart; after replacement v4 is authoritative and interruption permits only validation/report finalization, never reconversion. Source drift aborts without changing either root; no conversion-on-read or background conversion.
- **2026-11-02 — Q2 accepted:** conversion acceptance requires an unchanged source until commit; every recorded step exactly once on `main`; verbatim IDs, paths, statuses, input/output strings, supersession, environment and provenance; no normalization/reclassification, invented imports, repaired dependencies, moved files, registered orphans or invented publication/verification/freshness/delivery facts. Existing drift remains visible and need not pass historical readiness. Identical source produces identical canonical v4; v4 parses and old writers refuse it; the retained snapshot/report bind source/output hashes and pre-existing findings.
- **2026-11-02 — Q3 accepted:** retain an explicit standalone legacy/v2/v3→v4 converter with fixtures/tests for late archives. Remove legacy read/write fallback from steady-state v4 core and ordinary CLI; no dual-read, conversion-on-read or v3 writes. Old tools refuse v4 with an upgrade instruction, and v4 tools require explicit legacy conversion. Conversion journals are historical records, not runtime compatibility files.
- **2026-11-02 — Q4 accepted:** cleanly retire the supported live frontend/server: browser assets/routes, feeds, SSE/events, touch, file-serving/teleport/open actions, metadata mutations, `serve` entry and CLI touch notifications. Move reusable scanner/project/derived-feed logic to core/generator seams, update in-package callers/tests/docs, and leave unrelated step-local apps untouched. Stop/disable only discovered running/startup instances; unknown external consumers/startup mechanisms remain explicit. This is a deliberate breaking cutover, not a claim of proven consumer-free safe removal.

## Not asked here

Whether conversion is all-main (settled), whether unregistered directories are cleaned up (settled: untouched), or whether any historical branch is guessed (settled: none).

## Answer

Conversion is an explicit per-workdir transaction, never conversion-on-read or a background batch. The converter reads and hashes the legacy root, retains its original snapshot in a conversion journal, and builds a complete deterministic v4 candidate plus invariant report outside the lock. Under the workdir lock it re-reads the source and aborts on any hash change; otherwise it atomically replaces the authoritative root and finalizes the retained report. Interruption before replacement leaves the legacy root authoritative and permits resume/restart; interruption after replacement leaves v4 authoritative and permits only validation/report finalization. No half-converted root is a valid visible state.

Acceptance requires every recorded step exactly once on `main`, with existing IDs, paths, statuses, input/output strings, supersession, environment and provenance preserved verbatim. Legacy unpadded IDs and bare/absolute/relative/deprecated reference forms are not normalized or reclassified. Conversion invents no imports, branches, publications, verification/freshness evidence or delivery targets; repairs no dependencies; moves no files; and leaves unregistered directories untouched and unregistered. Existing invalid/missing metadata remains visible as pre-existing findings rather than becoming a historical-readiness requirement. The same source yields the same canonical v4 root, old writers refuse v4, and the journal binds source/output hashes and all pre-existing findings.

The maintained compatibility surface is one explicit standalone legacy/v2/v3→v4 converter with fixtures and tests. Steady-state v4 core and ordinary CLI lose legacy readers/writers, dual-read fallback and v3 output. Old tools must refuse v4 with an upgrade instruction; v4 tools require explicit conversion of legacy roots. Conversion journals remain historical evidence, not runtime compatibility artifacts.

Frontend cutover removes the supported browser assets/routes, deliverable feeds, SSE/event routes, touch ingestion, file-serving/teleport/open actions and server metadata mutations, plus the `serve` entry and CLI touch notifications. Reusable scanner/project-identification and retained derived-feed logic move to core/generator seams rather than being deleted. In-package callers, tests and documentation migrate; unrelated step-local applications remain untouched. Only actually discovered running instances/startup entries are stopped or disabled. External consumers and uninspected startup mechanisms remain unknown: this is a deliberate breaking retirement, not a proven consumer-free removal.

`data/events.db` remains untouched as archived liveness/activity history. Retiring the server stops its 90-day pruning and runtime reads; no events are imported into v4 provenance/readiness or promoted to authoritative workflow evidence.

