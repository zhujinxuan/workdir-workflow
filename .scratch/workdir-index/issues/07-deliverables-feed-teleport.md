# 07 — Deliverables feed + file teleport (reveal/open)

**What to build:** `/deliverables` page — date-sorted cross-workdir feed of terminal outputs + publish/ artifacts, filterable by kind/since/workdir. `GET /api/workdirs/{id}/files/{path}` for view/download, `POST /api/reveal` (explorer.exe /select) and `POST /api/open` (default app), both refusing paths outside the scan roots. Every artifact row everywhere (feed, deliverables panel, task cards) gets [reveal] [open] [copy path].

**Blocked by:** 04 — Indexer + API

**Status:** resolved

- [x] Feed shows terminal + publish artifacts from all fixture workdirs, date-sorted, filters work
- [x] `/api/reveal` and `/api/open` return 400 for paths outside scan roots, 200 for valid ones
- [x] File endpoint serves an in-workdir file and rejects `..` escapes
- [x] `bun test` green for the endpoints; browser smoke for the page

## Answer

`/deliverables` feed + file/teleport endpoints shipped in `src/server/serve.ts`, page in `src/web/deliverables.{html,js}`, tests in `tests/teleport.test.ts`. 13 tests green; server.test.ts still green (9) after the shared serve.ts edit.
