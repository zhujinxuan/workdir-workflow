---
description: Work on the current step in a workdir
---

Do work in the current step: run scripts, generate outputs, analyze — and keep the machine-readable state current.

**Input**: The argument after `/workdir current-step` describes what to do.

**Steps**

1. **Identify the current step** — usually the most recent `in-progress` step (`workdir status` shows statuses). If unclear, ask.

2. **Do the work** — run scripts, generate outputs, analyze.

3. **Organize outputs** — data → `outputs/`, images → `plots/`, human-facing reports → `publish/`.

4. **Record what was produced via CLI**:

   ```bash
   bun {SKILL}/src/cli/workdir.ts io <step-id> --outputs "outputs/result.parquet" --adhoc "plots/8760-curve.png"
   bun {SKILL}/src/cli/workdir.ts step-status <step-id> done   # when the step is complete
   ```

5. **Update README** — Outputs table, prepend Timeline entry.

6. **Report** — work done, files produced, state changes recorded.

**Guardrails**
- Every produced file the DAG should know about goes through `io` — the index service's deliverables feed is only as good as these records.
- Data deliverables in `outputs/`; images in `plots/`; reports in `publish/`.
- If work reveals new inputs, record them (`io --inputs`) and update the README Inputs table.
- Timeline prepend-only.
