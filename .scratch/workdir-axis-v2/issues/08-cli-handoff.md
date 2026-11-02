# 08 — Decide observable CLI contracts and specification handoff criteria

**Type:** grilling
**Status:** resolved
**Blocked by:** 05, 06, 07
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [workdir axis v2 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first; it is the sole store of already-confirmed decisions. Do not reopen settled product decisions without a concrete contradiction and user approval.

HITL decision ticket: requires human-in-the-loop grilling with the user; agents may prepare evidence but the user settles the choices.

Blocked by [05 — Decide freshness evidence and scoped delivery readiness](05-freshness-readiness.md), [06 — Decide concurrent mutation and crash-consistent delivery protocol](06-transaction-protocol.md) and [07 — Decide lossless conversion and frontend retirement cutover](07-conversion-retirement.md): the CLI surface exposes the settled readiness rules, protocol and cutover; unblocked when all three are resolved.

## Question

What does the v2 CLI look like from the outside, and is every technical choice settled enough to author the specification? Concretely:

- externally observable lifecycle commands and selection semantics for axes, steps, branch inputs, continuations, results/revisions, reviews, integration and current delivery targets;
- cwd-based versus explicit scope arguments for every command;
- human-oriented versus machine-readable output modes, and which commands expose which;
- doctor blocker/exit semantics and the shared enforced gate that also runs inside managed final delivery;
- a narrow command set — exact names are **not** dictated by the illustrative command examples elsewhere; this ticket chooses the final surface;
- the scenario matrix the eventual specification must cover: follow-update, consumer pin, missing integration, outdated final file, late human review, concurrent writers, all-main conversion, independent side axis;
- the handoff verdict: determine whether all technical choices are resolved so the spec can be authored.

This ticket does **not** write the spec and does **not** create implementation tickets.

## Agreed inputs (settled, do not reopen)

- CLI is the machine/agent management interface and the doctor interface; human overview should preferably be generated HTML, which remains out of scope for this effort.
- The delivery-first information model is retained independently of rendering.
- One read-only doctor validator serves whole-workdir, axis-level and selected-deliverable scopes; shared checks also run automatically in the managed final-delivery gate; doctor blocks nothing silently and repairs nothing.
- Structural mutations serialize the complete transaction (per the transaction-protocol decision).
- Delivery targets are explicitly designated; default-follow with optional per-consumer pinning governs upstream inputs.

## Unresolved decisions (this ticket)

- The command set and per-command selection/scope semantics.
- Output-mode split (human vs machine) and doctor exit/blocker reporting contract.
- The written scenario matrix and its coverage of the eight listed situations.
- The handoff checklist: which decisions must be resolved before spec authoring, and whether they all are.

## Comments

- **2026-11-02 — Q1 accepted:** the supported surface is `new`, `status`, `axis`, `step`, `intake`, `result`, `review`, `integrate`, `delivery`, `import`, `doctor`, `convert`, `recover`, and existing `title/tag/archive`, with the settled lifecycle operations and no scheduler/daemon/HTML command.
- **2026-11-02 — Q2 accepted:** every command takes `--workdir`, otherwise cwd walks up; registered cwd paths infer scope, root-level axis mutations require explicit `--axis`, and exact canonical `AXIS/STEP`, `AXIS/RESULT` and `AXIS/RESULT@REVISION` selectors never guess from titles/newest state.
- **2026-11-02 — Q3 accepted:** all commands provide human output and one-document `--json`; mutation success follows commit, findings share the structured doctor/gate model, and exit codes are 0 success/no blocker, 1 doctor/gate blocker, 2 usage/selection/validation, 3 lock/drift/precondition non-commit, 4 filesystem/platform/corruption/internal failure.
- **2026-11-02 — Q4 accepted:** the specification must cover follow update, consumer pin, missing integration, outdated final file, late review, concurrent writers, all-main conversion and independent side axis, plus ticket 06 crash/orphan and ticket 07 conversion-interruption matrices.
- **2026-11-02 — Q5 accepted:** verdict READY FOR SPECIFICATION. Handoff covers all settled schemas/storage/evidence/readiness/transactions/conversion/retirement/CLI/scenarios and per-platform conformance checks. Windows runtime proof and unknown external consumers/startup remain explicit implementation/retirement limits, not spec-authoring blockers.

## Not asked here

Whether HTML is built now (settled: out of scope), whether delivery targets are inferred (settled: explicit), or which exact command names to reuse from earlier illustrative examples (explicitly not binding).

## Answer

### Command surface

| Command/group | Operations |
|---|---|
| `workdir new` | Create a workdir. |
| `workdir status` | Read root, axis, result or delivery overview. |
| `workdir axis new/list/show` | Create ordinary/branch/continuation axes using `--branch-from AXIS/STEP`, `--continues-from AXIS` and repeated `--intake`; inspect purpose/contracts. |
| `workdir step new/show/status/io/supersede` | Create steps, change lifecycle state, declare inputs/outputs and record supersession. |
| `workdir intake add/show/pin/follow/refresh` | Declare named cross-axis consumers; follow current or explicitly pin/refresh/unpin exact revisions with reasons. |
| `workdir result publish/show/select/supersede` | Stage/verify/register revisions, inspect them, select `current_revision` and mark result names superseded. Publication advances current by default. |
| `workdir review new/show/intake/resolve` | Create selected-member reviews, capture explicit saved-byte intakes and record reconciliation dispositions. |
| `workdir integrate` | Register immutable exact-input→output integration for an explicit integration step. |
| `workdir delivery target/show/deliver` | Designate/remove explicit targets, inspect readiness and run staged gated delivery. |
| `workdir import` | Hard-copy another workdir's declared outputs with provenance. |
| `workdir doctor` | Read-only whole-workdir, axis or selected-delivery validation. |
| `workdir convert` | Explicit journaled legacy/v2/v3→v4 conversion. |
| `workdir recover` | Explicit unknown-lock recovery and orphan resume/discard; conclusive dead-owner recovery is automatic. |
| `workdir title/tag/archive` | Existing workdir metadata operations. |

Historical revisions and integrations are immutable. Mutation success is reported only after its registry commit. No scheduler, daemon, separate verification runner or HTML command is introduced.

### Selection and scope

Every command accepts `--workdir PATH`; otherwise it walks upward from cwd to the nearest root DAG. cwd inside a registered step infers axis+step, cwd inside an axis infers axis, and converted root-level steps resolve through registered explicit paths. Explicit selectors override inference. Ambiguous/unregistered paths fail. At the workdir root, axis-scoped mutations require `--axis` rather than silently selecting `main`.

Canonical selectors are `AXIS/STEP`, `AXIS/RESULT` and `AXIS/RESULT@rN:sha256:HASH`. Pins, review sources, integrations and pinned deliveries persist the full resolved revision even when selected through current. IDs match exactly; display titles, newest steps, mtimes and latest publications never select implicitly. Root `status`/`doctor` need no axis; scoped forms accept `--axis` or `--delivery-target`.

### Output and exits

Human-readable output is the default. Every command supports `--json` as exactly one stable JSON document on stdout for success and expected domain failures. Mutation JSON reports committed canonical IDs, revision/target state and operation UUID. `status`, `doctor` and the managed gate share findings with stable code, severity, scope/target, subject/path, expected/actual values, dependency path, reason, required action and root-cause links.

| Exit | Contract |
|---|---|
| `0` | Committed/successful read; doctor has no scope-blocking error. Informational findings may remain. |
| `1` | Doctor/gate blocker: stale, unintegrated, verification failure, unknown required evidence, unresolved review or integrity failure. Managed delivery makes no commit. |
| `2` | Usage, selection or validation refusal before mutation. |
| `3` | Not committed due to lock timeout, concurrent source drift or stale preconditions. |
| `4` | Filesystem/platform failure, corrupt state or unexpected internal error. |

### Required scenario matrix

| Scenario | Required observable behavior |
|---|---|
| Follow update | Current movement propagates stale through the required path; explicit reintegration/rebuild restores readiness. |
| Consumer pin | Upstream movement does not propagate through the pin, while integrity/evidence checks retain the historical closure; refresh moves the pin explicitly. |
| Missing integration | Current publication without exact integration is unintegrated and not ready. |
| Outdated final file | Expected-revision or member-fingerprint mismatch makes an integrated/delivered artifact stale and requires rebuild/redelivery. |
| Late human review | A later captured intake on the required revision reopens its blocker; resolving only an earlier intake is insufficient, while uncaptured live edits remain informational. |
| Concurrent writers | Lock wait/revalidation prevents lost updates; timeout exits `3`; dead-owner recovery leaves no hard crash lock. |
| All-main conversion | Mixed legacy records convert losslessly to `main`, preserving drift/unknown evidence and following journaled interruption recovery without file moves. |
| Independent side axis | Unrelated findings do not block selected main delivery but remain visible to whole-workdir doctor. |

Ticket 06's crash/orphan matrix and ticket 07's conversion-interruption cases are mandatory additional scenarios.

### Handoff verdict

**READY FOR SPECIFICATION.** The handoff comprises v4 schemas/identities/paths/dependencies/lineage; canonical hashing and publication/review/evidence storage; freshness/readiness/findings; transaction/recovery state machines; conversion invariants and retirement scope; these CLI contracts; all scenario matrices; and per-OS/filesystem primitive-conformance acceptance checks.

Windows primitive behavior still requires implementation-time conformance evidence before crash consistency is claimed. Unknown external consumers/startup mechanisms prevent a consumer-free safe-removal claim; retirement remains a deliberate breaking cutover. Neither limit blocks specification authoring. HTML design/build, implementation and implementation-ticket decomposition remain outside this effort.

