# 08 — Liveness: touch → rescan → SSE

**What to build:** `POST /api/workdirs/{id}/touch` rescans that one workdir, diffs, appends an event (kinds: workdir-created, step-created, step-status, superseded, task-add, task-move, tags-changed, title-changed, archived-changed, rescanned), and broadcasts over `GET /api/events/stream` (SSE). The board sidebar shows the event feed; the workdir page pulses the active step node live. `POST /api/workdirs/{id}/meta` (title/tags/archived) routes through the same core mutation library the CLI uses — one writer implementation, two front-ends.

**Blocked by:** 02 — CLI mutations (touch caller), 04 — Indexer + API

**Status:** resolved

## Answer

Built inline after the assigned agent died to a network failure (left zero writes). events.ts: appendEvent returns the stored record, recentEvents feed query. serve.ts: SSE hub (per-server, not module-global — test servers don't cross-broadcast), POST touch (accepts unknown ids — brand-new workdirs are valid targets; index rebuilds per request so no cache refresh needed), POST meta (routes through the same core mutations as the CLI), GET /api/events + /api/events/stream (30-event snapshot then live, 25s heartbeat). Board: events sidebar + SSE-driven card reload + card→detail navigation (was missing). Detail page: SSE filters own workdir → pulse(step) + debounced reload. Full suite 59/59 green across 7 files.

- [ ] Running a CLI mutation against a fixture workdir while the page is open updates the board without reload (SSE)
- [ ] Events land in the store with correct kind/step/detail; 90-day prune runs on startup
- [ ] meta POST edits title/tags/archived and the result is byte-identical in shape to what the CLI would write
- [ ] `bun test` green (touch → event → SSE delivery), browser smoke for the pulse
