# 06 — In-step task kanban

**What to build:** The kanban panel on `/w/{id}`: selecting a step node shows its tasks.yaml as an agile board (backlog | todo | doing | done | dropped columns). Task cards show title, updated date, and artifact rows. Read-only in v1 for structure (task mutations happen via CLI); the panel refreshes on rescan.

**Blocked by:** 02 — CLI mutations (tasks exist to display), 04 — Indexer + API

**Status:** resolved

- [x] A step with tasks in several columns renders them in the right columns
- [x] Task artifacts render as rows ready for reveal/open buttons (wired in ticket 07)
- [x] A step with no tasks.yaml renders an empty-state board, not an error
- [x] Browser smoke clean

## Answer

The `/w/{id}` kanban panel (in `src/web/workdir.js`) shows the selected step's `tasks.yaml` as a 5-column agile board (`backlog | todo | doing | done | dropped`). Task cards carry title + relative updated date; task `artifacts` render as artifact rows with `data-path`/`data-workdir`/`data-step` attributes and `[reveal] [open] [copy]` buttons (POST `/api/reveal` / `/api/open` with `{workdir, path}`; errors shown as a transient toast until wave-4 wires them). A step with no `tasks.yaml` (empty `tasks` array) renders the board columns plus an empty-state note, never an error. Selecting a step node drives the board; the page defaults to the first step. Verified in browser: 5 columns each populated in the correct column, artifact rows present, empty-state shown for a tasks-less step, 0 console errors.
