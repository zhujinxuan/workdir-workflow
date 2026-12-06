# 10: `Viewer` 3-tier non-blocking preview backend (`Range`, BOM, HTML/PDF caps, `Parquet`, `.gpkg` `bun:sqlite` + `proj4`)

**Type:** feature
**What to build:** Implement the bounded, non-blocking read-only HTTP file preview endpoints supporting Tier 1 (`HTML <= 15 MB`, `PDF <= 30 MB`, images, UTF-8-SIG BOM-stripped text `<= 512 KB`), Tier 2 (`CSV/TSV` Range streams, `Parquet` footer + `ARROW:schema` + Thrift `FileMetaData.key_value_metadata`, `.gpkg` via `bun:sqlite` `mode=ro&immutable=1` + `proj4` CGCS2000→WGS84, `KML`, optional `TIANDITU_API_KEY` graceful status), and Tier 3 metadata responses.

**Blocked by:** 09 — Ephemeral read-only HTTP `Viewer` server, Timeline + Star-Map JSON API, & OS handoffs

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Implement path-confined raw/artifact file serving with HTTP `206 Partial Content` (`Range`) support, strict `Content-Type` / `X-Content-Type-Options: nosniff` headers, UTF-8-SIG BOM stripping on text slices (`<= 512 KB`), and explicit size-cap refusal metadata for oversized `HTML` (`> 15 MB`) and `PDF` (`> 30 MB`) files.
- [x] Implement Parquet metadata inspection & `Range` support surfacing schema plus **both** `ARROW:schema` and Thrift `FileMetaData.key_value_metadata` (pretty-printing embedded JSON/YAML provenance keys such as `turbine_profile.metadata` and Polars `source_txt` metadata).
- [x] Implement the `.gpkg` GeoJSON slice endpoint opening SQLite strictly with `mode=ro&immutable=1` via built-in `bun:sqlite` (guaranteeing **zero `-wal`/`-shm` sidecar files** are created even on WAL-mode GeoPackages), reprojecting CGCS2000 Gauss-Kruger layers to WGS84 (`proj4`), and enforcing a `<= 5,000` feature cap with truncation metadata.
- [x] Expose read-only runtime Tianditu availability status (checking `TIANDITU_API_KEY` without ever leaking the secret token unnecessarily or failing when unset/403/418) and support transparent auto-pull (or clear offline dehydrated notice) when previewing a `Dehydrated Source` file.
- [x] Verify via HTTP integration tests: `206` Range byte accuracy, BOM removal, HTML `> 15 MB` & PDF `> 30 MB` cap gating, Parquet extraction of both `ARROW:schema` and Thrift `FileMetaData` keys, real WAL-mode `.gpkg` inspection confirming zero `-wal`/`-shm` creation and valid WGS84 reprojected output, and path-traversal refusal.

## Answer

All `path` query parameters are project-relative POSIX paths:

| Read endpoint | Response |
| --- | --- |
| `GET /api/artifact?path=` | `ViewerArtifactSchema`: size on disk, format, MIME, tier, any refusal, and SHA-256 for Tier 3. |
| `GET` / `HEAD /api/artifact/raw?path=` | Raw bytes with MIME and single-range support. For text, `Content-Length` and range offsets describe bytes after BOM removal, and `GET` returns at most 512 KiB per response. Oversized HTML/PDF return `413`, metadata-only formats `415`; the error body is the artifact descriptor. HTML/SVG carry a response CSP sandbox even when opened directly. |
| `GET /api/artifact/parquet?path=` | `ViewerParquetSchema`: schema, decimal-string row count, at most 100 rows, and separate Arrow IPC schema and Thrift metadata collections. Formatted provenance is optional; raw values are preserved. |
| `GET /api/artifact/gpkg?path=&layer=` | `ViewerGeoPackageSchema`: ordered layer list, selected layer, WGS84 GeoJSON, and truncation state. Omit `layer` for the first layer. Only self-contained, checkpointed GeoPackages are supported. |
| `GET /api/tianditu` | `ViewerTiandituStatusSchema`: `available`, `unconfigured`, or `unavailable`. Unset keys never trigger an outbound request; rejected or offline basemaps do not affect geometry. |
| `GET /api/tianditu/tile?layer=vector&x=&y=&z=` | Same-origin raster tile proxy (`layer=vector` or `labels`); the token only goes to Tianditu and is not returned to the browser. |

Parquet and GeoPackage decoding run in cancellable, time-bounded Workers. Missing Source outputs read verified local CAS or online mirror bytes without creating local outputs or cache entries. Offline and corrupt backing data fail only the requested preview, with `wpkg blob pull` guidance. OS handoffs retain Ticket 09's exact-origin check and never use CAS or mirror paths.

Verified on Windows: `bun test tests/09-viewer-http.test.ts tests/10-viewer-previews.test.ts` (10 passed, 199 assertions) and `bun run typecheck`. The fixtures use temporary Projects and loopback only.
