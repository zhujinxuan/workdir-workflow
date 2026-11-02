# 02 — Audit historical data and frontend retirement boundaries

**Type:** research
**Status:** resolved
**Blocked by:** none
**Labels:** wayfinder:research, ready-for-agent
**Map:** [workdir axis v2 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first; it is the sole store of already-confirmed decisions.
**Assignee:** omp — delegated to BoundaryContracts scout

AFK evidence ticket: agent-runnable, no human input required. Set `Status: claimed` before the investigator starts any work.

Environment constraint: this skill directory is **not** a Git repository (`git rev-parse` observed fatal), so research branches are unavailable. Record findings in the isolated findings file named below; do not initialize Git, move anything, or run tests.

## Question

Where are the true conversion and retirement boundaries in the existing data and frontend? Read-only, bounded primary-source inspection of representative actual Kangping DAGs and package consumers, so the conversion and retirement decisions rest on evidence instead of assumption.

## What to establish

- Conversion-sensitive legacy fields and path variants in representative DAGs, including deprecated reference inputs; also unregistered step directories and shared canonical sources. Record them as facts — do **not** infer provenance for them and do **not** repair them.
- Which UI/server functions are presentation-only versus things the CLI cannot do without them; what `src/web/*`, `src/server/*` (`serve.ts`, `scanner.ts`, `events.ts`) and `src/cli/workdir.ts` each actually require.
- Discoverable callers of the 12721/touch/teleport endpoints, and the startup/event-retention artifacts around `data/events.db`.
- What cannot be established: missing proof of an external consumer must remain recorded as **unknown**, never as a declaration that removal is safe.

## Known context (settled, do not re-derive)

- Already reported inventories are context, not a mandate to re-count or reproduce failures: scout counted 17 workdirs / 137 registered steps across `kangping`, and the 可研修编 publication has 31 registered steps against 33 physical step directories (steps 33 and 35 unregistered; missing 01–03 and status drift are existing facts, not converter repair scope).
- Settled conversion constraint: preserve ids, paths, statuses, input forms, outputs, supersession, environment and provenance; no inferred historical branches, file moves, invented imports or dependency repair; unregistered directories stay untouched.

## Scope and constraints

- Read-only and bounded: representative samples, not exhaustive re-inventories; source-cite every factual claim (path + line where possible).
- No data moves, no lock bypass, no failing-before repro, no actual migration.
- This ticket records evidence and its limits only — **no technical design choice** and no removal verdicts; those belong to the grilling tickets (conversion/retirement cutover).
- On resolution, append the evidence summary and limits under an `## Answer` heading and set `Status: resolved`.

## Findings

Findings file: `../research/boundaries.md` (create on first write; `../research/README.md` explains the local evidence storage and the no-git deviation).

## Answer

Evidence audit complete; see [Historical-data and frontend-retirement boundaries](../research/boundaries.md) for representative source locators, package seams, search scope and remaining unknowns.

Historical DAGs contain mixed path conventions, reference-form cross-workdir inputs, per-file import provenance and shared working sources. Those records and registration gaps must not be silently repaired by conversion. CLI operations do not require the running index service, but the server owns presentation/liveness/file-access routes and a metadata-mutation route; reusable scanner logic is shared with CLI. No additional skill caller was found within the bounded search, which does not prove absence elsewhere.

External consumers, uninspected startup mechanisms and desired event-history retention remain explicit inputs to the retirement decision. No runtime command, test, source/data edit, migration or removal verdict was performed.
