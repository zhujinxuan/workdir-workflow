# 11: `Viewer` Layout A Preact + strict TypeScript frontend (zero-CDN `Bun.build()`)

**Type:** feature
**What to build:** Build and bundle the offline, zero-CDN Preact + strict TypeScript (`.tsx`) Layout A `Viewer` UI via `Bun.build()`, delivering the collapsible Project `Timeline` rail, interactive `dispatches[]` hover popovers, daylight SVG `Star-Map`, and non-blocking `Inspector` with Worker/cancellation isolation.

**Blocked by:** 09 — Ephemeral read-only HTTP `Viewer` server, Timeline + Star-Map JSON API, & OS handoffs; 10 — `Viewer` 3-tier non-blocking preview backend

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Bundle the Preact + strict TypeScript UI and local Tier 2 libraries (`hyparquet` + `hyparquet-compressors`, `PapaParse`, `Leaflet`, `@tmcw/togeojson`) natively with `Bun.build()` so `Viewer` runs 100% offline with zero external CDN requests and zero `any`.
- [x] Build the collapsible left `Timeline` rail defaulting on load to 1 focused `Delivery`, rendering compact 2-line rows, quiet `registry/timeline.md` milestone dividers (clickable for full prose + bidirectional Delivery cross-highlight), `Current Slot` indicators, and interactive clickable `dispatches[]` hover popovers (`pointer-events: auto`, ~220 ms close grace, click-to-pin, `explorer /select` on outbound `.zip` with graceful `pruned` fallback to `deliverable/`).
- [x] Build the high-contrast daylight SVG `Star-Map` (`#ffffff`/`#f8fafc`, `>= 12px` ink labels) with single `#2563eb` accent, geometric role shapes (`□ Source`, `○ Build`, `◇ Verify`), dashed convergence rings on multi-delivery shared ancestors, horizontal port-routed Bezier edges with `paint-order: stroke` label halos, hover upstream path illumination, `+N` `revised_from` trial folding + global toggle, `D5+` depth indicator, and clickable Timeline badges.
- [x] Build the slide-over read-only `Inspector` Drawer surfacing zero-copy `Build` + attached `Verify` previews, `spec.yaml`, `manifest.json` (`pkg_id`, `meta.hermeticity`, `dehydrated` status), inputs/outputs, OS handoffs (`Open in Explorer`, `Open README.md`), and all 3 preview tiers (Tier 1 sandboxed `HTML` / native `PDF` / images / text; Tier 2 Worker `CSV` `<= 200` rows, `Parquet` dual metadata + `<= 100` rows, `Leaflet` `KML`/`.gpkg` with graceful blank/graticule fallback when Tianditu is unavailable; Tier 3 `.xlsx`/`.docx`/archive OS handoff cards).
- [x] Enforce non-blocking navigation via `AbortController` + selection generation token + Worker termination on selection change + 5 s per-preview timeout + Preact Error Boundaries isolating preview failures from graph navigation.
- [x] Verify bundled assets serve cleanly from `wpkg project view` with zero external URLs, `tsc --noEmit` passes on `.tsx` sources, and pure-JS graph/state tests verify single/multi-delivery overlay, `+N` folding, `dispatches[]` popover state, and `README.md` H1 selection.

## Answer

`wpkg project view` serves Layout A at `/` and its lazily built in-memory assets under `/assets/`. CSV/TSV and KML share a cancellable browser Worker; Parquet and GeoPackage use private in-memory Bun Worker bundles. Leaflet uses the optional same-origin Tianditu proxy and remains usable over a graticule when the basemap is unavailable.

Windows verification: `bun run typecheck` and `bun test tests/09-viewer-http.test.ts tests/10-viewer-previews.test.ts tests/11-viewer-state.test.ts tests/11-viewer-titles.test.ts` (22 passed, 272 assertions). The CLI test fetched the entry page, stylesheet, app script, and Worker script from the ephemeral server; fixtures did not use real Projects.
