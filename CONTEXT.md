# CONTEXT.md — workdir-workflow glossary

Single source of truth for domain vocabulary. Use these terms as defined; don't drift to synonyms.

## Filesystem model

| Term | Definition |
|------|------------|
| **workdir** | A dated case directory `{root}/{YYYY-MM-DD}-{case-name}/` holding `workdir-dag.yaml` + step directories. Reusable: one workdir may host several unrelated analysis lines over its lifetime. |
| **step** | A numbered directory `step-NN-name/` inside a workdir. **NN is creation order, never dataflow order.** Speculative branches are just later-numbered steps whose inputs point backwards. Append-only: never renumber, never delete — mark status instead. |
| **workdir-dag.yaml** | The machine-managed dependency graph + step statuses at workdir root. **Agents never hand-edit it — all mutations go through the `workdir` CLI.** Humans may hand-edit as a recovery path. |
| **README.md** (step) | The only step file agents edit by hand: Inputs / Outputs / Timeline. Prose for humans; the indexer never parses Timeline. |

## Status & lifecycle

| Term | Definition |
|------|------------|
| **step status** | `pending \| in-progress \| done \| failed \| abandoned`. Explicit, CLI-set. Plus `superseded_by` pointing at a replacement step (renders as dashed edge). |
| **workdir status** | **Derived, never declared** (except `archived`): `active` = any step in-progress or any event within 7 days; `dormant` = otherwise; `archived` = the only explicit flag. Reused workdirs flip back to active on their own. |
| **mainline** | **Does not exist as a declared concept.** A workdir is a forest of analysis lines; the graph renders status, not topology judgements. Dead ends show via `abandoned`, results via badges. |

## Deliverables

| Term | Definition |
|------|------------|
| **deliverable** | Any file under a step's `outputs/` (data), `plots/` (visual), or `publish/` (human-facing report). Kind is classified by directory prefix — no per-file metadata. |
| **terminal output** | An output consumed by no other step's inputs (derived from graph math). Terminal outputs + `publish/` artifacts form the "what shipped" feed. |
| **cut edge** | An input annotated `(copied)` — data was copied, not referenced. Renders as a dotted edge. Under v3 the annotation applies to non-workdir absolute sources only; cross-workdir copies became `imported_from` edges. |

| **batch** | A derived mtime cluster of deliverables: sorted newest-first, a >2h gap between consecutive mtimes starts a new batch (batch 0 = newest). Top-3 batches tinted in the UI, older ones neutral. **Never stored** — recomputed on every scan. |

## Service & liveness

| Term | Definition |
|------|------------|
| **the indexer / service** | `workdir-index serve` (port 12721, localhost-only). A read-through indexer over scan roots — the filesystem is the source of truth; the service holds no state that can't be rebuilt by rescanning. |
| **touch id wart** | Known mismatch, contained not redesigned (ticket 03): `touch()` posts the plain dir basename while the scanner suffixes `-<rootName>` onto cross-root id collisions — a suffixed card's events land under the unsuffixed id. |
| **event** | Append-only notification record (SQLite, pruned ~90d). Ephemeral by design. |
| **drift** | A workdir-dag.yaml that fails to parse or contradicts the disk. Surfaced on the board as a drifted card — never silently dropped, never fatal. |
| **`skill:` tag** | CLI-owned provenance tag namespace (`--skill <name>` unions `skill:<name>` into workdir tags). Human tags are unprefixed. |

## v3 terms (workdir restructure — ADR-0004; live since the 2026-09 cutover)

| Term | Definition |
|------|------------|
| **workdirs root** | The single branch-independent directory holding all workdirs: `~/workspace/workdirs/{project}/{YYYY-MM-DD}-{case-name}/`. Replaces per-worktree `temp/` for analysis work. |
| **project** | The stable grouping entity under the workdirs root (`kangping`, `daan`, `songyuan`, `_misc`, …). A first-class dag field: `--project` at `workdir new` both places the workdir (`<workdirs root>/<project>/`) and stamps the field; `workdir adopt` stamps it for a physically-moved workdir. Placement, not metadata. |
| **self-contained** | The v3 workdir contract: never reference another workdir's files; upstream data enters as a physical copy with a provenance edge. Cross-workdir `inputs` are deprecated under v3. |
| **provenance edge** | A step-level `imported_from:` dag entry written by `workdir import`: source workdir, source step, path within that step, copied-at, optional note. Lives on the step that received the copy (normally step-00). `(copied)` survives only for non-workdir absolute sources. |
| **environment block** | Per-step `environment:` dag record of the tool checkout a step ran under: repo, branch, commit, dirty, uv.lock sha, tools, captured-at. Record-only, never enforced. `source:` = `captured` (CLI observed the checkout at `new-step` time) / `assumed` (adopt stamping, ≤7-day workdir) / `unknown` (adopt stamping, older); absent = never captured. |
| **archive root** | A retired worktree `temp/` tree kept registered in the index config in read-only posture — browseable, never written to; the CLI refuses mutations under one without `--branch-coupled`. |

## Avoid

- Treating step numbers as execution or dataflow order.
- Declaring a "mainline", curating a workdir-level deliverables list, or maintaining a workdir status by hand.
- Hand-editing `workdir-dag.yaml` (agents) — use the CLI so touch events fire.
- Hand-copying files out of another workdir — use `workdir import` so provenance edges exist.
- Treating a stale `tasks.yaml` as live data — it is inert legacy (see `references/stale-formats.md`).
- Saying "branch" for a git-style checkout model: there is no "go back", only new steps pointing at old nodes.
