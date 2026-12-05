# 10: `Viewer` 3-tier non-blocking preview backend (`Range`, BOM, HTML/PDF caps, `Parquet`, `.gpkg` `bun:sqlite` + `proj4`)

**Type:** feature
**What to build:** Implement the bounded, non-blocking read-only HTTP file preview endpoints supporting Tier 1 (`HTML <= 15 MB`, `PDF <= 30 MB`, images, UTF-8-SIG BOM-stripped text `<= 512 KB`), Tier 2 (`CSV/TSV` Range streams, `Parquet` footer + `ARROW:schema` + Thrift `FileMetaData.key_value_metadata`, `.gpkg` via `bun:sqlite` `mode=ro&immutable=1` + `proj4` CGCS2000→WGS84, `KML`, optional `TIANDITU_API_KEY` graceful status), and Tier 3 metadata responses.

**Blocked by:** 09 — Ephemeral read-only HTTP `Viewer` server, Timeline + Star-Map JSON API, & OS handoffs

**Status:** ready-for-agent
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [ ] Implement path-confined raw/artifact file serving with HTTP `206 Partial Content` (`Range`) support, strict `Content-Type` / `X-Content-Type-Options: nosniff` headers, UTF-8-SIG BOM stripping on text slices (`<= 512 KB`), and explicit size-cap refusal metadata for oversized `HTML` (`> 15 MB`) and `PDF` (`> 30 MB`) files.
- [ ] Implement Parquet metadata inspection & `Range` support surfacing schema plus **both** `ARROW:schema` and Thrift `FileMetaData.key_value_metadata` (pretty-printing embedded JSON/YAML provenance keys such as `turbine_profile.metadata` and Polars `source_txt` metadata).
- [ ] Implement the `.gpkg` GeoJSON slice endpoint opening SQLite strictly with `mode=ro&immutable=1` via built-in `bun:sqlite` (guaranteeing **zero `-wal`/`-shm` sidecar files** are created even on WAL-mode GeoPackages), reprojecting CGCS2000 Gauss-Kruger layers to WGS84 (`proj4`), and enforcing a `<= 5,000` feature cap with truncation metadata.
- [ ] Expose read-only runtime Tianditu availability status (checking `TIANDITU_API_KEY` without ever leaking the secret token unnecessarily or failing when unset/403/418) and support transparent auto-pull (or clear offline dehydrated notice) when previewing a `Dehydrated Source` file.
- [ ] Verify via HTTP integration tests: `206` Range byte accuracy, BOM removal, HTML `> 15 MB` & PDF `> 30 MB` cap gating, Parquet extraction of both `ARROW:schema` and Thrift `FileMetaData` keys, real WAL-mode `.gpkg` inspection confirming zero `-wal`/`-shm` creation and valid WGS84 reprojected output, and path-traversal refusal.
