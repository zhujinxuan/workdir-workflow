# Scenario: QGIS Workdir

Use this scenario when working in a **QGIS spatial analysis project**.

## Location

Workdirs live under one of three categories, selected by purpose:

| Category | Location | Purpose |
|----------|----------|---------|
| **decisions** | `decisions/{date}-{case}/` | Engineering evaluations, design choices, analysis |
| **resources** | `resources/{date}-{case}/` | External inputs, reference data, downloads |
| **publish** | `publish/{date}-{case}/` | Deliverables for external stakeholders |

## Lifecycle

- **Persistent** — documentation and scripts are tracked in Git; binary files are ignored by Git and are either plain workspace files or DVC-tracked when ≥ 50 MB / user-requested.
- **DVC for very large files** — only files ≥ 50 MB (or user-explicit request) are tracked via DVC. Small/medium GPKG, DXF, SHP, PDF stay as plain workspace files.
- **Root UV only** — scripts run via `uv run python decisions/{workdir}/{step}/script.py`

## Prerequisites

- [uv](https://docs.astral.sh/uv/) installed
- [git](https://git-scm.com/) initialized in project root
- [dvc](https://dvc.org/) initialized (for very large file tracking, ≥ 50 MB or user request)
- [age](https://github.com/FiloSottile/age) installed (for encryption, optional)
- [just](https://github.com/casey/just) installed (recommended)

Common geospatial dependencies in root `pyproject.toml`:
```bash
uv add geopandas shapely pyproj simplekml openpyxl pandas
```

## Workdir Structure

```
decisions/2026-05-24-turbine-layout/
├── README.md                       # Objective, inputs, step chain, decision log
├── workdir-dag.yaml                # Machine-managed (CLI only) — steps, deps, statuses
├── Justfile                        # Task automation (step1, step2, all, verify, clean)
├── step-00-survey-data/            # Raw data: source files from survey team
│   ├── README.md                   # Source provenance, CRS, layers, format
│   ├── step-lint.md
│   ├── verify.py
│   ├── survey.gpkg                 # Copied originals (immutable)
│   └── turbine-pts.kml
├── step-01-apply-constraints/      # First processing
│   ├── README.md                   # Input/Output/Format/Usage/Timeline
│   ├── step-lint.md
│   ├── verify.py
│   ├── filter.py
│   └── filtered.gpkg
├── step-02-select-layout/          # Final decision
│   ├── README.md
│   ├── step-lint.md
│   ├── verify.py
│   ├── select.py
│   └── selected-layout.gpkg
└── step-03-publish/                # Deliverable generation
    ├── README.md
    ├── step-lint.md
    ├── verify.py
    ├── export.py
    └── deliverable.dxf
```

**v2 rule:** `workdir-dag.yaml` is machine-managed via the `workdir` CLI only. The review loop lives in the agent↔user dialog; deliverables are tracked by directory convention (`outputs/` | `plots/` | `publish/`) and read straight from disk — there is no workdir page; the live frontend was retired (ADR-0005).

## Script Execution

All scripts run from project root via root UV:

```bash
# Run a step script
uv run python decisions/2026-05-24-turbine-layout/step-01-apply-constraints/filter.py

# Or via Justfile (recommended for multi-step workflows)
just step1
just all

# Run verification
just verify
```

## Justfile Convention

Every workdir has a `Justfile` defining runnable steps:

```makefile
# Justfile for decisions/2026-05-24-turbine-layout/

step1:
    uv run python step-01-apply-constraints/filter.py

step2: step1
    uv run python step-02-select-layout/select.py

step3: step2
    uv run python step-03-publish/export.py

all: step1 step2 step3

verify:
    uv run python step-00-survey-data/verify.py
    uv run python step-01-apply-constraints/verify.py
    uv run python step-02-select-layout/verify.py
    uv run python step-03-publish/verify.py

clean:
    rm -rf step-01-apply-constraints/filtered.gpkg
    rm -rf step-02-select-layout/selected-layout.gpkg
    rm -rf step-03-publish/deliverable.dxf

pull:
    dvc pull

push:
    dvc push
```

## Path Resolution in Scripts

Scripts reference steps via relative paths:

```python
from pathlib import Path

step_dir = Path(__file__).parent          # Current step
workdir = step_dir.parent                  # Workdir root

# Read from step-00 (raw data)
raw_gpkg = step_dir / "../step-00-survey-data/survey.gpkg"

# Write to current step
output = step_dir / "filtered.gpkg"
```

## Coordinate System Convention

Default CRS for Chinese projects: **EPSG:4529** (CGCS2000 / 3-degree Gauss-Kruger CM 108°E).

Input data is typically in WGS84 (EPSG:4326). Scripts should reproject to the project's CRS for outputs. Check the project's AGENTS.md or README.md for the specific CRS — do NOT assume EPSG:4524 or any hardcoded value.

Use `scripts/qgis/crs_lookup.py` to determine CRS from coordinates or zone:

```bash
uv run python scripts/qgis/crs_lookup.py 41567222.64 4946744.36   # From coordinates
uv run python scripts/qgis/crs_lookup.py --zone 41                 # From zone number
uv run python scripts/qgis/crs_lookup.py --cm 123                  # From central meridian
```

See `references/scenarios/qgis/cgcs2000-crs-reference.md` for the full zone table.

### CRS in Scripts

```python
import geopandas as gpd

# Read and reproject
gdf = gpd.read_file("step-00-survey-data/survey.gpkg")
if gdf.crs != "EPSG:4529":
    gdf = gdf.to_crs("EPSG:4529")

# Write with CRS
gdf.to_file("output.gpkg", driver="GPKG")
```

## DVC Workflow

Only DVC-track files that are ≥ 50 MB or explicitly requested by the user. Most GPKG, DXF, SHP, PDF outputs in a step are small enough to stay as plain workspace files.

**Step-00 raw data exception:** Input files copied into `step-00-raw/` (source DXF, survey GPKG, etc.) may be DVC-tracked even when small, because they are required to reproduce the experiment. However, this requires an explicit user request; do not DVC-track step-00 files by default.

```bash
# Example: only DVC-track a very large raster or merged dataset
dvc add resources/2026-04-15-dem/dem.tif
git add resources/2026-04-15-dem/dem.tif.dvc .gitignore
git commit -m "Add large DEM"
dvc push
```

See `references/scenarios/qgis/dvc-guide.md` for DVC remote configuration.

## Encryption (Optional, User-Initiated)

Only when user explicitly marks files as sensitive:

```bash
age-keygen -o key.txt
age -e -i key.txt -o file.pdf.age file.pdf
dvc add file.pdf.age
```

See `references/scenarios/qgis/encryption-guide.md` for full setup.

## Key Rules

1. **Root UV only** — no `uv init` in workdirs, all deps in root `pyproject.toml`
2. **DVC for very large binaries** — only GPKG, TIF, DXF, PDF, etc. ≥ 50 MB (or user-explicit) are tracked by DVC. Smaller deliverables stay as plain workspace files.
3. **Justfile for automation** — every workdir has one with step1/step2/all/verify/clean
4. **Step-00 is raw data** — copy survey/external data here, never modify originals
5. **Every step has step-lint.md + verify.py**
6. **CRS from project config** — don't hardcode, read from project AGENTS.md
7. **Do NOT reorganize existing files** — unless user explicitly asks

## Decision-Level README Template

```markdown
# {Decision Title} — {Date}

## Objective
One paragraph on what this decision evaluates.

## Inputs
- `step-00-survey-data/survey.gpkg` — Source: survey team, layers: [a, b, c]
- `step-00-survey-data/turbine-pts.kml` — Source: client, KML format

## Workflow

step-00-survey-data/     ← Raw survey data
    │
    ▼
step-01-apply-constraints/  ← Filter by slope, setback, exclusion zones
    │
    ▼
step-02-select-layout/      ← Optimize placement, multi-criteria scoring
    │
    ▼
step-03-publish/            ← DXF/GPKG deliverables

## Decision Log

| Date | Decision | Rationale | Impact |
|------|----------|-----------|--------|
| 2026-05-24 | Use 5MW turbines | Client requirement | All capacity calcs |
```

## Common Patterns

### Creating a New Decision Package

Always via the `workdir` CLI (never manual mkdir — the CLI acquires the workdir lock and writes workdir-dag.yaml):

```bash
bun .agents/skills/workdir-workflow/src/cli/workdir.ts new turbine-layout --root <path-to-decisions> --skill <invoking-skill>
cd decisions/2026-05-24-turbine-layout/axis-1-main
bun ~/.agents/skills/workdir-workflow/src/cli/workdir.ts step new survey-data --description "Raw survey data"
bun ~/.agents/skills/workdir-workflow/src/cli/workdir.ts step new apply-constraints
bun ~/.agents/skills/workdir-workflow/src/cli/workdir.ts step new select-layout
```

Then add the Justfile by hand (scenario-specific, not CLI-managed).

### Output Formats

| Format | Extension | Use Case |
|--------|-----------|----------|
| GeoPackage | .gpkg | Vector data exchange (primary) |
| GeoTIFF | .tif | Raster data |
| KML | .kml | Google Earth visualization |
| GeoJSON | .geojson | Intermediate processing |
| Excel | .xlsx | Tabular data (openpyxl) |
| DXF | .dxf | CAD exchange (publish only) |
