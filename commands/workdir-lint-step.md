---
description: Lint steps in a workdir
---

Lint one or more steps. Read-only — never modify files during lint.

**Input**: a step name, a description, or "all".

**Lint reference**: `@references/step-lint.md`

**Steps**

1. **Identify target step(s)** — "all" collects every `step-*/` dir; otherwise match by name/description.

2. **Machine-level check first**:

   ```bash
   bun {SKILL}/src/cli/workdir.ts status --workdir {workdir}
   ```

   - `format: unknown` or non-empty `drift` → report as drift; suggest `migrate` for legacy formats.
   - Missing `skill:` tag in `tags` → warning (provenance axis incomplete).

3. **Per-step checks** per `@references/step-lint.md` — README structure, table completeness, script naming, dag↔README consistency, plus v2 checks:
   - [ ] Step `status` is a valid enum value (pending/in-progress/done/failed/abandoned)
   - [ ] `superseded_by` points at an existing step
   - [ ] Legacy non-padded step dir names (`step-0-*`) → NOTE, not error (ADR-0003: folders are never renamed)

4. **Report** — table of checks per step, issues with suggested fixes (CLI invocations, not hand edits).

**Guardrails**
- Read-only. Suggest fixes as `workdir` CLI commands.
- workdir-dag.yaml vs README disagreement → report both, suggest which to update (usually via `io`).
