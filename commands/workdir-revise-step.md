---
description: Revise an existing step in a workdir
---

Revise an existing step: scripts, README, configs — and record input/output changes via the CLI.

**Input**: The argument after `/workdir revise-step` describes what to change. Find the target step(s) from the prompt.

**Steps**

1. **Find the target step** — by name, by `workdir status` output, or ask if ambiguous.

2. **Read current state** — `{step}/README.md`, `workdir status --workdir {workdir}` (JSON), relevant scripts.

3. **Apply changes** — add/modify scripts, reorganize outputs, edit configs. Hand-edits to scripts/README/configs are fine.

4. **Record structural changes via CLI**:

   ```bash
   # new or removed inputs/outputs
   bun {SKILL}/src/cli/workdir.ts io <step-id> --outputs "outputs/new-result.parquet" --adhoc "plots/curve.png"
   bun {SKILL}/src/cli/workdir.ts io <step-id> --rm "outputs/obsolete.parquet"

   # if the revision replaces the step's approach entirely, prefer a NEW step + supersede:
   bun {SKILL}/src/cli/workdir.ts new-step <new-approach> --inputs "..."
   bun {SKILL}/src/cli/workdir.ts supersede <old-step> <new-step>
   ```

5. **Update README** — Inputs/Outputs tables to match, prepend a Timeline entry (never edit old entries).

6. **Close out status** — `step-status` if the revision changes lifecycle state.

**Guardrails**
- workdir-dag.yaml changes go through `io`/`supersede`/`step-status` — never hand-edit workdir-dag.yaml.
- README Timeline is prepend-only.
- If downstream steps consume changed outputs, say so in the report.
