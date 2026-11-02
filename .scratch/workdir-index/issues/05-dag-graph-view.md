# 05 — Workdir detail page: DAG graph view

**What to build:** `/w/{id}` page rendering the step DAG from the detail API: layered layout (vendored cytoscape+dagre; hand-rolled layered-SVG fallback if vendoring fails offline), the settled node language (green=done, amber=in-progress, red=failed, grey dashed=abandoned, dashed arrow=superseded_by, ★=publish artifact, ◆=terminal output, dotted edge=cut input), cross-workdir inputs as link badges. Clicking a node selects the step for the kanban panel (ticket 06 hooks in). Deliverables panel lists each step's outputs/plots/publish with terminal/consumed-by tags.

**Blocked by:** 04 — Indexer + API

**Status:** resolved

- [x] A fixture workdir with a fork, an abandoned branch, and a supersede chain renders all three distinctly
- [x] ★/◆ badges appear exactly on steps with publish/ artifacts / terminal outputs
- [x] Cross-workdir input renders as a badge linking to the other workdir's page
- [x] Browser smoke: page loads against the fixture server with no console errors

## Answer

Shipped the `/w/{id}` detail page (`src/web/workdir.html` + `src/web/workdir.js`) with a **vendored cytoscape + dagre + cytoscape-dagre** layered DAG (jsdelivr UMD builds landed in `vendor/`; no CDN at runtime). A hand-rolled longest-path layered SVG renderer is included as a graceful-degradation fallback if the vendored scripts fail to load (verified both paths in the browser). Node language: done=green, in-progress=amber (pulsing), failed=red, abandoned=grey dashed border, superseded_by=dashed arrow, cut input=dotted edge, ★=publish, ◆=terminal, cross-workdir input renders as a `↗ <id>` node cue plus a real `<a href="/w/{id}">` badge in the step panel. Node click selects the step for the kanban (ticket 06). 12 boundary tests green (`bun test tests/web-detail.test.ts`); browser smoke clean (0 page errors, 0 console errors).
