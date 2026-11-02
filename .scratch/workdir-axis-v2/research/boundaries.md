# Historical-data and frontend-retirement boundaries

Evidence for [Audit historical data and frontend retirement boundaries](../issues/02-boundary-evidence.md). Investigated 2026-11-01 by BoundaryContracts scout; parent corrected supersession labels and narrowed claims where a source sample does not prove absence or path validity.

No data, sources, service state or Office documents were changed. No builds/tests, counts re-derived, migration, lock bypass or historical-error reproduction were performed. This audit resolves factual prerequisites, not retirement or schema decisions.

Source roots:
- Skill package: `C:/Users/zhu_j/.agents/skills/workdir-workflow` (package paths below are relative here).
- Kangping analyses: `C:/Users/zhu_j/workspace/workdirs/kangping`.
- Publication: `C:/Users/zhu_j/workspace/sensitive/lnnk-辽宁/康平/qgis/publish/2026-10-25-可研修编`.

## Conversion-sensitive samples

- `kangping/2026-10-20-power-report-sec31-rediscount/workdir-dag.yaml`, inputs of steps 02–05: deprecated cross-workdir references still exist as literal `../../...` paths, including references into `2026-05-30-multi-turbine-ppu-power/step-0-raw-data`. These include workdir-, step- and file-level references; legacy unpadded ids remain. Deprecation is not evidence that a hard copy or imported_from edge exists.
- `kangping/2026-10-06-kp-h150-d13-rediscount/workdir-dag.yaml`: inputs include the bare entry `xlsx` and absolute paths to an external hydrosim workbook. A bare word is syntactically a possible relative path/directory; this audit does not establish whether each such entry resolves. Preserve the string rather than reclassifying it as a label or fabricating an edge.
- The h150 and `2026-10-20-kp-h140-n12-22-hydrosim` DAGs contain per-file imported_from lists with workdir/step/path/copied_at and optional notes; environment blocks record different tool commits and captured/dirty states. Such records are historical facts, not values to normalize during conversion.
- Parent-verified h150 DAG `:223-318`: step-08-tizibao is superseded by step-11-hydrosim-engine-r35s55; step-10-vendor-tizibao by step-12-vendor-tizibao-r2. Step-11 reads step-06 output; step-12 reads step-10 output. Creation number, dataflow and replacement are distinct relationships.
- Publication `workdir-dag.yaml`, step-00 and evidence steps: some recorded outputs include a step-directory prefix, while other sampled workdirs use step-relative output paths. Registry references such as `registry/current/turbine-layout.gpkg` and `registry/current/schema.md` name shared QGIS-checkout sources, not necessarily step-local files. The converter must retain strings; this audit does not assert every old reference resolves under one uniform rule.
- Existing inventory reports (not recounted here): 17 Kangping analysis workdirs / 137 registered steps; publication 31 registered steps / 33 physical directories, including unregistered steps 33 and 35 and gaps at 01–03. These are context for preserving rather than repairing registration debt.
- The literal `(copied)` suffix was not found by the scout in its limited DAG samples; its prevalence across the entire archive remains unknown. The documented convention in `references/FORMAT-SPEC.md` is not proof that each historical record used it correctly.

## Publication and shared working context

- Publication root `README.md`, Output section: names step-12 DOCX delivery and its acceptance material. `step-34-chapter5-composed/README.md:1-28`: later describes a Markdown editing handoff, changes to root canonical fragments/beat.yaml, and reassembly through step-10. An older declared delivery therefore cannot be treated as the final current target merely from root prose.
- Those shared canonical edits are historical coupling, not permission for a converter to rearrange sources or infer past axes.
- Publication root README also documents a step-local annotation app under `step-13-beat-annotator/beat-annotator/`. That application is not the workdir index frontend; retiring the latter must not silently delete unrelated workdir artifacts.

## Package frontend/backend seams

- `src/cli/workdir.ts`, mutation callers and status branch: management reads/writes metadata through core modules; status is parse/print. The CLI imports filesystem-pure `projectFor` from `src/server/scanner.ts`; a dependency on a file in the server directory is not a dependency on a running server.
- `src/core/touch.ts`: post-mutation touch notifications use the configured port, a short abort timeout and swallowed failures. The comment explicitly separates loss of liveness from loss of state. Current management works without the index service by design; no service was stopped to test that statement.
- `src/server/scanner.ts`: filesystem scanning, parsing and project identification. Such functions are shared logic even though their current location is server-named.
- `src/server/serve.ts`, route dispatch and handlers: owns static browser assets/vendor serving, workdir/detail/deliverable feeds, file serving, explorer/open actions, event/SSE feeds, touch ingestion and metadata mutation. The metadata handler calls the same core mutation functions for title/tags/archive; not every server route is read-only.
- `src/server/events.ts`: SQLite event history supplies liveness/activity information, with a 90-day prune on opening. `data/events.db` exists. No new durable provenance claim should be inferred from that liveness store.
- `package.json`: exposes the server entry point and documented serve invocation. Useful scanner/derive/feed logic being reusable does not imply it can simply be deleted with the browser assets.

## Search scope and external dependencies

The scout searched `.agents/skills` for endpoint/port references (`12721`, touch, reveal/open, workdir APIs), and bounded discoverable Startup-folder/PowerShell-profile artifacts. Findings:

- Package source/docs/tests contain callers and browser links. The package's scenario documents (`references/scenarios/jz-toolshed.md` and `references/scenarios/qgis.md`) describe the board URL and running service. Retirement must account for docs/callers, not only browser assets.
- No additional relevant external skill caller was found within that search scope, including workdir-map-to-qgis. This is a search result, not proof that other clients do not exist.
- No workdir-service startup entry was found in the sampled Windows Startup folder/profile. The documented manual invocation exists, but actual startup may still involve Task Scheduler, services, WSL or other uninspected mechanisms.
- No consumer of events.db outside the package server was found in this audit. Whether the user values retaining that history is still a decision, not something its 90-day pruning answers.

## Explicit unknowns and handoff limits

1. Clients outside the searched skills: other repos/workdir scripts, bookmarks, Obsidian links, other machines and uninspected startup mechanisms.
2. Desired event-history retention and actual service-launch mechanism.
3. Full prevalence/resolvability of legacy input/output conventions; this was bounded sampling, not a path-repair exercise.
4. Safe deletion scope until the conversion/retirement decision evaluates these limits. Lack of a discovered consumer cannot be reported as proven safe removal.

The findings support distinguishing authoritative DAG state from optional service presentation/liveness, and preserving historical path/provenance bytes without inventing new relationships. They do not authorize deleting a server, choosing a new schema version, rewriting legacy files or declaring arbitrary outputs current/verified.
