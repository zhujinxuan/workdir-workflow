# 04 — Indexer + REST read API + board page

**What to build:** `workdir-index serve` — scanner over the configured roots parsing all three dag formats, derivation layer (deliverable kind by dir prefix, consumed-by edges, terminal outputs, workdir active/dormant/archived with 7-day window, drift detection), the read API (`GET /api/workdirs` with status/tag/q/since filters, `GET /api/workdirs/{id}`), the events store (bun:sqlite, 90-day prune), and the `/` board page: workdir cards showing title, derived status, steps n/m done, last activity, tags; tag/search/since filters; drifted workdirs shown as drift cards, never dropped. Serves on 127.0.0.1:12721.

**Blocked by:** 01 — CLI scaffold

**Status:** resolved

- [x] Board lists all workdirs from a fixture root set incl. both legacy formats; corrupt dag.yaml shows as a drift card
- [x] `GET /api/workdirs?tag=skill:x&q=&since=` filters correctly
- [x] `GET /api/workdirs/{id}` returns derived steps (kind, terminal, consumedBy), edges (incl. dotted cut edges), tasks
- [x] Active/dormant/archived derivation matches spec (in-progress step OR recent event → active)
- [x] `bun test` green via fetch against the served fixture API

## Answer

`workdir-index serve` implemented: scanner (v2 + v1-list + v1-map, `developing` depth ≤ 3), pure per-workdir derivation in `src/core/derive.ts`, `bun:sqlite` events store with 90-day prune, the two read endpoints, and a zero-build `/` board SPA. 9 boundary tests green (`bun test tests/server.test.ts`).
