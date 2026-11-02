---
description: Create a new step in an existing workdir
---

Create a new step via the `workdir` CLI — never by hand.

**Input**: The argument after `/workdir new-step` describes what the step does. Derive a kebab-case name and inputs from context.

**Steps**

1. **Identify the workdir** — from conversation context or cwd. If multiple exist, ask.

2. **Create the step via CLI** (from the workdir or with `--workdir`):

   ```bash
   bun {SKILL}/src/cli/workdir.ts new-step <kebab-name> --skill <invoking-skill> \
     --inputs "../step-00-raw-data/data.parquet;../step-01-extract/outputs/cleaned.parquet" \
     --description "One-line summary"
   ```

   The CLI allocates NN atomically (parallel agents cannot collide), scaffolds `README.md` / `step-lint.md`, appends the step to workdir-dag.yaml as `in-progress`, and notifies the index service.

3. **Fill in the README** — the only hand-edited file. Replace the scaffold's empty tables per `@references/FORMAT-SPEC.md`: Inputs (File/Source/Description), Outputs (planned deliverables), refine the Timeline entry.

4. **Report** — step path, step id, recorded inputs, next actions.

**Guardrails**
- NEVER `mkdir step-NN-*` or edit workdir-dag.yaml by hand — the CLI owns both.
- Always pass `--skill` with the invoking skill's name.
- `step-00-*` is raw data: copied originals, never modified. The CLI does not special-case it — name it `raw-data` (or similar) as any other step.
- Derive inputs from context; if unclear, ask the user.
- Images go in `plots/`, data in `outputs/`, human-facing reports in `publish/`.
