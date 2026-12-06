# 09: Ephemeral read-only local HTTP `Viewer` server, Timeline + Star-Map JSON API, and path-confined OS handoffs

**Type:** feature
**What to build:** Deliver the foreground `Bun.serve()` ephemeral local HTTP `Viewer` (`wpkg project view [project]`) on `127.0.0.1`, exposing Zod-typed Project Timeline + Star-Map derivation APIs and path-confined OS handoffs while completely ignoring frozen v1–v4 workdirs and performing zero disk writes.

**Blocked by:** 06 — Cross-Case `Closure Copy`, seeding, auto-pull, `diff`, & `trace`; 07 — Project `Delivery Zone`, `Project Registry`, `retitle`, & `repair-links`

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Implement `wpkg project view [project]` binding `127.0.0.1` on an available/ephemeral port for the foreground session only (exiting cleanly on signal, zero background daemon, zero SQLite, zero disk writes).
- [x] Define shared `zod` `.strict()` API payload schemas for Project `Timeline` (`deliveries/`, `dispatches[]` + `outbound/` `pruned` status, `registry/timeline.md` headings + `../deliveries/<folder>` cross-links, `registry/current/` slots) and `Star-Map` graph derivation (completely ignoring any folder containing `workdir-dag.yaml`).
- [x] Merge identical `pkg_id` nodes across Cases in the Star-Map payload, surface `revised_from` trial folding clusters (`+N`), compute `depth > 4`, `meta.hermeticity`, and `Dehydrated Source` badges, attach `Verify` preview metadata zero-copy onto `Build` nodes using deterministic precedence (`out/index.html` → first `*.html` → `*.png`/`*.svg` → `out/report.md` → `README.md`), and resolve diverging cross-Case `README.md` H1 titles deterministically (`origin_case` → focused Delivery's Case → latest `mtime` → `slug`).
- [x] Implement path-confined read-only OS handoff endpoints (`POST /api/open-explorer`, `POST /api/open-file`) with an injectable OS launcher seam for tests, hard-rejecting any target path escaping the active `<project>/` root (`..`, absolute escape, symlink escape outside project).
- [x] Verify via HTTP server integration tests (`127.0.0.1:0`): before/after Project hash snapshot proves zero disk writes, frozen v1–v4 directories are excluded, cross-Case `pkg_id`s merge, `README.md` H1 priority holds, and path-traversal attempts return `400`/`403` without invoking the launcher.

## Answer

`GET /api/timeline` returns the default Delivery focus, dispatch archive availability, parsed chapters with bidirectional Delivery references, and Current Slots. `GET /api/star-map` returns the full overlay graph and defaults to that Delivery; `?focus=<folder>` changes the title and fold context, and `?focus=` removes the focus. Paths in the shared Viewer contracts are project-relative POSIX paths. For OS handoffs, submit `{"path":"..."}` as JSON from the exact loopback origin. Explorer selects regular files without launching them; the default-app route accepts document types only and refuses command files and `scripts/` paths after canonical resolution. Ticket 10 owns artifact byte serving and the isolation of active artifact HTML; ticket 11 owns `/` and bundled Viewer assets.

Verified on Windows after merging Ticket 08 and removing the CLI stubs: `bun test tests/08-readonly-doctor.test.ts tests/09-viewer-http.test.ts` (7 passed, 132 assertions) and `bun run typecheck`. The Viewer fixture uses temporary Projects and real junctions; OS calls are captured at the launcher seam.
