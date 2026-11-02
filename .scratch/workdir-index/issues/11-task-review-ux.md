# 11 — Task review UX: global /tasks kanban, aggregate default, panel sizing, legend fix

**What to build:** Fix the review UX. (1) New `/tasks` page: a global kanban of ALL tasks across all workdirs (columns = statuses, review highlighted, cards labeled workdir·step, click → /w/{id}?step={step} preselected). (2) Workdir detail page defaults to an aggregate kanban (all steps' tasks in one board, cards tagged with step id) — no click needed; clicking a graph node filters to that step, an "all steps" chip returns. (3) Panel sizing: graph capped (~35vh), kanban/deliverables panels get the remaining viewport height with internal scroll. (4) Bug: legend duplicates on SSE reload — clear before re-render.

**Blocked by:** None

**Status:** resolved

## Answer

All four items shipped and verified in browser on the real kangping workdir. (1) `/tasks` global kanban: GET /api/tasks (flat, filtered), 6-column page with workdir·step labels, last log line, click-through to /w/{id}?step=. (2) Detail page defaults to aggregate "all steps" board (step-tagged cards, no click); node click filters with "← all steps" chip back. (3) Graph capped at 35vh, panels 62vh internal scroll, 6-column boards. (4) Legend duplication fixed (replaceChildren before render). Also fixed a duplicate renderKanban introduced mid-edit (hoisting would have shadowed the new one). 69/69 tests green.

- [ ] GET /api/tasks returns flat task list (workdir, step, task fields incl. status/follows/log)
- [ ] /tasks page renders all tasks in 6 columns, review highlighted, click-through works
- [ ] /w/{id} shows aggregate kanban without any click; node click filters; "all steps" restores
- [ ] /w/{id}?step=step-NN preselects that step
- [ ] Graph ≤ ~35vh, panels fill remaining height
- [ ] Legend renders exactly once after multiple reloads
- [ ] `bun test` green; browser smoke
