# 09: Ephemeral read-only local HTTP `Viewer` server, Timeline + Star-Map JSON API, and path-confined OS handoffs

**Type:** feature
**What to build:** Deliver the foreground `Bun.serve()` ephemeral local HTTP `Viewer` (`wpkg project view [project]`) on `127.0.0.1`, exposing Zod-typed Project Timeline + Star-Map derivation APIs and path-confined OS handoffs while completely ignoring frozen v1–v4 workdirs and performing zero disk writes.

**Blocked by:** 06 — Cross-Case `Closure Copy`, seeding, auto-pull, `diff`, & `trace`; 07 — Project `Delivery Zone`, `Project Registry`, `retitle`, & `repair-links`

**Status:** ready-for-agent
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [ ] Implement `wpkg project view [project]` binding `127.0.0.1` on an available/ephemeral port for the foreground session only (exiting cleanly on signal, zero background daemon, zero SQLite, zero disk writes).
- [ ] Define shared `zod` `.strict()` API payload schemas for Project `Timeline` (`deliveries/`, `dispatches[]` + `outbound/` `pruned` status, `registry/timeline.md` headings + `../deliveries/<folder>` cross-links, `registry/current/` slots) and `Star-Map` graph derivation (completely ignoring any folder containing `workdir-dag.yaml`).
- [ ] Merge identical `pkg_id` nodes across Cases in the Star-Map payload, surface `revised_from` trial folding clusters (`+N`), compute `depth > 4`, `meta.hermeticity`, and `Dehydrated Source` badges, attach `Verify` preview metadata zero-copy onto `Build` nodes using deterministic precedence (`out/index.html` → first `*.html` → `*.png`/`*.svg` → `out/report.md` → `README.md`), and resolve diverging cross-Case `README.md` H1 titles deterministically (`origin_case` → focused Delivery's Case → latest `mtime` → `slug`).
- [ ] Implement path-confined read-only OS handoff endpoints (`POST /api/open-explorer`, `POST /api/open-file`) with an injectable OS launcher seam for tests, hard-rejecting any target path escaping the active `<project>/` root (`..`, absolute escape, symlink escape outside project).
- [ ] Verify via HTTP server integration tests (`127.0.0.1:0`): before/after Project hash snapshot proves zero disk writes, frozen v1–v4 directories are excluded, cross-Case `pkg_id`s merge, `README.md` H1 priority holds, and path-traversal attempts return `400`/`403` without invoking the launcher.
