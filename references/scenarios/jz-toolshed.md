# Scenario: jz-toolshed Workdir

Use this scenario when working on an analysis that uses **jz-toolshed** tools or data.

## Location

Workdirs live in the central, branch-independent root — NOT inside the repo:

```
C:/Users/zhu_j/workspace/workdirs/<project>/{YYYY-MM-DD}-{case-name}/
```

Create them with `workdir new <case> --project <project>` (the configured default root; no `--root` needed). Placement is branch-independent: the workdir survives checkouts and branch switches of any repo.

The repo's own `temp/` tree is now an **archive root**: old workdirs remain browseable in the index but are read-only by posture — any CLI mutation there requires `--branch-coupled`. Do not create new workdirs in it.

## Lifecycle

- **Branch-independent** — decoupled from any checkout; nothing in jz-toolshed's git state affects it
- **Outside git** — the workdirs root is not a repo; close finished workdirs with `workdir archive` rather than deleting
- **Self-contained** — never reference another workdir's files; cross-workdir data enters via `workdir import` (hard copy + provenance edge), never hand-cp

## Workdir Structure

```
workdirs/kangping/2026-09-06-kangping-lineups-ppu-pipeline/
├── README.md                       # Purpose, step chain, key decisions
├── workdir-dag.yaml                # Machine-managed (CLI only) — v3: steps, deps, statuses, environment, imported_from
├── step-00-source/                 # Raw data: copied originals + import copies
│   ├── README.md                   # Source provenance, format
│   ├── step-lint.md
│   ├── verify.py
│   └── imported/                   # workdir import copies land here (provenance edges in the dag)
├── step-01-extract/                # First processing
│   ├── README.md                   # Input/Output/Format/Timeline
│   ├── step-lint.md
│   ├── verify.py
│   ├── extract.py
│   └── outputs/
├── step-02-report/                 # Final output
│   ├── README.md
│   ├── step-lint.md
│   ├── verify.py
│   ├── report.py
│   └── publish/report.xlsx
└── ...
```

**v3 rule:** `workdir-dag.yaml` is machine-managed — agents mutate it ONLY via the `workdir` CLI (`bun ~/.agents/skills/workdir-workflow/src/cli/workdir.ts ...`). The review loop lives in the agent↔user dialog; deliverables (tracked by directory convention: `outputs/` | `plots/` | `publish/`) are inspected through the CLI — `workdir status` / `workdir doctor` summarize state and findings (the live web page at `12721` was retired with the frontend; ADR-0005).

## Script Execution

Workdirs are outside any checkout, so uv's walk-up discovery does NOT apply. Run scripts against the checkout the step's `environment.repo` records — for jz-toolshed analyses that is the repo root:

```bash
# Run a step script
uv run --project C:/Users/zhu_j/workspace/jz-toolshed python workdirs/<project>/<workdir>/step-01-extract/extract.py

# Run verification
uv run --project C:/Users/zhu_j/workspace/jz-toolshed python workdirs/<project>/<workdir>/step-01-extract/verify.py
```

(`new-step` captures that environment automatically when run from inside the checkout — or pass `--from-checkout C:/Users/zhu_j/workspace/jz-toolshed`.)

## Path Resolution in Scripts

Scripts reference steps via relative paths:

```python
from pathlib import Path

step_dir = Path(__file__).parent          # Current step
workdir = step_dir.parent                  # Workdir root
source_dir = workdir / "step-00-source"

# Read from previous step
input_file = step_dir / "../step-00-source/outputs/data.parquet"

# Write to current step
output_file = step_dir / "outputs/cleaned.parquet"
output_file.parent.mkdir(exist_ok=True)
```

## Key Rules

1. **No `uv init` in workdirs** — use the recorded checkout's uv environment via `uv run --project <env.repo>`
2. **No standalone `input/` or `output/`** — use step-00 for raw data, outputs stay in their step
3. **No `scripts/` directory** — scripts live in step dirs
4. **No Justfile** — manual execution via the uv idiom above
5. **No DVC or encryption** — deliverables are closed with `workdir archive`
6. **Step-00 is raw data** — copy source files here, never modify originals; other workdirs' files enter via `workdir import`
7. **Every step has step-lint.md + verify.py**

## Creating a Workdir

Always via the `workdir` CLI (never manual mkdir — the CLI acquires the workdir lock and writes workdir-dag.yaml):

```bash
# Create the workdir under the default root (project dir is created if missing)
bun ~/.agents/skills/workdir-workflow/src/cli/workdir.ts new my-experiment --project kangping --skill <invoking-skill>

# Add steps to the main axis — run from inside the tool checkout so environment is captured (or pass --from-checkout)
cd C:/Users/zhu_j/workspace/jz-toolshed
bun ~/.agents/skills/workdir-workflow/src/cli/workdir.ts step new profiles --workdir C:/Users/zhu_j/workspace/workdirs/kangping/<workdir> --axis main --description "Raw turbine profiles"
bun ~/.agents/skills/workdir-workflow/src/cli/workdir.ts step new extract --workdir ... --axis main --inputs "../step-00-profiles/profiles.parquet"
```

There is no board or service: the workdir is immediately visible to the CLI and on disk (`workdir status` / plain reads). The live frontend was retired (ADR-0005).

## Common Patterns

### Using CLI Tools from the Recorded Checkout

jz-toolshed CLI tools run from the repo's uv environment, targeting workdir paths:

```bash
uv run --project C:/Users/zhu_j/workspace/jz-toolshed windfarm-ppu prepare \
  --gpkg workdirs/<project>/<wd>/step-00-source/turbines.gpkg \
  --output-dir workdirs/<project>/<wd>/step-01-prepare/

uv run --project C:/Users/zhu_j/workspace/jz-toolshed turbine-profile extract \
  <uuid> \
  -o workdirs/<project>/<wd>/step-00-profiles/
```

### Importing from Another Workdir

```bash
bun ~/.agents/skills/workdir-workflow/src/cli/workdir.ts import 2026-08-10-kangping-primary-source step-03-export \
  --workdir C:/Users/zhu_j/workspace/workdirs/kangping/<target-workdir>
# hard-copies the source step's outputs/ into <step>/imported/<src-workdir>/<src-step>/ and writes imported_from edges
# default target step: --into > the step-00-raw* step > the single step (pass --into to be explicit)
```

### Verification Chain

```bash
uv run --project C:/Users/zhu_j/workspace/jz-toolshed python workdirs/<p>/<wd>/step-00-source/verify.py
uv run --project C:/Users/zhu_j/workspace/jz-toolshed python workdirs/<p>/<wd>/step-01-extract/verify.py
uv run --project C:/Users/zhu_j/workspace/jz-toolshed python workdirs/<p>/<wd>/step-02-report/verify.py
```
