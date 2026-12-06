# Step Lint Checklist

> **Historical v1–v4 checklist.** Not a live workflow; preserve existing trees as-is. For v5 see [production inspection](../commands/workdir-inspect.md).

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

## Machine-State Checks (v4 roots)

- [ ] The workdir is a format-v4 root — `workdir status` succeeds. A legacy (v1/v2/v3) root refuses with exit 2 and `workdir convert --workdir <dir>` → report the conversion instruction, never hand-fix (`migrate` no longer exists)
- [ ] `workdir status` / `workdir doctor` structured findings are clean — or every finding is relayed with its stable code, expected/actual values and required action (missing input fingerprints = unknown evidence, never "fresh"; stale typed inputs; publication-integrity, verification-evidence and review blockers). `doctor` is read-only and never repairs; `status` on a corrupt v4 root exits 4 with drift findings — report, never hand-fix as an agent
- [ ] Step `status` is a valid enum: pending / in-progress / done / failed / abandoned
- [ ] `superseded_by` (if present) points at an existing step
- [ ] Workdir has at least one `skill:` tag (warning only — provenance axis)
- [ ] Every registered step carries its explicit workdir-root-relative `path`; legacy non-padded step dir names (`step-0-*`) → NOTE, not error — folders are never renamed (ADR-0003)
- [ ] workdir-dag.yaml shows no signs of hand-editing drift (schema violations) — all mutations should have gone through the CLI under the workdir lock
- [ ] A legacy `tasks.yaml` (pre-2026-08-26 workdirs), if present, is inert — ignore it, never edit or delete it (`@references/stale-formats.md`)

## verify.py (Optional)

verify.py is NOT required. Only create one if the step has specific verification logic discussed and agreed upon. If it exists:

- [ ] `verify.py` runs without error: `uv run python {step}/verify.py`
