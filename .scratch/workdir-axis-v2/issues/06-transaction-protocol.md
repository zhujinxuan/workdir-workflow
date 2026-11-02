# 06 — Decide concurrent mutation and crash-consistent delivery protocol

**Type:** grilling
**Status:** resolved
**Blocked by:** 01, 04, 05
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [workdir axis v2 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first; it is the sole store of already-confirmed decisions. Do not reopen settled product decisions without a concrete contradiction and user approval.

HITL decision ticket: requires human-in-the-loop grilling with the user; agents may prepare evidence but the user settles the choices.

Blocked by [01 — Audit current persistence and mutation contracts](01-current-contract-evidence.md), [04 — Decide immutable publication and editable review storage](04-publication-review.md) and [05 — Decide freshness evidence and scoped delivery readiness](05-freshness-readiness.md): the protocol serializes the audited current write paths and orders the settled publication/readiness visibility; unblocked when all three are resolved.

## Question

How do concurrent mutations and crashes stay consistent across structural writes, publication, integration and delivery visibility? Concretely:

- how the root read/validate/allocate/write transaction is serialized (settled in principle: CLI-only structural mutations serialize the complete transaction to prevent lost updates) — the remaining choice is the concrete mechanism;
- how publication, integration and managed-delivery visibility are ordered so consumers never observe partial bundles or false-ready check/use windows;
- file-lock/process ownership semantics and crash cleanup: what state a crashed writer leaves, how the next writer detects it, and what recovery is allowed;
- the allowed filesystem/environment scope for locks and staging (avoiding gratuitous infrastructure, retry machinery or a daemon);
- handling of Office review-file locks without corrupting either the review copy or the publication;
- the concrete failure outcomes and recoverable states for each interference case (lost update, partial bundle, false-ready window, interrupted delivery).

Record the chosen protocol and its failure/recovery analysis here; no implementation in this ticket.

## Agreed inputs (settled, do not reopen)

- CLI-only structural mutations serialize the complete read/validate/allocate/write transaction; the goal is preventing lost updates.
- Review copies are independent bytes in a separate directory precisely because MS Office locks opened files; publication bytes are immutable.
- Doctor is read-only diagnostics — **no automatic repair** is added to doctor; recovery behaviour is a protocol design choice, not a doctor feature.
- The current code already has atomic-rename-style writes and known concurrency failure windows; the historical concurrency loss is documented and must not be rerun — the factual baseline comes from the evidence audit of current persistence and mutation contracts.

## Unresolved decisions (this ticket)

- The concrete serialization/locking mechanism and its crash-recovery rules.
- Ordering and visibility rules for publication/integration/delivery steps.
- Exact scope of allowed filesystem/environment mechanisms (e.g. lock files, staging directories) and what is rejected as gratuitous infra.
- The written list of concrete failure outcomes and their recoverable states.

## Comments

- **2026-11-01 — Q1 scope clarified:** the workdir mutation lock arbitrates CLI/process writers, not human editing of live review copies. CLI-versus-human review-file interference remains governed by ticket 04's explicit saved-byte intake protocol: respect Office/sharing locks, verify source hashes before and after capture, and abort without a usable snapshot on interference. Only the subsequent registry commit enters the CLI-versus-CLI transaction.
- **2026-11-01 — Q1 direction accepted:** use one workdir-wide lock file holding an actual file lock, with lease/heartbeat metadata rather than a lock directory. The CLI invocation is the lock owner; an operation UUID is its primary diagnostic identity, with CLI PID/process-start/hostname as optional diagnostics. An omp subagent's logical ID is not an OS-process identity. Lease-expiry/takeover semantics and fencing remain the next decision.
- **2026-11-02 — Q1/Q2 accepted:** one stable workdir-wide sidecar lock file holds an actual exclusive file lock; the DAG file itself is not locked because atomic replacement changes its identity. Lock acquisition waits at most 20 seconds and then reports `not committed — workdir busy`; ownership lasts until explicit release or process death, with no timed takeover. Lease/heartbeat data is diagnostic only. Computation, copying and verification occur outside the lock. Each commit re-reads the latest root metadata under the lock, validates/rebases the operation, allocates IDs, atomically replaces metadata and releases immediately; stale preconditions abort rather than overwrite newer state.
- **2026-11-02 — Q3 accepted:** publication is registry-last. Complete and verify staged bytes under an operation-UUID directory; under the workdir lock, revalidate, allocate the revision, move the complete revision to its final same-filesystem path, then atomically register it and advance `current_revision` in one root commit. Root registration alone makes a publication visible. Interruption before registration leaves an invisible private or final-path orphan; after registration the revision is complete. Registry-first publication is rejected. A request queue consumed by a central subagent was considered as a possible future single-writer design but is not adopted here.
- **2026-11-02 — Q4 accepted:** integration registration is last. The output revision is completely published first; under the workdir lock, the integration step and exact input/output revisions are revalidated, then the immutable integration record is appended in one atomic root commit. Interruption after publication but before integration leaves a visible but unintegrated output and blocks managed delivery. Integration-before-publication is rejected; historical integrations never change.
- **2026-11-02 — Q5 accepted:** managed delivery uses two-pass staged, registry-last commit. Resolve the target, run the shared scoped gate and stage the complete artifacts outside the lock; under the lock, re-read and compare all target/revision/integration/verification/review expectations, aborting on change. Install the complete delivery at its final same-filesystem path, then atomically register a delivery record binding target, exact integrated revision and member hashes. Installation without registration is an invisible orphan. The delivery record supplies audit/visibility, never a persisted readiness stamp; later upstream movement can create subsequent staleness without rewriting the delivery's commit-time facts.
- **2026-11-02 — Q6 accepted:** the stable sidecar lock file is retained, never unlinked during ordinary recovery. Process death releases the OS lock; the next writer may acquire immediately and replace stale owner/heartbeat metadata. PID and lease data are diagnostic, never an additional acquisition gate.
- **2026-11-02 — Q7 accepted:** private and final-path unregistered orphans are invisible, doctor-reported and nonblocking for unrelated work. Allocation skips existing orphan paths. Same-operation resume requires full byte/precondition revalidation; explicit cleanup may discard unregistered artifacts. No age-based/automatic deletion or doctor repair; registered immutable records are untouched. Never-registered indices may be reused only after explicit orphan discard; existing orphan paths are never overwritten.
- **2026-11-02 — Q9 accepted:** lock timeout means no commit with staging retained; staging crashes leave private orphans; installation-before-registration crashes leave invisible final-path orphans; registered publications/deliveries are complete; publication-before-integration interruption blocks managed delivery; changed delivery expectations abort without final changes; Office/sharing locks or mid-capture changes abort intake without a usable snapshot or live-file overwrite; registered immutable corruption is a doctor integrity finding without repair; atomic root replacement yields old or new complete state, while actual corruption is reported rather than silently repaired.
- **2026-11-02 — Q1/Q6 reconsideration:** the user prefers to avoid OS file locking because of practical Windows concerns. Candidate replacement: a fixed-name lock file created atomically with exclusive-create semantics and containing operation/lease metadata. Pure lease-expiry takeover is not assumed safe; owner-liveness and stale-file recovery semantics are being re-settled. Other accepted staging, registry-last and failure-visibility decisions remain unchanged.
- **2026-11-02 — Q1/Q2/Q6 amended and Q8 accepted:** avoid OS-held file locks. Acquire one fixed-name lock file by atomic exclusive creation; record operation UUID, CLI PID/process-start/hostname, creation time and lease expiry. Existing ownership waits at most 20 seconds, then reports `not committed — workdir busy`. The owner performs only re-read/validate/rebase/allocate/atomic-write in the critical section and removes the file in `finally` only when its UUID matches. Renew an outlived lease as needed; expiry triggers checks but never timed takeover. Expired owners are recovered automatically only when CLI-process death is conclusively established, remain blocked when alive, and require explicit recovery when unknown or metadata is incomplete. Stale files are atomically quarantined before reacquisition. Allowed mechanisms are exclusive-create files, diagnostic metadata, operation-UUID staging, hashes, same-filesystem atomic rename and atomic root replacement—no daemon, central consumer, database, network lock service, scheduler or automatic retry layer. Network-shared/multi-machine access is not assumed supported without equivalent filesystem guarantees. This supersedes the earlier OS-lock and retain-stale-lock-file decisions; all staging/registry-last and orphan/failure decisions remain.
- **2026-11-02 — platform evidence:** [Windows locking primitives](../research/windows-locking-primitives.md) supports avoiding a portable OS-lock dependency: neither Node nor Bun documents one, while both expose exclusive-create through `node:fs`. It also confirms that pure lease-expiry takeover requires storage-side fencing and is rejected here. Evidence limit: Win32 documents `CREATE_NEW` exists→fail but does not explicitly state atomicity; `MoveFileEx`/`ReplaceFile` do not document atomic replacement, and `ReplaceFile` documents partial-failure states. The accepted protocol therefore requires runtime primitive-conformance proof on supported filesystems before crash consistency can be claimed; this is an implementation/handoff acceptance prerequisite, not a claim that current Windows behavior was tested.
- **2026-11-02 — Q10 scope clarified:** the protocol is not Windows-only. Windows is the current priority target, with macOS/Linux equally inside the intended portable design. Primitive-conformance acceptance applies per supported OS/filesystem/runtime combination; no platform is declared crash-consistent merely from documentation or another platform's results. Network/shared filesystems remain outside assumed support unless separately validated.
- **2026-11-02 — Q10 accepted and soft-lock requirement settled:** the per-platform conformance gate is accepted. The lock is soft/cooperative, with bounded acquisition and automatic dead-owner recovery so a departed subagent, interrupted network connection or abrupt machine crash cannot create a permanent hard lock. Ownership belongs to the CLI invocation, not subagent connectivity: network loss alone proves neither CLI death nor permission to take over. Dead/rebooted owners recover automatically when conclusively established; unknown ownership still requires explicit recovery, and no lock is stolen solely because time passed.

## Not asked here

Whether structural mutations need serialization (settled: yes), whether doctor may repair (settled: no), or whether a daemon/retry layer is introduced (settled direction: avoid).

## Answer

The workdir uses a soft, cooperative CLI × CLI lock: one fixed-name lock file acquired by atomic exclusive creation, containing an operation UUID, CLI PID/process-start/hostname and lease diagnostics. Human review editing is outside this lock and remains governed by the explicit saved-byte intake protocol. A contender waits at most 20 seconds, then reports `not committed — workdir busy`. The owner performs only re-read → validate/rebase → allocate → atomic metadata write inside the critical section; computation, copying and verification stay outside. Normal release removes the file in `finally` only when its UUID matches.

The lock is lease-aware but never stolen merely because time passed. Lease expiry triggers recovery checks and may be renewed by a live long commit. An expired owner is automatically quarantined and recovered only when CLI-process death or machine reboot is conclusively established; a live owner stays exclusive, while unknown/incomplete ownership requires explicit recovery. Subagent network loss is not itself CLI death. This soft policy bounds waiting and prevents permanent crash leftovers without introducing unsafe timed takeover.

Publication, integration and managed delivery are staged and registry-last. A publication is completed and verified under an operation-UUID staging directory, moved to its final same-filesystem path under the lock, then registered together with its `current_revision` update. Integration is appended only after its exact output publication and input revisions have been revalidated; interruption leaves a visible but unintegrated output that blocks managed delivery. Managed delivery runs the shared scoped gate and stages complete artifacts, rechecks every target/revision/integration/verification/review expectation under the lock, installs the complete delivery, then registers a delivery record binding the target, exact integrated revision and member hashes. That record is audit/visibility evidence, never a persisted readiness stamp.

| Failure/interference | Required state and recovery |
|---|---|
| Lock wait exceeds 20 seconds | No commit; staging remains available for explicit resume or discard. |
| Crash during staging/verification | Invisible private orphan; no registry change. |
| Crash after final-path installation but before registration | Invisible final-path orphan; resume only after full byte/precondition revalidation, or explicitly discard. |
| Crash after publication/delivery registration | The complete registered artifact set remains visible. |
| Crash after publication but before integration | Output remains visible but unintegrated; managed delivery is blocked. |
| Delivery expectations change during staging | Abort without final-path or registry changes. |
| Office/sharing lock or mid-capture review change | Abort intake; live review bytes stay unchanged and no usable snapshot is created. |
| Changed/missing registered immutable bytes | Doctor reports an integrity finding; no automatic repair. |
| Atomic root replacement interruption | Next mutation validates the old or new complete state; actual corruption is reported, never silently repaired. |

Unregistered orphans never block unrelated work and allocation never overwrites their paths. Recovery may resume the same operation after revalidation or explicitly discard unregistered artifacts; there is no age-based deletion, automatic cleanup or doctor repair. Registered publications, integrations, intakes and deliveries remain immutable. A never-registered index may be reused only after explicit orphan discard.

The mechanism scope is portable ordinary-file coordination: exclusive-create lock files, diagnostic metadata, operation-UUID staging, hashes, same-filesystem final installation and atomic root replacement. No daemon, central consumer, database, network lock service, scheduler or automatic retry layer is introduced. Windows is the current priority but not the sole target; macOS/Linux use the same protocol. Each supported OS/filesystem/runtime combination must pass conformance checks for exclusive creation, failure-atomic replacement/installation and stale-lock recovery before crash consistency is claimed. Windows documentation leaves these guarantees unverified, as recorded in [Windows locking primitives](../research/windows-locking-primitives.md); network/shared filesystems require separate validation.

