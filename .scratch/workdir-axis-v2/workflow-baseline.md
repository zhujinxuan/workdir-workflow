# Workdir axis v2 — confirmed workflow baseline

Status: authoritative store of already-confirmed workflow decisions from the completed grilling session (user confirmed the consolidated shared understanding; grilling is complete). 2026-11-01.
This file is the sole store of those decisions: not an open ticket, not a spec. No implementation formats, storage layouts, field names or code are chosen here. Later decisions (persisted model, publication storage, freshness, transactions, conversion, CLI) refine these decisions without reopening them; do not duplicate this content into tickets, glossary or ADRs.

## 1. Process scope
- The preceding grilling is complete; this effort is technical wayfinding only. Sequence: grilling → wayfinder decision map → implementation-ready spec → implementation. Generated HTML is outside this map's scope.
- Current workflow generation is v1; the axis workflow is v2. One-way all-main conversion, then operate and maintain v2 only.

## 2. Workdir and axes
- Axes live inside one workdir; mental model: axis-1-mainline plus axis-2-<name>, axis-3-<name>.
- The axis is the canonical purpose-specific container inside the workdir; branch is an origin relationship/action, not a Git-like container (Q27).
- New-work axes enforce a declared input/published-result interface; axes are not merely navigation grouping (Q2).
- New work uses physical axis folders. The converted main axis may reference existing root-level steps through ordinary v2 path metadata, without moving files and without retaining a v1 reader (Q12).
- Step numbering restarts per axis; step identity is axis plus step. Reaching 12 non-raw steps within an axis requires a split/continuation proposal — not triggered by highest or global step number. Converted step ids stay unchanged (Q13).
- The full step DAG is respected with cycle checking; A-earlier → B → A-later is valid at step level.

## 3. Branching
- Branching at or after A05 draws eligible declared sources from the inclusive range A00–A05, NOT A00–A04 (Q19/Q23). This supersedes all earlier exclusive-N wording; spec and handoff must use the inclusive source anchor.
- A branch consumes selected declared results from that range — never every file automatically.
- The source axis keeps its own integration step, separate from the branch (A06 or later on A).

## 4. Following upstream and pins
- Consumers automatically follow declared upstream inputs by default; optional per-consumer pinning with explicit refresh covers heavy computation and similar cases (Q5). Following alone does not settle recomputation timing or acceptance of a revised downstream result.
- A pin targets a named result revision, records a reason, and requires explicit refresh; other consumers may keep following latest. There is no producer-wide pin/freeze feature (Q21); earlier wording only contrasted per-consumer selection with an undesirable producer-wide restriction.
- Automatic following detects staleness; refresh, reintegration or rebuild is required before use or delivery — never immediate background computation (Q8). No background scheduler.

## 5. Continuation (optional lineage)
- Continuation is an optional, explicit lineage relationship between peer axes inside the same workdir; creating one requires an explicit request or an accepted proposal (Q3, Q20).
- Continuation does not inherit workflow or contract, does not automatically reroute tasks, and does not replace delivery targets; the 12-step threshold never forces continuation (Q25, Q26).
- A continuation can carry the overall delivery forward under its own purpose and contract, may form the main delivery story, and need not send final results back into its predecessor. Side-purpose work and continuation are distinct relationships (Q20, clarified by Q25).
- A continuation is an ordinary axis carrying optional lineage metadata — not a special axis type, nested DAG or execution mode; its exact representation is a later persisted-model choice (Q25).
- A continuation owns its own purpose/README/verification/working sources with declared intake; ordinary dependency records identify the actual source result revisions, and lineage must not duplicate or replace those records (Q25). A new workdir with recorded imports remains valid when stronger separation is wanted (Q25).

## 6. Integration and delivery
- Integration is an explicit step; the agreed model integrates per accepted revision (Q6).
- Current workdir delivery result(s) are explicitly designated — never inferred from newest step, mtime or latest publication (Q26). Supporting and historical results stay distinct.
- Managed final delivery is blocked when a required integration is missing, required inputs are stale, or final artifacts are not rebuilt from the current integrated revisions (Q7). Explicit pins define the expected revisions; unrelated branches never block (Q7).
- These gates apply to managed delivery only; arbitrary manual file copying is not gated.
- Agents publish and integrate verified results within authorized tasks by default; a user-requested human review remains a binding acceptance checkpoint (Q16).

## 7. Publication and review
- Axes explicitly publish named result bundles with declared member files and revisions; private intermediates are excluded. No inherent ZIP/copy/external-release step (Q14).
- Published revision bytes and consumer contracts are immutable (Q15).
- Two separate directories: authoritative publication and copied human-review files. Office locks opened files and users edit/comment for later absorption; review copies are independent bytes, never hardlinks to publication (Q15).
- Review lifecycle: an independent editable copy is tied to an immutable source publication; live reviews are never overwritten. Feedback is absorbed into working sources/generator inputs as applicable, re-verified, and published as a new revision; the old publication stays unchanged. A required review must be resolved before its delivery is accepted.
- Review intake is explicit, when the user indicates readiness: capture saved bytes, respect locks, retain review provenance, reconcile the original baseline against current work, and resolve conflicts/comments instead of mechanically accepting everything (Q18).
- Every published result requires a name, declared member files, a consumer README and applicable verification. Formal schema files/models are optional where useful; there is no universal schema system and no mandatory schema per file type. Reuse existing validators; no duplicated schema prose (Q17).
- Consumer-facing documentation/contracts are version-bound to the result revision; exact storage/format and reuse versus packaged references are later spec details dependent on the publication storage decision.

## 8. Verification, freshness and doctor
- Missing verification or freshness evidence is reported as unknown / not verified, never healthy; the all-main conversion does not invent evidence.
- Freshness/provenance checks cannot alone prove report contents; result-specific verification must cover the important numerical/textual invariants.
- The doctor is read-only diagnostics: no silent repair, recomputation, unpinning, integration or publication (Q9). It executes no arbitrary bundled code; format/domain-specific validators run explicitly in recorded environments before publication.
- One doctor validator serves whole-workdir overview, axis-level diagnosis and selected-deliverable gating; scoped checks trace required cross-axis dependencies (Q11).
- Full-workdir inspection is always available; final-delivery blocking is scoped to the selected deliverable and its required dependency chain, excluding unrelated experiments (Q10).
- Shared doctor checks also run automatically inside the managed final-delivery gate (Q9).

## 9. Concurrency
- One authoritative root DAG with axis-scoped views (Q4).
- CLI-only structural mutations serialize the complete read/validate/allocate/write transaction to prevent lost updates (Q4). Publication, integration and managed-delivery visibility rules are later transaction decisions.

## 10. Conversion (v1 → v2)
- Deterministic, one-way, all-main: every recorded step is assigned to the main axis.
- Preserve ids, paths, statuses, input forms, outputs, supersession, environment and provenance.
- No inferred historical branches, no file moves, no invented imports, no dependency repair; existing invalid/missing metadata stays unchanged and is not silently legitimized; unregistered directories stay untouched.

## 11. Frontend and interfaces
- The CLI remains the machine/agent management and doctor interface (Q22/Q24).
- The human overview should preferably be generated HTML rather than CLI-only presentation; its design and implementation are explicitly out of scope for this effort, and no replacement live frontend is built now (Q22/Q24). The delivery-first information model is retained independently of rendering.
- The agreed overview starts with the mainline/continuation delivery story and current deliverables. Supporting axes initially expose purpose, published result, readiness and pending action; steps and full provenance expand on demand (Q22). This is an information-model decision, not authorization to build the renderer now.
- The unused current frontend is retired during the later refactor, with scope based on actual consumers and event-history retention; unresolved consumer information prevents any claim of safe removal (Q22/Q24).

## 12. Version naming distinction
- Workflow-generation labels v1/v2 describe user-facing workflow generations. The persisted schema is currently at version 3 — a different namespace. Persisted version naming for v2 must avoid colliding with the workflow-generation v2 label; the concrete name is a later persisted-model decision.

## 13. Explicitly out of scope
HTML design/build; spec authoring; implementation or implementation tickets; live legacy repairs; speculative retry/telemetry/automation; reopening settled product decisions without a concrete contradiction and user approval.

## 14. Superseded — not decisions
Exclusive branch cutoff (A00–A04); default-pinned upstream or any producer-wide freeze; automatic axis/continuation creation at step 12; continuation as a special axis type or execution mode; automatic shipping of every source file to a branch; treating the main axis as a Git-like container.
