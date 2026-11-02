# Spec: workdir-index — DAG-native workdir workflow + kanban index service

## Problem Statement

The user supervises many speculative agent analyses across several repos (`jz-toolshed/temp`, `kp-more-analysis/temp`, `grid-search-ppu/temp`, `developing/*`). Three pains:

1. **Sequential fiction** — step numbering pretends a linear pipeline, but real work is speculative branching. Dead-end attempts are indistinguishable from productive lines; there's no honest representation of "we tried this, it lost".
2. **No visibility** — when an agent finishes something in a workdir, nobody gets notified. Finding "what shipped this week" means manually opening dated directories one by one.
3. **Buried outputs** — reaching a specific deliverable means navigating Windows File Manager through deep directory trees. Repeatedly.

## Solution

Keep numbered steps as a creation-order journal (never dataflow order); record explicit step status; give each step an agile task list; route every structural mutation through one `workdir` CLI (agents never hand-edit `dag.yaml`/`tasks.yaml`). A localhost-only index service (`:12721`) scans the roots and serves a single-page app with three views: a workdir **board**, a per-workdir **live DAG + in-step kanban**, and a cross-workdir **deliverables feed**. Every artifact is one click from File Manager (`reveal`) or its default app (`open`). Every CLI mutation fires a `touch` → the page pulses live via SSE.

No mainline is declared anywhere; a workdir is a forest of analysis lines. Visual distinction comes from status and derived facts (terminal outputs, publish/ artifacts), so reused workdirs need zero re-curation.

## User Stories

As the analyst supervising agents:

1. As an analyst, I want to see all workdirs as cards with derived status and last activity, so that I know what's alive without opening directories.
2. As an analyst, I want to filter the board by tag (including `skill:` provenance), text, and recency, so that I can find that analysis from last month.
3. As an analyst, I want to open a workdir and see its step DAG colored by status, so that speculative dead ends (abandoned, grey) read differently from productive lines without anyone declaring a mainline.
4. As an analyst, I want the step an agent is currently working on to pulse live, so that I can watch progress without asking.
5. As an analyst, I want a workdir reused for a second analysis to just grow another branch, so that nothing needs re-curation.
6. As an analyst, I want to click a step node and see its in-step task kanban, so that iteration inside a step is visible.
7. As an analyst, I want to click a task or output and reveal it in File Manager, so that I never navigate directory trees by hand.
8. As an analyst, I want to open a deliverable in its default app from the browser, so that reviewing an xlsx/docx is one click.
9. As an analyst, I want a date-sorted feed of terminal outputs and `publish/` artifacts across all workdirs, so that "what shipped this week" is one page.
10. As an analyst, I want an event when an agent creates a step, changes a status, or completes a task, so that finished work surfaces itself.
11. As an analyst, I want to retag, retitle, and archive workdirs from the browser, so that curation happens where I'm looking.
12. As an analyst, I want an archived workdir to reactivate automatically when an agent touches it, so that status never goes stale.
13. As an analyst, I want a corrupt dag.yaml to show as a drifted card, so that damage is visible instead of the workdir silently vanishing.
14. As an analyst, I want the service on demand, localhost-only, no auth, so that it's zero-friction and zero-risk.

As an agent writing workdirs:

15. As an agent, I want to allocate the next step number atomically, so that parallel agents in one workdir never collide.
16. As an agent, I want CLI commands for every structural mutation (new-step, status, supersede, task, tag), so that I never hand-edit machine-managed YAML.
17. As an agent, I want every mutation to notify the board automatically (touch), so that liveness is a side effect, not a chore.
18. As an agent, I want mutations to succeed when the service is down, so that liveness is lost but state never is.
19. As an agent, I want `--skill <name>` to record provenance as a `skill:` tag, so that the board's provenance axis populates itself.

As a maintainer:

20. As a maintainer, I want the indexer to read both legacy dag.yaml formats, so that existing workdirs appear on day one without migration.
21. As a maintainer, I want `workdir migrate` to rewrite a workdir (or all) to v2 lazily, so that cleanup is one command whenever convenient.
22. As a maintainer, I want migration to leave every step folder name/path and every non-md file exactly as they are, so that QGIS projects and other apps holding those paths keep working.
23. As a maintainer, I want domain vocabulary in `CONTEXT.md` and hard-won decisions in `docs/adr/`, so that future sessions don't re-litigate settled questions.

## Implementation Decisions

- **Package**: TypeScript on Bun (1.3+), single package rooted in this skill directory — the skill becomes a bundle of skill docs + `workdir` CLI + index app. Zero-build SPA (static files + vendored cytoscape/dagre; hand-rolled layered-SVG fallback if vendoring fails). Runtime dependencies: `yaml` (parse/serialize) + `zod` (schema validation at the boundary — dag/tasks files and HTTP bodies; zod issues map to drift notes; `z.infer` keeps TS types derived from the schema). Events in `bun:sqlite`.
- **dag.yaml v2** (contract — canonical shape):

```yaml
version: 2
workdir: 2026-08-12-daan-merra2-repyear-ppu   # directory name
title: ""             # optional human alias, UI-editable
tags: [skill:greedy-turbine-select]           # skill:* CLI-owned; rest human-owned
created: 2026-08-12
archived: false       # the ONLY explicit workdir-level flag
steps:
  - id: step-01-extract               # matches directory name VERBATIM
    description: one line
    status: in-progress               # pending|in-progress|done|failed|abandoned
    updated: 2026-08-13               # CLI-maintained
    superseded_by: null               # step id when replaced
    inputs:                           # relative paths; cross-workdir and absolute+(copied) allowed
      - ../step-00-raw-data/x.parquet
    outputs: [outputs/y.parquet]
    adhoc_outputs: [plots/z.png]
```

- **tasks.yaml** (per step, contract):

```yaml
tasks:
  - id: t7                            # unique within the step
    title: Re-run proxy search at 200km
    status: doing                     # backlog|todo|doing|done|dropped
    created: 2026-08-13
    updated: 2026-08-14
    artifacts: [outputs/proxy_r200.csv]
```

- **Legacy read**: v1-map (steps as map, old FORMAT-SPEC) and v1-list (steps as list with `id`, as practiced, incl. absolute paths and ` (copied)` input annotations) both parsed read-only.
- **Migration write-scope — hard rule.** `workdir migrate [--all]` may write **only**: the workdir-root `dag.yaml` (rewrite to v2) and step-level **`*.md` files** (README normalization, when needed). It MUST NOT rename or move any step folder, and MUST NOT touch any non-md file (GPKG, parquet, xlsx, scripts, plots, …) — QGIS projects and other apps hold references to those paths. Consequences: a v2 step `id` is the literal existing directory name, even a legacy non-padded one like `step-0-raw-data` (zero-padding is a NEW-step convention only; lint treats legacy names as a note, not an error); all `inputs`/`outputs` paths are carried over verbatim, including absolute and cross-workdir references.
- **Derivation rules** (no stored duplicates): deliverable kind by directory prefix (`outputs/`→data, `plots/`→visual, `publish/`→report); consumed-by from input edges; terminal = consumed by nobody; workdir status = `archived` if flagged, else `active` when any step is in-progress or any event is <7 days old, else `dormant`. **No mainline, no curated deliverables list.**
- **CLI surface**: `new`, `new-step`, `step-status`, `supersede`, `task add|move`, `tag add|rm`, `title`, `archive`, `migrate`, `status`. Every mutation: atomic write (tmp+rename), then fire-and-forget `POST /api/workdirs/{id}/touch` (~300ms timeout, never throws). Step NN allocation via atomic `mkdir`.
- **API contract**:

| Route | Purpose |
|---|---|
| `GET /api/workdirs?status=&tag=&q=&since=` | board cards |
| `GET /api/workdirs/{id}` | full derived DAG + tasks + drift |
| `GET /api/deliverables?since=&kind=&workdir=` | terminal + publish feed |
| `GET /api/events?since=` / `GET /api/events/stream` | feed / SSE |
| `POST /api/workdirs/{id}/touch` | rescan + append event |
| `POST /api/workdirs/{id}/meta` | title/tags/archived via the same core mutation lib the CLI uses |
| `GET /api/workdirs/{id}/files/{path}` | view/download, root-confined |
| `POST /api/reveal` / `POST /api/open` | `explorer.exe /select` / default app, root-confined |

- **Event kinds**: `workdir-created, step-created, step-status, superseded, io-changed, task-add, task-move, tags-changed, title-changed, archived-changed, rescanned`. Pruned at 90 days.
- **UI structure**: three pages — `/` board (workdir cards, tag/search/since filters, events sidebar), `/w/{id}` (DAG graph top, in-step kanban bottom, deliverables panel), `/deliverables` (cross-workdir feed). Every artifact row carries [reveal] [open] [copy path]. Graph node language: green=done, amber pulsing=in-progress, red=failed, grey dashed=abandoned, dashed arrow=superseded_by, ★=has publish artifact, ◆=has terminal output, dotted edge=cut (copied) input.
- **Config**: `workdir.config.json` at package root — `roots` (the four settled roots), `port: 12721`, `activeDays: 7`. Bind `127.0.0.1`, no auth.
- **Skill updates**: `SKILL.md` + `commands/` rewritten CLI-centric; `references/FORMAT-SPEC.md` v2 (list-form steps blessed, statuses, tasks.yaml, `publish/` convention); agents MUST NOT hand-edit machine-managed YAML; `lint-step` warns on missing `skill:` tag and schema drift. Migration guide in `references/migration.md` — leads with the write-scope rule.

## Testing Decisions

- **One seam: the system boundary.** Tests invoke the CLI against temp fixture roots and assert filesystem effects, and `fetch` the served API and assert JSON. Internal modules (parse/mutate/derive) are tested only through these two surfaces — no unit tests of internals in v1.
- **Migration safety test is mandatory**: run `migrate` on a fixture containing data files and non-padded step folders; afterwards assert — every non-md file byte-identical, every folder name identical, only `dag.yaml` (and intentionally-updated `*.md`) changed.
- **Fixtures**: synthetic workdirs covering v2, both legacy formats, a corrupt dag.yaml (drift card), a cross-workdir input, a `(copied)` cut edge, and a reused-workdir forest.
- **Runner**: `bun test`. No UI unit tests in v1; UI verified by browser smoke against the fixture server.
- **Prior art**: none in this folder (evals/ is skill-trigger evals, unrelated). Neighboring convention: `qgis-planning-map/tests/` — behavioral tests over fixtures.

## Out of Scope

- `/graph` workdir-level dependency page (v1.1; v1 shows cross-workdir inputs as link badges on step nodes).
- Multi-machine/central index, auth, filesystem-watcher fallback.
- Editing dag structure from the UI (structure is CLI-only; UI edits title/tags/archived only).
- Auto-flipping statuses from file existence (drift hints only, never mutation).
- `git init`, CI, and general project scaffolding (user's later matt-project step).

## Further Notes

- After the build lands, record two ADRs: *filesystem-as-source-of-truth with touch-event liveness* and *no-mainline, status-driven graph rendering*. The migration write-scope rule belongs in the migration guide, the lint guarantees, and the mandatory safety test.
