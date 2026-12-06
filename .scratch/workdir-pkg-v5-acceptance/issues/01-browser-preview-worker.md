# 01 — Browser preview worker fails to start

Type: Bug
Status: resolved

In ticket 11's Layout A, check the second Delivery and select `Build: hourly, depth 1`. The Inspector displays `CSV · Tier 2 · 22 bytes`, then `The preview worker failed.` The expected table has headers `hour`, `scaled` and rows `1,81` and `2,74`. Tier 1 HTML and raw Range requests work.

- [x] Identify the failure at the served browser worker boundary and fix the shared CSV/TSV and KML startup.
- [x] Add deterministic regression coverage that starts the served worker and checks its message protocol.
- [x] Verify the fix in fresh Chromium without modifying the project or injecting app state.

The served `/assets/preview-worker.js` was valid JavaScript, returned HTTP 200 with `text/javascript` and `nosniff`, and initialized successfully without a DOM. Clean standalone Chromium loaded the old classic worker; the Chromium automation preload intercepted the one-argument constructor, substituted a `blob:` script, and triggered the page's `worker-src 'self'` restriction. Chromium CDP reported the CSP violation before the worker script or the CSV payload was requested.

CSV/TSV and KML now request the same-origin asset as a module, matching the ESM build and retaining `worker-src 'self'`. The delimited table uses nonempty, unique text cells from a rectangular first record as headings; ambiguous first records remain visible as data under generic headings.

Evidence: after the fix, both managed Chromium and a fresh standalone Chromium headless profile rendered the Layout A fixture's `hour` and `scaled` headings with `1,81` and `2,74` by checking the second Delivery and selecting the hourly Build. Neither logged a worker CSP violation. The deterministic preview test verifies that the client requests a same-origin module and runs the actual served worker for CSV and KML against fixture files over HTTP; `bun test tests/09-viewer-http.test.ts tests/10-viewer-previews.test.ts` passed (11 tests), as did `bun run typecheck`.
