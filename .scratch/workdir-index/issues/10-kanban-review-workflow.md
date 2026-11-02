# 10 — Kanban review workflow: task log, review status, user resolve, UI writes

**What to build:** Turn the kanban from display-only into the review loop. Tasks gain `status: review`, a `follows:` lineage link, and an append-only `log: [{ts, by: agent|user, text}]` (agent breadcrumbs + user comments, one thread). Optional workdir-root tasks.yaml for cross-step/meta items (CLI step `.`). CLI: `task note`, `task list` (JSON), `task resolve <accepted|revised>`. API: task create/note/move/resolve endpoints routing through the same core mutations. UI: review column highlighted, card note box, accept / request-revision (one click → comment logged, old task done, follow-up in todo with follows+comment), workdir lane above step lanes, board cards get ⏳-N pending-review badge, board top strip lists all open reviews across workdirs. Events: task-review / task-resolve / task-note. Agents never move their own task out of review — SKILL.md kanban discipline section.

**Blocked by:** None (builds on resolved 02/06/08)

**Status:** resolved

## Answer

Full review loop shipped. Schema: `review` status, `follows`, `log: [{ts, by: agent|user|system, text}]`. Core: taskNote, taskResolve (revised → follow-up in todo with lineage + comment), root-level tasks (`.` scope → root tasks.yaml). CLI: task note/list/resolve. API: tasks create/note/move/resolve via same core mutations. UI: review column highlighted, card log threads + note box + accept/request-revision buttons, workdir lane, board ⏳-N badge + "awaiting your review" strip. SKILL.md kanban discipline section (create on reviewable work, notes as breadcrumbs, move to review, never self-accept, follows pickup, `.` for meta). Verified live in browser: revise click → old card done with full thread, follow-up in TODO with ↩ lineage. Bug found+fixed: review strip was inside #board which render() wipes — moved out. 66/66 tests green.

- [ ] `review` status + `follows` + `log` round-trip through CLI against fixture
- [ ] revise resolve: old task done, new todo task with follows + comment in log
- [ ] root tasks.yaml (step `.`) works end to end
- [ ] API endpoints write identically to CLI (same core mutation); events fired
- [ ] UI: review column, accept/revise buttons, note box, workdir lane, board ⏳ badge + review strip
- [ ] SKILL.md: kanban discipline (create on reviewable work, move to review, never self-accept, follows pickup)
- [ ] `bun test` green
