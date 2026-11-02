# Spec: workdir axis workflow v4

**Status:** ready-for-agent
**Labels:** ready-for-agent

## Problem Statement

Analysts and agents reuse a workdir for main delivery work, speculative branches, side investigations and continuations, but the current flat step journal cannot express those purposes or their consumption contracts. Publication bytes, human review copies, upstream freshness, integration and final delivery have no authoritative relationships, so newest-file intuition can substitute for actual readiness. Concurrent CLI mutations can lose root metadata, interrupted writes have no explicit recovery contract, and legacy conversion must preserve years of irregular historical records without repairing or moving them. The unused live frontend adds a second mutation path and operational surface without providing the required delivery-first model.

## Solution

Introduce persisted format v4 with purpose-specific axes inside one authoritative workdir DAG. Each axis owns its steps, named published results and consumer intakes; branch and continuation lineage supplement rather than replace exact dependencies. Ordinary same-axis work consumes declared step outputs, while cross-axis consumption and managed delivery use immutable published revisions. Explicit integrations, derived freshness/readiness, required verification and exact-revision human review govern managed delivery.

All mutations pass through a portable CLI using a soft, lease-aware exclusive-create lock file and short revalidated commits. Publication, integration and delivery become visible registry-last after complete staging. A read-only doctor exposes actionable findings without repair. An explicit journaled converter moves every recorded legacy step onto the main axis without changing historical files or meanings. The live frontend/server retires; reusable filesystem logic remains available to a future generated-HTML overview.

## User Stories

1. As an analyst, I want a main axis for my workdir’s primary purpose, so that I can identify the work carrying its main delivery story without treating the step DAG as a single execution line.
2. As an analyst, I want independent side axes, so that experiments and supporting investigations can coexist without becoming main delivery dependencies by accident.
3. As an agent, I want each axis to have its own purpose, working sources and declared input/result interface, so that I can work within its contract rather than infer intent from directory names.
4. As an analyst, I want to branch at or after a named source step, so that the new axis can consume eligible declared results from the inclusive source range through that anchor.
5. As an agent, I want a branch to consume only explicitly selected results, so that creating it does not copy or rewire every source file automatically.
6. As an analyst, I want the source axis to retain its own later integration step, so that branch creation does not move integration responsibility away from the source.
7. As an analyst, I want to request a continuation axis explicitly, so that a long line of work can continue under a new purpose without automatic rerouting.
8. As an agent, I want continuation lineage to remain separate from ordinary dependencies, so that lineage never substitutes for exact source revision records.
9. As an analyst, I want a continuation to carry delivery forward under its own contract, so that it need not send final results back to its predecessor.
10. As an agent, I want a proposal after twelve non-raw steps in an axis, so that I can consider splitting without forced continuation or axis creation.
11. As an agent, I want step numbering to restart within each axis, so that creation-order identities remain local and understandable.
12. As an analyst, I want converted step IDs and paths to remain unchanged, so that historical references and external applications do not break during conversion.
13. As an agent, I want full step-DAG cycle checking across axes, so that valid earlier-A→B→later-A dependencies work while cycles are rejected.
14. As an analyst, I want steps to remain append-only with explicit supersession, so that creation order and failed experiments remain auditable.
15. As an agent, I want declared step outputs for ordinary same-axis handoffs, so that routine work does not require publication ceremony.
16. As an agent, I want consumer-recorded fingerprints for unpublished handoffs, so that changed producer bytes make dependent work stale without inventing revisions.
17. As an analyst, I want named published result bundles with declared members and a consumer README, so that consumers know exactly what is reusable.
18. As an agent, I want to publish only selected declared members, so that private intermediates never become part of a consumer contract by accident.
19. As a consumer, I want immutable publication bytes and contracts, so that a revision I inspected cannot silently change later.
20. As an analyst, I want an explicit current-revision selector, so that consumers follow a deliberate selection rather than the newest directory or timestamp.
21. As an agent, I want successful publication to advance current by default, so that followers receive new verified work without another manual selection.
22. As a consumer, I want to pin an exact revision with a reason, so that expensive downstream work remains reproducible until I explicitly refresh it.
23. As a consumer, I want other consumers to keep following current while I remain pinned, so that one pin never freezes a producer or another consumer.
24. As an auditor, I want revision identity to bind exact inputs, method and output bytes, so that identical-looking reports with different content or provenance remain distinguishable.
25. As an auditor, I want identical manifest hashes to remain valid under different revision indices, so that distinct publication and verification events retain their own history.
26. As an agent, I want method descriptors for commands and manual results, so that automated provenance is complete without inventing command details for manual work.
27. As an agent, I want applicable verification to run against staged publication bytes, so that consumers never receive evidence for a different file set.
28. As an analyst, I want missing verification evidence to remain unknown, so that absent checks are never presented as healthy.
29. As an analyst, I want followed upstream movement to mark dependents stale, so that I know reintegration or rebuilding is required before use or delivery.
30. As a pinned consumer, I want integrity and required evidence checks to cover my historical dependency closure, so that pinning does not hide corruption or missing verification.
31. As an agent, I want immutable integrations binding exact inputs to one output revision, so that readiness is based on an explicit accepted relationship.
32. As an analyst, I want a current output without exact integration to be unintegrated rather than ready, so that publication alone cannot authorize delivery.
33. As an analyst, I want changed followed inputs or step-output fingerprints to make an existing integration stale, so that old integrations are never silently reused.
34. As an analyst, I want explicitly designated delivery targets, so that delivery is never inferred from the latest publication, newest step or continuation lineage.
35. As an analyst, I want unrelated side-axis problems excluded from a selected delivery gate, so that independent experiments do not block main delivery.
36. As an analyst, I want whole-workdir diagnostics to remain available, so that excluding an unrelated axis from delivery does not hide its findings.
37. As an agent, I want the managed gate to require current expected revisions, passing verification, sound integrity and satisfied reviews, so that a delivered bundle is complete at commit time.
38. As an analyst, I want arbitrary manual copying to remain outside managed gating, so that the CLI does not pretend to control every filesystem action.
39. As a reviewer, I want an independent editable copy of selected publication members, so that Office editing never locks or modifies authoritative bytes.
40. As an agent, I want review provenance to name the exact source revision and members, so that comments remain traceable to their original baseline.
41. As a reviewer, I want intake only when I say the saved review is ready, so that the agent does not capture a live document prematurely.
42. As an agent, I want Office/sharing locks or mid-capture changes to abort intake safely, so that no partial snapshot or overwritten live review results.
43. As an analyst, I want immutable numbered intake snapshots, so that successive rounds of feedback remain distinct and auditable.
44. As an agent, I want mutable reconciliation state and explicit comment/conflict dispositions, so that feedback is absorbed deliberately rather than accepted mechanically.
45. As an analyst, I want every captured intake on a required review to be resolved, so that a late intake reopens its delivery blocker even after an earlier intake was resolved.
46. As an analyst, I want uncaptured live-review edits to remain informational, so that ordinary editing does not automatically block delivery before intake.
47. As an agent, I want one read-only doctor for root, axis and selected-delivery scopes, so that diagnosis and gating share the same rules.
48. As an agent, I want structured findings with stable codes, subjects, expected/actual values, dependency paths and required actions, so that I can fix root causes rather than interpret prose.
49. As an analyst, I want doctor to perform no repair, recomputation, unpinning, integration or publication, so that inspection never changes workflow state.
50. As automation, I want every CLI command to provide stable JSON output and meaningful exit codes, so that I can handle success, domain blockers, conflicts and platform failures distinctly.
51. As an agent, I want cwd-based scope inference through registered paths and explicit overrides, so that commands are convenient without guessing from titles or newest state.
52. As an agent, I want an explicit axis at the workdir root for axis-scoped mutations, so that I never modify main merely because it is the default historical axis.
53. As an agent, I want concurrent mutations to re-read and validate the latest root under a lock, so that independent completions cannot discard one another’s registrations.
54. As an agent, I want lock acquisition to wait at most twenty seconds and report non-commit on timeout, so that a busy workdir does not block me indefinitely.
55. As an agent, I want normal lock removal in a finally path guarded by operation identity, so that one invocation cannot release another invocation’s ownership.
56. As an analyst, I want expired locks to trigger liveness checks rather than timed takeover, so that a paused live writer cannot lose ownership unsafely.
57. As an analyst, I want conclusively dead or rebooted owners to be recovered automatically, so that crashes do not leave a permanent hard lock.
58. As an agent, I want subagent network loss to remain distinct from CLI-process death, so that connectivity problems do not authorize two writers.
59. As an analyst, I want unknown lock ownership to require explicit recovery, so that recovery never guesses when liveness cannot be established.
60. As a consumer, I want publication and delivery to register only after complete final-path installation, so that I never observe a registered partial bundle.
61. As an analyst, I want publication-before-integration interruption to block managed delivery, so that a crash cannot create false readiness.
62. As an agent, I want managed delivery to recheck all expectations under the lock after staging, so that an upstream commit cannot slip between the initial gate and delivery.
63. As an agent, I want unregistered orphans to remain visible to doctor but invisible to consumers, so that interrupted work can be recovered without becoming authoritative.
64. As an agent, I want explicit orphan resume after revalidation or explicit discard, so that cleanup does not destroy useful work or happen merely because time passed.
65. As an auditor, I want changed or missing immutable bytes to produce integrity findings without automatic repair, so that tampering and damage remain visible.
66. As an analyst, I want lossless conversion of mixed legacy inputs, outputs, statuses, supersession, environments and provenance, so that historical meaning survives the v4 cutover.
67. As an analyst, I want conversion to leave unregistered directories and all working files untouched, so that it does not clean up or reorganize history on my behalf.
68. As an operator, I want interrupted conversion to resume or finalize from its journal according to the authoritative root version, so that no half-converted root becomes visible.
69. As a maintainer, I want old writers to refuse v4 and steady-state v4 tools to require explicit legacy conversion, so that dual-format writes cannot reappear.
70. As an archivist, I want a retained standalone converter with fixtures and tests, so that late legacy archives remain convertible without keeping legacy readers in the normal runtime.
71. As a maintainer, I want the live frontend/server and touch notifications retired, so that the CLI has one authoritative mutation path and no unnecessary service dependency.
72. As a maintainer, I want reusable scanning and derivation logic preserved outside the server, so that future generated HTML can reuse filesystem facts without reviving live routes.
73. As an analyst, I want unrelated step-local applications left untouched by frontend retirement, so that removing the index UI does not delete analysis tools.
74. As an analyst, I want the event database retained as archived liveness history, so that retirement does not erase history or misrepresent events as workflow provenance.
75. As a maintainer, I want external-consumer uncertainty stated honestly during frontend retirement, so that a deliberate breaking cutover is not mislabeled as proven safe removal.
76. As a cross-platform user, I want the same lock and transaction protocol on Windows, macOS and Linux, so that the workflow is not Windows-only despite Windows being the current priority.
77. As an operator, I want per-OS/filesystem conformance checks before crash consistency is claimed, so that documentation assumptions are not treated as runtime proof.
78. As an agent, I want cross-workdir data to enter through hard-copy imports with provenance, so that new work remains self-contained while legacy reference strings remain historically preserved during conversion.
79. As an analyst, I want no background scheduler or automatic recomputation, so that refresh, integration and delivery remain explicit authorized actions.
80. As an analyst, I want a delivery record binding the exact integrated revision and delivered member hashes, so that delivery is auditable without becoming a persisted readiness stamp.

## Implementation Decisions

### 1. Authoritative model and physical layout

- Persist exactly one authoritative root DAG at format `version: 4`. The filesystem remains the source of truth; no service or database holds a second authoritative copy.
- Workdirs, axes and steps have immutable human-readable IDs independent of mutable display titles and paths. Existing workdir and step IDs survive conversion. Axis and result names use lowercase ASCII slugs; the converted primary axis has ID `main`.
- New work uses physical `axis-N-name` folders at the workdir root. Axis IDs are independent of those paths. The converted main axis may reference existing root-level steps through explicit workdir-root-relative `/` paths without moving them.
- Each axis record contains its stable ID, title, purpose, explicit path, ordered steps, named intakes, named results, optional branch origin and optional continuation lineage. New axes declare their input/published-result interface and consumer-facing purpose documentation.
- Branch origin names `{axis, anchor}`; the eligible source range includes the anchor. Actual selected source revisions remain intake dependencies. Continuation records only `continues_from`; its lineage graph is acyclic and grants no inherited contract, automatic rerouting or delivery retargeting.
- Step identity composes axis ID plus step ID. New step numbering restarts per axis, remains zero-padded creation order, and triggers a split/continuation proposal after twelve non-raw steps. Conversion preserves legacy padded and unpadded IDs verbatim.
- Every registered step retains one explicit workdir-root-relative `path` independent of step identity, plus description, status, updated date, optional supersession, environment, import provenance, inputs, outputs and ad-hoc outputs. Steps remain append-only; redo creates a replacement and supersedes the old step.
- New declared outputs are named bundles of relative member paths. New managed same-axis inputs reference `{step, output}` and record consumer-observed canonical path/length/SHA-256 fingerprints before execution, integration or publication; missing fingerprints are unknown evidence, never fresh. Cross-axis inputs reference a named intake. Legacy string input/output forms remain legal only as preserved converted values; the converter does not reinterpret them.
- Root records retain project, title, tags, creation date and archived state. Workdir active/dormant status, terminal outputs and other derivable facts remain derived rather than manually declared.
- The main axis is a purpose and delivery-story container, not a declaration that the full step DAG has one execution mainline. Side axes remain first-class productive lines.

### 2. Intakes, results, integrations and delivery records

- A named intake belongs to a consumer axis and names source `{axis, result}`. An optional pin contains full revision ID and reason. No pin means follow the source result’s explicit `current_revision`; refresh changes a pin explicitly and follow removes it.
- Each result registry records its name, optional supersession, explicit current revision and immutable revision registrations. A result-name correction publishes the desired outputs under a corrected result and marks the old result superseded; current pickers hide superseded results by default, existing pins remain valid and follower migration is explicit.
- A revision registration records its complete canonical ID, producing axis/step, storage path, manifest identity and path/length/SHA-256 descriptors for every verification record. Consumer contracts are revision-bound; the producer link does not alter the settled manifest hash preimage.
- Canonical revision IDs are `r{index}:sha256:{64-lowercase-hex}`. Indices begin at one per result and successful publication allocates `max(index)+1`. Visible indices are never reused; identical hashes under different indices remain distinct revision events. Only directory tokens replace colons with hyphens.
- An immutable integration names an explicit integration step, exact resolved input revisions and/or unpublished handoff fingerprints, and one output revision. Changed expected inputs require new output and integration revisions; historical integrations never change.
- Root delivery targets map stable target names to `{axis, result}`, an optional revision pin and reason, and a `review_required` policy. Unpinned targets select current but still require exact eligible integration; they never fall back to an older integrated revision. When review is required, the policy applies to each newly selected revision and prior acceptance never carries forward.
- A managed delivery record binds its target, exact integrated output revision, integration, final storage path and delivered-member path/length/SHA-256 descriptors. It is immutable audit/visibility evidence, not a readiness stamp.

### 3. Publication identity and storage

- Publications are self-contained ordinary-copy revision directories at `publications/<axis>/<result>/revisions/<revision>/`. Each contains the exact canonical `manifest.json` preimage, declared `members/`, revision-bound `README.md`, optional `contracts/`, and `verification/` records/evidence.
- Member paths are relative UTF-8 NFC with `/` separators. Reject absolute paths, parent traversal, empty segments, Windows device names, trailing dots/spaces and case-insensitive collisions. Canonical path arrays sort by relative path; ordered command arguments remain significant.
- The RFC 8785 UTF-8 canonical JSON manifest binds exact published-input revision hashes, unpublished consumed-file fingerprints, a closed method descriptor, member path/length/SHA-256 descriptors, and README/contracts descriptors. SHA-256 produces the revision hash.
- The revision index, timestamps, absolute machine paths, review copies/state and verification evidence are excluded from the revision hash preimage. Verification references the full revision ID and producer manifest hash without changing revision identity.
- Command methods bind either VCS repository identity, commit and tree plus hashed dirty overlays/deletions, or a canonical non-VCS code-file list. They also bind ordered argv and runtime/platform/dependency-lock environment where applicable. Manual methods contain no invented code, command or environment.
- Publication copies selected declared members into private operation-UUID staging, adds method/README/contracts/manifest, and runs every contract-required verification check against those staged bytes. Direct generation into visible revision directories and in-place publication of working outputs are prohibited.
- Immutable per-check verification records name revision ID, producer manifest hash, check ID, outcome, verifier code/command/environment and evidence-file hashes. All required checks must pass; missing evidence is unknown and failed evidence is a verification blocker.
- Root registration alone makes a revision visible and advances current by default. Explicit selection may choose another existing revision. Visible revision bytes use managed immutability plus cryptographic detection, not ACLs or read-only attributes, and have no managed deletion or garbage collection.

### 4. Human review storage and intake

- Independent review instances live at `reviews/<axis>/<result>/review-<n>/` with monotonically allocated per-result review IDs. Each records exact source revision, selected source members and an independent editable `live/` copy; immutable numbered snapshots live under `intakes/<decimal>/`, allocated monotonically without reuse. Multiple reviews may share one source revision.
- Review live bytes are independent copies, never hardlinks. Their later changes are expected and excluded from publication and intake identity.
- User-ready intake copies corresponding saved live members into a new immutable numbered snapshot. It respects Office/sharing locks and verifies source hashes before and after capture. A lock or mid-capture change aborts without modifying live bytes or creating a usable snapshot.
- Each intake has independent reconciliation state `pending`, `in-progress` or `resolved`, original source revision, current working baseline, explicit comment/conflict dispositions, references to changed working sources or resulting publications, and canonical path/length/SHA-256 descriptors for every snapshot member. Resolving one intake does not resolve later intakes.
- The root review registry anchors exact source provenance, selected members and path/length/SHA-256 descriptors for immutable intake records; each intake record transitively binds its snapshot bytes through its member descriptors. Live bytes and reconciliation state remain mutable. Intake snapshots have no managed deletion or garbage collection.
- A delivery target with `review_required` needs a review instance bound to the exact selected delivery revision. `review new` establishes that binding for its target; every captured intake for that required review must be resolved. A new selected revision needs its own review and acceptance. Uncaptured live edits are informational only.

### 5. Freshness, integrity and readiness

- Readiness is derived on every doctor or managed-gate run and is never persisted as a readiness flag.
- Follow edges expect the source’s current revision; pins expect their exact revision. Follow mismatches propagate transitively through required dependencies. A pin prunes freshness propagation above that edge but never integrity or evidence checks for its historical closure.
- Unpublished handoffs compare current producer bytes with consumer-recorded canonical fingerprints. Publication manifests bind the same descriptors, avoiding synthetic revisions or generation counters.
- `unintegrated` means the selected output lacks required exact integration. `stale` means integration exists but a followed expected revision or unpublished fingerprint differs. Integrity failure, verification failure, unknown evidence and unresolved review remain separate blocker classes.
- Changed, missing or unexpected immutable publication, verification, evidence or intake bytes are integrity findings. Later working-source, installed-tool or environment changes do not retroactively invalidate intact historical evidence.
- Selected-delivery readiness requires sound integrity, all required verification passing, current expected dependencies, exact integration and satisfied required reviews throughout the scoped closure. Final artifacts must match the current integrated revisions. Unrelated axes are excluded only from scoped gating, never from whole-workdir diagnosis.
- Doctor and managed delivery share findings containing stable code, severity, scope/target, canonical subject/path, expected and actual values where applicable, dependency path, reason, required action and root-cause links. Doctor executes no arbitrary bundled code and performs no mutation.

### 6. Mutation, staging and recovery protocol

- A fixed workdir-root sidecar lock file is acquired by atomic exclusive creation, not an OS-held file lock. Its diagnostic metadata contains operation UUID, CLI PID, process-start identity, hostname, machine/boot identity where available, creation time and lease expiry.
- The initial lease is twenty seconds and a live owner renews before expiry when necessary. Lease expiry triggers recovery checks but never authorizes takeover by itself. Lock acquisition waits at most twenty seconds, then returns `not committed — workdir busy` without committing.
- Computation, copying and verification occur outside the lock. The critical section only re-reads latest root state, validates or rebases the operation, allocates IDs, installs any prepared final-path artifact and atomically replaces authoritative metadata. Dependency-sensitive stale preconditions abort rather than overwrite newer state.
- Normal release removes the lock in `finally` only when its operation UUID still matches. A crashed invocation leaves the file for recovery.
- Expired ownership is automatically quarantined and reacquired only when CLI-process death or machine reboot is conclusively established. A live owner remains exclusive. Unknown, incomplete or cross-host ownership requires explicit recovery. Subagent connectivity is not lock ownership.
- Publication installs the complete revision at its final same-filesystem path before atomically registering it and advancing current. Integration registers only after exact output publication and input revalidation. Managed delivery stages and gates first, rechecks every expectation under the lock, installs the complete delivery, then registers its delivery record.
- Interruption before final-path installation leaves a private orphan; interruption after installation but before registration leaves an invisible final-path orphan. Registered publications and deliveries are complete. Publication-before-integration interruption leaves a visible unintegrated output and blocks delivery.
- Orphans are doctor-reported, consumer-invisible and nonblocking for unrelated operations. Allocation skips existing orphan paths. Recovery explicitly resumes after complete byte/precondition revalidation or explicitly discards unregistered artifacts. No age-based cleanup or doctor repair exists.
- Registered publications, integrations, intakes and deliveries remain immutable during recovery. A never-registered revision index may be reused only after explicit orphan discard; an existing orphan path is never overwritten.
- Only exclusive-create files, diagnostic metadata, operation-UUID staging, hashes, same-filesystem installation and atomic root replacement are introduced. There is no daemon, central consumer, coordination database, network lock service, scheduler or automatic retry layer.
- Windows, macOS and Linux share the protocol. Each supported OS/filesystem/runtime combination must pass conformance checks before crash consistency is claimed. Network/shared filesystems are unsupported unless separately validated for equivalent guarantees.

### 7. Conversion and compatibility cutover

- Conversion is explicit per workdir and never occurs on read or in a background batch. A retained journal contains the original root snapshot and hash, deterministic v4 candidate, output hash and invariant report.
- Candidate generation and invariant checking occur outside the lock. The locked commit re-reads the legacy source and aborts on hash drift; otherwise it atomically replaces the authoritative root and finalizes the report.
- Before replacement, the legacy root remains authoritative and the operation may resume or restart. After replacement, v4 is authoritative and an interrupted operation may only validate/finalize its journal, never convert again. A v4 root without a journal needs no fabricated conversion report.
- Every recorded legacy step appears exactly once on `main`. IDs, paths, statuses, input/output strings, supersession, environment and provenance values remain verbatim. Bare, absolute, relative, deprecated cross-workdir and legacy unpadded forms are not normalized or reclassified.
- Conversion invents no branches, imports, publications, verification/freshness evidence or delivery targets. It repairs no dependencies, moves no files, changes no working sources, and leaves unregistered directories untouched and unregistered. Existing invalid/missing metadata remains visible as pre-existing findings.
- Repeating conversion on identical source produces identical canonical v4. The committed root parses as v4; old writers refuse it with an upgrade instruction rather than emitting v3. Steady-state v4 tools refuse legacy roots with an explicit conversion instruction.
- One standalone legacy/v2/v3→v4 converter with fixtures and tests remains maintained for late archives. Normal v4 parsing, mutation and CLI operation contain no legacy reader/writer fallback, dual-read or conversion-on-read. Journals are historical evidence, not runtime compatibility files.

### 8. CLI contract

- Supported command groups are `new`, `status`, `axis`, `step`, `intake`, `result`, `review`, `integrate`, `delivery`, `import`, `doctor`, `convert`, `recover`, and existing `title`, `tag`, `archive` operations.
- CLI command definitions, nested subcommands and option parsing use Commander rather than a bespoke argument parser. The library adapts errors to the established single-document JSON and exit-code contract without changing observable commands.
- `axis new/list/show` handles ordinary, branch and continuation axes using branch anchors, continuation lineage and repeated selected intakes. `step new/show/status/io/supersede` handles the step lifecycle and declared I/O.
- `intake add/show/pin/follow/refresh` handles consumer dependencies. `result publish/show/select/supersede` handles publication, current selection and result-name supersession. `review new/show/intake/resolve` handles review copies, saved-byte intake and reconciliation.
- `integrate` registers exact integration. `delivery target/show/deliver` handles explicit targets, including the `review_required` policy, and staged gated delivery. `import` retains hard-copy cross-workdir provenance. `doctor` is read-only. `convert` is the only migration entry point. `recover` handles unknown locks and explicit orphan resume/discard.
- Every command accepts `--workdir PATH`; otherwise it walks upward from cwd to the nearest root DAG. Registered step/axis paths infer scope; converted root-level steps use their explicit registered paths. Explicit selectors override inference, and ambiguous/unregistered paths fail.
- Axis-scoped mutations at the workdir root require `--axis`; main is never silently selected. Canonical selectors are `AXIS/STEP`, `AXIS/RESULT` and `AXIS/RESULT@rN:sha256:HASH`. Exact historical references persist full revision IDs even when selected through current. Scoped `status` and `doctor` accept `--axis`, `--axis` together with `--result` for one selected result closure, or `--delivery-target`; root forms need no axis.
- Human-readable output is the default. Every command supports `--json`, producing exactly one stable JSON document on stdout for success and expected domain failures. Mutation output reports committed canonical IDs, revision/target state and operation UUID only after commit. `status`, `doctor` and managed-gate output render the same structured findings model.
- Exit `0` means committed/successful read or no scope-blocking doctor error. Exit `1` means doctor/gate blocker, including immutable-byte integrity failure. Exit `2` means usage, selection or validation refusal. Exit `3` means lock timeout, source drift or stale-precondition non-commit. Exit `4` means filesystem/platform failure, unreadable or corrupt workflow state, or unexpected internal error.
- Informational findings may accompany exit `0`. Managed-gate failure exits `1` without delivery commit. Doctor never repairs or mutates.

### 9. Frontend retirement and retained modules

- Retire browser assets/routes, deliverable feeds, SSE/event routes, touch ingestion, file-serving/teleport/open actions and server metadata mutations. Remove the server entry, obsolete port configuration and CLI touch notifications.
- Move reusable filesystem scanning, project identification, output classification and retained derivation/feed logic to core or future generated-HTML seams. Their location in server-named modules must not cause accidental deletion of reusable behavior.
- Update in-package callers, tests and documentation for CLI-only management and the delivery-first information model. Leave unrelated step-local applications untouched.
- Stop or disable only actually discovered running instances and startup entries. External clients, bookmarks, other machines and uninspected startup mechanisms remain unknown; cutover is deliberately breaking rather than proven consumer-free.
- Leave the event database untouched as archived liveness/activity history. Its pruning and runtime reads stop with the server; nothing imports into v4 provenance/readiness.
- Implementation modifies the v4 schema/parser/serializer, mutation coordinator, staging/lock/recovery support, result/review stores, readiness/doctor, CLI dispatcher, standalone converter and retained scanner/derivation modules. No second live frontend or service interface is created.

## Testing Decisions

- Use one primary behavioral seam: invoke the public CLI against isolated temporary workdir roots and assert exit code, single-document JSON, committed root state and filesystem visibility. Reuse the existing configuration override for root isolation. Internal helpers are not the primary test surface.
- Follow existing CLI mutation, import, parser round-trip, configuration-gate and migration-safety prior art. Tests assert consumer-visible behavior and persisted invariants, not module wiring, internal call counts or source text.
- Cover the complete lifecycle through the CLI: axis/branch/continuation creation, per-axis steps, declared handoffs, publication/current selection, follow/pin/refresh, review/intake/reconciliation, integration, delivery targeting, doctor and managed delivery.
- Test revision identity against externally observed manifests and IDs: exact input/method/output binding, canonical path ordering, distinct indices for identical hashes, verification exclusion from identity, and complete registry hash chains.
- Exercise the eight required scenarios: follow update, consumer pin, missing integration, outdated final file, late human review, concurrent writers, all-main conversion and independent side axis. Add publication/integration/delivery crash points, orphan resume/discard, Office/sharing-lock intake interruption and conversion interruption.
- Use new synthetic concurrency fixtures; do not reproduce or rely on rerunning the historical lost-update incident. Prove competing CLI commits preserve both mutations, locked revalidation allocates unique IDs, timeout exits `3`, and no success is reported before registration.
- Run primitive-conformance tests on each supported OS/filesystem/runtime combination before claiming crash consistency: simultaneous exclusive creation admits one owner; interrupted root replacement yields old or new complete state; interrupted final-path installation never yields a registered partial bundle; dead-owner quarantine is safe; live owners are never stolen.
- Conversion tests extend the existing migration-safety pattern. Assert every recorded value and ID survives, repeated output is deterministic, unregistered directories remain unregistered, all pre-existing files remain byte-identical, only the root conversion and journal artifacts change, and old/new writer refusal is explicit.
- Doctor tests assert structured root-cause findings and scoped readiness: missing evidence is unknown, pins prune only freshness, unrelated axes do not block selected delivery, whole-workdir scope still reports them, and every doctor invocation leaves bytes and metadata unchanged.
- Review tests use independent file copies and controlled sharing locks/hash changes. Assert no usable snapshot after interrupted intake, unchanged live bytes, exact-revision review binding and late-intake blocking.
- JSON/exit-contract tests cover success and every expected domain failure for each command group, including no partial stdout documents or false success on non-commit.
- Retirement tests prove CLI management works with no listening service and emits no touch dependency. Retained scanner/derivation behavior keeps its existing behavioral tests; obsolete server/web/touch tests are removed with their surface rather than re-pinned.
- Preserve useful server-era scanner and derivation tests by moving them to the retained module’s public behavior. Do not maintain compatibility tests for deleted live routes or legacy steady-state readers.

## Out of Scope

- Generated HTML design or implementation, and any replacement live frontend.
- Implementation-ticket decomposition; that follows approval of this specification.
- Executing conversion against real archives, repairing historical dependencies or moving legacy files.
- Background scheduling, automatic refresh/recompute, retry machinery, telemetry, daemons or a central write consumer.
- Multi-machine/network-shared workdir support without separately demonstrated filesystem guarantees.
- Managed deletion or garbage collection of visible revisions, integrations, review intakes, delivery records or archived event history.
- Inventing a universal per-file schema system or making doctor execute arbitrary bundled validators.
- Gating arbitrary manual file copying outside the managed-delivery command.
- Proving absence of external frontend consumers or claiming that all startup mechanisms were discovered.

## Further Notes

- The axis model deliberately supersedes the old prohibition on a declared mainline/delivery target, while retaining append-only creation-order steps, status-driven history and a full forest of valid dependencies. The main axis is not a topology judgment over side axes.
- Filesystem source-of-truth, self-contained new work, explicit import provenance and migration byte-preservation remain binding. Preserved legacy cross-workdir strings are historical records, not permission for new non-self-contained references.
- The source decision record is the completed axis-v2 wayfinder map and its eight resolved tickets. Windows primitive behavior and external frontend consumers remain explicit evidence limits rather than hidden assumptions.
- Implementation should update the architectural decision records for axis/delivery semantics, soft lock coordination and live-service retirement instead of leaving superseded server-era guidance active.
