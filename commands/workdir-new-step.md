---
description: Create a new step in an existing workdir
---

Create a new step via the `workdir` CLI — never by hand.

**Input**: The argument after `/workdir new-step` describes what the step does. Derive a kebab-case name and inputs from context.

**Steps**

1. **Identify the workdir and axis** — from conversation context, cwd, or `workdir status`. On a v4 root every step lives inside an axis: inside the axis folder cwd inference suffices; at the workdir root pass `--axis <id>` (`main` is never selected by default).

2. **Create the step via CLI** (from the workdir or with `--workdir`):

   ```bash
   bun {SKILL}/src/cli/workdir.ts step new <kebab-name> --axis <axis> --skill <invoking-skill> \
     --inputs "../step-00-raw-data/data.parquet;../step-01-extract/outputs/cleaned.parquet" \
     --description "One-line summary"
   ```

   The CLI allocates NN atomically under the workdir lock (parallel agents cannot collide; numbering restarts per axis), scaffolds `README.md` / `step-lint.md`, appends the step to workdir-dag.yaml as `in-progress`, and captures the enclosing checkout as the step's `environment:` block. On an un-converted legacy (v1/v2/v3) root the old-writer command `workdir new-step` serves the same role; v4 roots refuse it with an upgrade instruction.

3. **Fill in the README** — the only hand-edited file. Replace the scaffold's empty tables per `@references/FORMAT-SPEC.md`: Inputs (File/Source/Description), Outputs (planned deliverables), refine the Timeline entry.

4. **Report** — step path, step id, axis, recorded inputs, next actions.

**Guardrails**
- NEVER `mkdir step-NN-*` or edit workdir-dag.yaml by hand — the CLI owns both.
- Always pass `--skill` with the invoking skill's name.
- `step-00-*` is raw data: copied originals, never modified. The CLI does not special-case it — name it `raw-data` (or similar) as any other step.
- Derive inputs from context; if unclear, ask the user.
- Images go in `plots/`, data in `outputs/`, human-facing reports in `publish/`.
