# Workflow Examples

> **Legacy QGIS layout example.** Preserve existing projects that use these paths. Start new analysis in [QGIS Cases](../qgis.md), not in these directory layouts.

Complete examples of creating and working with QGIS work directories.

## Example 1: Decision Package — Turbine Layout Evaluation

### Scenario
Evaluate two turbine layout options for a wind farm project and select the optimal one.

### Directory Structure

```
decisions/
└── 2026-05-01-turbine-layout-eval/
    ├── README.md
    ├── Justfile
    ├── input/
    │   ├── layout-option-a.xlsx    # (copied from resources/)
    │   └── layout-option-b.xlsx
    ├── step-01-extract/
    │   ├── README.md
    │   └── normalize.py
    ├── step-02-analyze/
    │   ├── README.md
    │   └── compare_metrics.py
    ├── step-03-select/
    │   ├── README.md
    │   └── pick_winner.py
    └── output/
        ├── comparison-report.xlsx
        └── selected-layout.gpkg
```

### README.md (Work Directory Level)

```markdown
# Turbine Layout Evaluation — 2026-05-01

## Objective
Compare Layout A (aggressive, 49 turbines) vs Layout B (conservative, 38 turbines) and select optimal configuration.

## Inputs
- `input/layout-option-a.xlsx` — 49-turbine aggressive layout (source: resources/2026-04-14-turbine-position)
- `input/layout-option-b.xlsx` — 38-turbine bidding layout (source: resources/2026-04-14-bidding)

## Steps

### Step 1: Extract & Normalize
Load both Excel files, normalize turbine names (H1 → H01), extract coordinates and equivalent hours.

### Step 2: Analyze
Compute wake losses, terrain slope feasibility, and construction accessibility for each layout.

### Step 3: Select
Pick optimal layout based on multi-criteria scoring. Generate comparison report.

## Deliverables
- `output/comparison-report.xlsx` — Side-by-side comparison with metrics
- `output/selected-layout.gpkg` — GeoPackage of selected turbine positions (EPSG:4524)

## Decisions Made
- Selected Layout B (38 turbines) due to better terrain fit and lower wake losses
- Dropped H01, H02, H31 due to slope constraints

## Running
```bash
just all
```
```

### Step 1 Script: normalize.py

```python
"""
Step 1: Extract and normalize turbine data from Excel inputs.
Reads: input/layout-option-*.xlsx
Writes: intermediate/normalized-a.json, intermediate/normalized-b.json
"""
from pathlib import Path
import json
import openpyxl

def normalize_name(name: str) -> str:
    """H1 -> H01, keep Y-prefix as-is."""
    if name.startswith('H') and len(name) <= 3:
        return f"H{name[1:]:0>2}"
    return name

def extract_layout(path: Path) -> list[dict]:
    wb = openpyxl.load_workbook(path)
    ws = wb.active
    records = []
    for row in ws.iter_rows(min_row=2, values_only=True):
        records.append({
            "name": normalize_name(row[0]),
            "x": float(row[1]),
            "y": float(row[2]),
            "hours": float(row[3]) if row[3] else None,
        })
    return records

def main():
    root = Path(__file__).parent.parent
    layout_a = extract_layout(root / "input" / "layout-option-a.xlsx")
    layout_b = extract_layout(root / "input" / "layout-option-b.xlsx")
    
    intermediate = root / "intermediate"
    intermediate.mkdir(exist_ok=True)
    
    (intermediate / "normalized-a.json").write_text(
        json.dumps(layout_a, indent=2, ensure_ascii=False)
    )
    (intermediate / "normalized-b.json").write_text(
        json.dumps(layout_b, indent=2, ensure_ascii=False)
    )
    print(f"Extracted {len(layout_a)} turbines from A, {len(layout_b)} from B")

if __name__ == "__main__":
    main()
```

### Step 2 Script: compare_metrics.py

```python
"""
Step 2: Compare layouts on multiple criteria.
Reads: intermediate/normalized-*.json
Writes: intermediate/comparison-metrics.json
"""
from pathlib import Path
import json
import statistics

def load_json(path: Path) -> list[dict]:
    return json.loads(path.read_text())

def compute_metrics(records: list[dict]) -> dict:
    hours = [r["hours"] for r in records if r["hours"]]
    return {
        "count": len(records),
        "mean_hours": statistics.mean(hours) if hours else 0,
        "min_hours": min(hours) if hours else 0,
        "total_capacity": len(records) * 5.0,  # 5MW each
    }

def main():
    root = Path(__file__).parent.parent
    intermediate = root / "intermediate"
    
    layout_a = load_json(intermediate / "normalized-a.json")
    layout_b = load_json(intermediate / "normalized-b.json")
    
    metrics = {
        "layout_a": compute_metrics(layout_a),
        "layout_b": compute_metrics(layout_b),
    }
    
    (intermediate / "comparison-metrics.json").write_text(
        json.dumps(metrics, indent=2, ensure_ascii=False)
    )
    print("Comparison metrics computed")

if __name__ == "__main__":
    main()
```

### Step 3 Script: pick_winner.py

```python
"""
Step 3: Select optimal layout and generate outputs.
Reads: intermediate/comparison-metrics.json, intermediate/normalized-*.json
Writes: output/comparison-report.xlsx, output/selected-layout.gpkg
"""
from pathlib import Path
import json
import geopandas as gpd
from shapely.geometry import Point
import openpyxl

def main():
    root = Path(__file__).parent.parent
    intermediate = root / "intermediate"
    output = root / "output"
    output.mkdir(exist_ok=True)
    
    # Load comparison
    metrics = json.loads((intermediate / "comparison-metrics.json").read_text())
    
    # Simple scoring: prefer higher mean hours, fewer turbines for lower CAPEX
    score_a = metrics["layout_a"]["mean_hours"] * 0.6 + (50 - metrics["layout_a"]["count"]) * 0.4
    score_b = metrics["layout_b"]["mean_hours"] * 0.6 + (50 - metrics["layout_b"]["count"]) * 0.4
    
    winner = "a" if score_a > score_b else "b"
    print(f"Selected layout {winner.upper()}")
    
    # Write report
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Comparison"
    ws.append(["Metric", "Layout A", "Layout B"])
    ws.append(["Count", metrics["layout_a"]["count"], metrics["layout_b"]["count"]])
    ws.append(["Mean Hours", metrics["layout_a"]["mean_hours"], metrics["layout_b"]["mean_hours"]])
    ws.append(["Total Capacity MW", metrics["layout_a"]["total_capacity"], metrics["layout_b"]["total_capacity"]])
    ws.append(["Score", score_a, score_b])
    ws.append(["Winner", "YES" if winner == "a" else "", "YES" if winner == "b" else ""])
    wb.save(output / "comparison-report.xlsx")
    
    # Write GeoPackage
    records = json.loads((intermediate / f"normalized-{winner}.json").read_text())
    gdf = gpd.GeoDataFrame(
        records,
        geometry=[Point(r["x"], r["y"]) for r in records],
        crs="EPSG:4524"
    )
    gdf.to_file(output / "selected-layout.gpkg", driver="GPKG")
    print(f"Outputs written to {output}")

if __name__ == "__main__":
    main()
```

### Justfile

```makefile
step1:
    uv run python step-01-extract/normalize.py

step2: step1
    uv run python step-02-analyze/compare_metrics.py

step3: step2
    uv run python step-03-select/pick_winner.py

all: step1 step2 step3

clean:
    @if exist intermediate rmdir /s /q intermediate
    @if exist output rmdir /s /q output
    @mkdir intermediate
    @mkdir output
```

## Example 2: Resource Package — Elevation Data

### Scenario
Process NASADEM elevation data for a project area.

### Structure

```
resources/
└── 2026-05-01-project-elevation/
    ├── README.md
    ├── Justfile
    ├── input/
    │   └── raw-dem.tif         # DVC-tracked or downloaded
    ├── intermediate/
    │   └── reprojected.tif
    └── output/
        ├── clipped-dem.tif     # DVC-tracked
        └── dem-metadata.json
```

### README.md

```markdown
# Project Elevation Data — 2026-05-01

## Source
NASADEM 30m elevation tiles, downloaded via nasadem-downloader skill.
Bounding box: [106.5, 23.2, 107.8, 24.1]

## Preprocessing
1. Reproject from EPSG:4326 to EPSG:4524
2. Clip to project boundary (input/boundary.gpkg)
3. Generate slope raster

## Outputs
- `output/clipped-dem.tif` — Project DEM in CGCS2000
- `output/dem-metadata.json` — Resolution, bounds, CRS info

## DVC
```bash
dvc add output/clipped-dem.tif
```
```

## Example 3: Publish Package — DXF Deliverable

### Scenario
Convert final turbine layout to DXF for civil engineering team.

### Structure

```
publish/
└── 2026-05-01-civil-deliverable/
    ├── README.md
    ├── Justfile
    ├── input/
    │   └── final-layout.gpkg   # From decisions/2026-05-01-turbine-layout-eval/output/
    └── output/
        ├── turbines.dxf        # DVC-tracked
        └── roads.dxf           # DVC-tracked
```

### README.md

```markdown
# Civil Engineering Deliverable — 2026-05-01

## Recipient
Civil engineering team (提资)

## Contents
- `turbines.dxf` — Turbine positions with hub heights
- `roads.dxf` — Suggested access roads

## Coordinate System
CGCS2000 / 3-degree Gauss-Kruger CM 108°E (EPSG:4524)

## Generation
Generated from `decisions/2026-05-01-turbine-layout-eval/output/selected-layout.gpkg`

## Delivery Date
2026-05-01
```

## Workflow Summary

1. **External data arrives** → Create `resources/{date}-{description}/`
2. **Need to make decisions** → Create `decisions/{date}-{description}/`
   - Copy required inputs from `resources/`
   - Build step-by-step pipeline
   - Document decisions in README
3. **Need to deliver** → Create `publish/{date}-{description}/`
   - Copy from `decisions/` outputs
   - Format for recipient (DXF, PDF, etc.)
   - Document delivery in README

## Decision Log Pattern

When a decision affects future work, document it:

```markdown
## Decision Log

| Date | Decision | Rationale | Impact |
|------|----------|-----------|--------|
| 2026-05-01 | Use 5MW turbines | Client requirement | All capacity calcs |
| 2026-05-01 | Exclude H01-H02 | Slope > 25° | 38-turbine layout |
```
