# 01 — Audit current persistence and mutation contracts

**Type:** research
**Status:** resolved
**Blocked by:** none
**Labels:** wayfinder:research, ready-for-agent
**Map:** [workdir axis v2 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first; it is the sole store of already-confirmed decisions.
**Assignee:** omp — delegated to CurrentContracts scout

AFK evidence ticket: agent-runnable, no human input required. Set `Status: claimed` before the investigator starts any work.

Environment constraint: this skill directory is **not** a Git repository (`git rev-parse` observed fatal), so research branches are unavailable. Record findings in the isolated findings file named below; do not initialize Git, move anything, or run tests.

## Question

What do the current persistence and mutation code paths actually guarantee today? Primary-source audit establishing the factual baseline that the decision tickets will build on.

## What to establish

Audit `src/core` (`parse.ts`, `schema.ts`, `serialize.ts`, `mutate.ts`, `import.ts`, `migrate.ts`, `touch.ts`, plus `config.ts`, `derive.ts`, `fsutil.ts` where they bear on the question), `src/cli/workdir.ts`, the relevant tests under `tests/`, and persisted-format docs (`references/FORMAT-SPEC.md`, `references/migration.md`, `references/stale-formats.md`, `docs/adr/`). Establish with file:line citations:

- current schema read and write versions, and any version-gated read/write behavior;
- identity and path assumptions: step ids, folder names, relative/absolute/cross-workdir references, `(copied)` annotations;
- single-writer behavior and the concrete concurrency failure windows that exist in the code today;
- atomic-write scope — distinguish atomic rename from a serialized transaction; do **not** rerun the known historical concurrency loss, cite the existing record instead;
- provenance/import semantics;
- verification hooks actually present versus absent.

## Known context (settled, do not re-derive)

- The persisted schema on disk is already version 3; "workflow generation v1/v2" are user-facing generation labels, not YAML version numbers.
- The current CLI reads and writes DAG files directly; status is filesystem-based; touch notifications are best-effort; no running server is required for management.
- The FrontendSeams audit found web routes/assets, event-log liveness, file serving/teleport and the deliverable feed are server responsibilities, and `src/server/scanner.ts` `projectFor` is pure filesystem code.

## Scope and constraints

- Source-cite every factual claim (file:line).
- No code changes, no test executions, no data moves, no repairs.
- This ticket records evidence and its limits only — **no technical design choice**; design belongs to the grilling tickets (canonical persisted model, transaction protocol, conversion/retirement).
- On resolution, append the evidence summary and limits under an `## Answer` heading and set `Status: resolved`.

## Findings

Findings file: `../research/current-contracts.md` (create on first write; `../research/README.md` explains the local evidence storage and the no-git deviation).

## Answer

Evidence audit complete; see [Current persistence and mutation contracts](../research/current-contracts.md) for primary-source citations, parent corrections and explicit limits.

Current persistence is a canonical version-3 serializer with legacy-shape fallback, explicit field whitelists and lossy-salvage risks. Mutations replace the whole file; tmp+rename is not transaction serialization, and mkdir protects an exact directory name rather than global step-number uniqueness. Imports copy bytes separately from provenance registration. The current model records paths/environment/provenance but has no published-result freshness or verification-evidence contract.

No runtime commands, tests, migration, source edits or reproduction of the reported concurrency incident were performed. This resolves factual prerequisites only; future schema, locking, storage and converter choices remain open.
