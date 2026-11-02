---
description: Lint steps in a workdir
---

Lint one or more steps. Read-only — never modify files during lint.

**Input**: a step name, a description, or "all".

**Lint reference**: `@references/step-lint.md`

**Steps**

1. **Identify target step(s)** — "all" collects every `step-*/` dir; otherwise match by name/description.

2. **Machine-level check first** (v4 roots):

   ```bash
   bun {SKILL}/src/cli/workdir.ts status --workdir {workdir}
   bun {SKILL}/src/cli/workdir.ts doctor --workdir {workdir}   # add --axis / --delivery-target to scope
   ```

   - The steady-state CLI operates only on format-v4 roots; a legacy (v1/v2/v3) root refuses with exit 2 and `workdir convert --workdir <dir>` — report that, never hand-fix.
   - `status` reports a corrupt v4 root as structured findings (exit 4) — report as drift; never hand-fix as an agent.
   - `doctor` findings (stable codes, expected/actual, required actions) are the machine-level issues to relay: missing fingerprints (unknown evidence), stale handoffs, integrity/verification/review blockers. Read-only — it never repairs.
   - Missing `skill:` tag in `tags` → warning (provenance axis incomplete).

3. **Per-step checks** per `@references/step-lint.md` — README structure, table completeness, script naming, dag↔README consistency, plus:
   - [ ] Step `status` is a valid enum value (pending/in-progress/done/failed/abandoned)
   - [ ] `superseded_by` points at an existing step
   - [ ] Every registered step carries its explicit root-relative `path`; legacy non-padded step dir names (`step-0-*`) → NOTE, not error (ADR-0003: folders are never renamed)

4. **Report** — table of checks per step, issues with suggested fixes (CLI invocations, not hand edits).

**Guardrails**
- Read-only. Suggest fixes as `workdir` CLI commands.
- workdir-dag.yaml vs README disagreement → report both, suggest which to update (usually via `step io`).
