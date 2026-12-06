# Scenario: QGIS Cases

Use a v5 Case for geospatial analysis and a Project Delivery for the files a stakeholder receives. A QGIS/uv tool checkout can provide pinned tooling; its repo setup, DVC and task runner are not Case metadata. Preserve existing QGIS projects' references to frozen paths.

## Build a layout or resource dataset

1. [Create the Case](../../commands/workdir-new-case.md) under the central workdirs root. Ingest authoritative surveys, rasters, turbine positions, and constraints as Source Packages; use Closure Copy for existing v5 Packages. Preserve the original files and any required companion files as a single ingest.
2. Verify the source CRS and use the Project-specified CRS for spatial computation. Record the EPSG code, layer names, units and threshold parameters in the Recipe or explain their provenance in README. Do not assume a fixed CGCS2000 zone: see the [CGCS2000 reference](qgis/cgcs2000-crs-reference.md) and [`crs_lookup.py`](../../scripts/qgis/crs_lookup.py). Put extraction, constraints and layout selection in [Recipes](../recipe.md) that consume declared Input Slots; write output files to `out/`, not beside upstream files.
3. Use GeoPackage for vector exchange and GeoTIFF for rasters. Use KML for geographic visualization, DXF for requested CAD exchange, and CSV/Parquet for review tables. Put overview maps or candidate comparisons in a terminal Verify Package. Treat a `.qgz` as a consumer: attach layers read-only from stable paths, then edit/export into a new Draft rather than modifying linked Store data. For a moved Project, validate external QGIS paths independently of `wpkg` Link repair.
4. [Deliver](../project-delivery.md) the selected Build through `deliveries/`; pack a dereferenced archive if transferring the files externally. Keep Verify separate unless intentionally included. If a recipient requires encryption, follow the [standalone encryption guide](qgis/encryption-guide.md) on an outbound copy, not in the Store.

The old `decisions/`, `resources/`, and `publish/` practice is historical; those are not v5 Case or Delivery locations.
