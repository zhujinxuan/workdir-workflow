# 12 — Deliverables-batch UI replaces kanban

Type: feature
Status: resolved

## Problem

The kanban review loop (ticket 10/11) is not how the user actually reviews — they review in the agent dialog. What they want from the web UI is **deliverables**: what shipped, per node, with step status, one click to the file.

## Decision (user-approved 2026-08-26)

1. **Full kanban removal** — task CLI commands, tasks.yaml parsing, `/api/tasks`, `/tasks` page, in-step kanban on `/w/{id}`, SKILL.md kanban discipline, task tests. Existing tasks.yaml files on disk are left in place (inert).
2. **Batch panel under the graph** on `/w/{id}`: deliverables grouped by *batch* — derived by clustering deliverable file mtimes (gap > 2h ⇒ new batch). No free-text message; batch header is auto label (time range + steps + count). Top-3 newest batches tinted distinct colors; older neutral.
3. Node badges show deliverable counts; deprecated steps (`abandoned` or `superseded_by`) keep grey/dashed styling and their deliverables carry a deprecated marker. Clicking a node filters the panel to that step.
4. Deliverable click → reveal in folder. Previews: images inline; csv via `?head=` bytes on the files endpoint rendered as a first-rows table.
5. **Stale-format guide** — new `references/stale-formats.md`, referenced from SKILL.md: records each design change and the stale artifacts it leaves behind (e.g. tasks.yaml files in pre-2026-08-26 workdirs), with handling rules so agents in existing workdirs don't get confused.

## Contract

- `GET /api/workdirs/{id}`: drop `tasks`; add `deliverables: [{step, path, kind, mtime, batch}]` (batch 0 = newest; `BATCH_GAP_MS = 2h`).
- `GET /api/workdirs/{id}/files/{path}?head=N` — first N bytes.
- `ScannedWorkdir` loses `tasksByStep` / `rootTasks`.
- Removed routes: `GET /api/tasks`, task mutation POSTs.
