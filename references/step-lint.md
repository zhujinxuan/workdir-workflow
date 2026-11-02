# Step Lint Checklist

Use this checklist when linting a step. Each command references this file.

## Structure Checks

- [ ] `README.md` exists
- [ ] README follows format in `references/FORMAT-SPEC.md`
- [ ] `step-lint.md` exists (this file)
- [ ] Scripts have descriptive names (not `script.py`, `main.py`, `run.py`)

## README Section Checks

- [ ] Has `# step-NN-name` title matching directory name
- [ ] Has one-line summary after title
- [ ] Has `## Inputs` section with table
- [ ] Has `## Outputs` section with table
- [ ] Has `## Timeline` section with at least one entry
- [ ] Analysis content (if any) is in separate `analysis.md`, linked from README

## Inputs Table Checks

- [ ] Every row has `File`, `Source`, `Description`
- [ ] `Source` is `../step-NN-name/`, `external`, or `—`
- [ ] Source step references are valid (directory exists)
- [ ] Source files exist at the referenced path

## Outputs Table Checks

- [ ] Every row has `File`, `Description`, `Consumable By`
- [ ] Data deliverables (parquet, xlsx, csv, json) are in `outputs/`
- [ ] Images (png, svg) are in `plots/` or specified as ad-hoc outputs below
- [ ] `Consumable By` is `../step-NN-name/` or `—`
- [ ] Downstream step references are valid (directory exists)

## Ad-hoc Output Locations

Track non-default output locations here. Images, plots, temp files, etc.

| Location | Content | Notes |
|----------|---------|-------|
| `plots/` | PNG visualizations | Default for images |
| (add rows as needed) | | |

## Timeline Checks

- [ ] Newest entry is first (prepend order)
- [ ] Each entry has date in `**YYYY-MM-DD**` format
- [ ] Entries describe what changed, why, what was provided

## DAG Consistency Checks

- [ ] Step appears in `workdir-dag.yaml` with matching name
- [ ] `workdir-dag.yaml` description matches README summary
- [ ] `workdir-dag.yaml` inputs match README Inputs table
- [ ] `workdir-dag.yaml` outputs match README Outputs table

## v2 Machine-State Checks

- [ ] `workdir status` reports `format: v2` (legacy formats → suggest `migrate`; `unknown`/drift → report, never hand-fix as an agent)
- [ ] Step `status` is a valid enum: pending / in-progress / done / failed / abandoned
- [ ] `superseded_by` (if present) points at an existing step
- [ ] Workdir has at least one `skill:` tag (warning only — provenance axis)
- [ ] Legacy non-padded step dir names (`step-0-*`) → NOTE, not error — folders are never renamed (ADR-0003)
- [ ] workdir-dag.yaml shows no signs of hand-editing drift (schema violations) — all mutations should have gone through the CLI
- [ ] A legacy `tasks.yaml` (pre-2026-08-26 workdirs), if present, is inert — ignore it, never edit or delete it (`@references/stale-formats.md`)

## verify.py (Optional)

verify.py is NOT required. Only create one if the step has specific verification logic discussed and agreed upon. If it exists:

- [ ] `verify.py` runs without error: `uv run python {step}/verify.py`
