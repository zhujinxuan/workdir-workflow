# research/ — local evidence storage

Findings files for the `workdir-pkg-v5` wayfinding effort live here as standalone Markdown documents:

- `windows-links-and-store-primitives.md` — empirical audit of Windows NTFS link primitives and read-only directory semantics (ticket 01).
- `wayfinder-maps-and-ppu-audit.md` — audit of `rengwu/wayfinder-maps` visualization design and real PPU workdirs / `ppu-pipeline` contracts (ticket 02).
- `viewer-file-formats-and-preview-requirements.md` — empirical census of real workdir file formats, Parquet YAML/JSON metadata, GeoPackage/KML/Tianditu map preview, and non-blocking Viewer architectures (ticket 11, pending).

## No research branches — recorded deviation

`workdir-workflow` currently has active uncommitted v4 work on `main`. To avoid disturbing the working tree or creating branch churn, do NOT create `research/<name>` git branches or switch branches. Capture primary-source findings directly in the isolated files above, with exact file/command/URL citations.

## Relationship to baseline and map

- `../workflow-baseline.md` holds all already-settled product decisions; research findings must not contradict or reopen them.
- Ticket resolution summaries live in each ticket's `## Answer` section and in `../map.md` under `## Decisions so far`, not here.
