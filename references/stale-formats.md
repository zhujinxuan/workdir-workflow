# Stale Formats & Design Changes

Guide for agents working in **existing** workdirs. Designs evolve; old workdirs keep artifacts from retired designs on disk. This file records each design change, the stale artifacts it left behind, and how to handle them. Never treat a stale artifact as live state.

## Legacy v3 roots under the v4 runtime

**What changed:** Format v3 (and v1/v2) are legacy under the v4-only runtime (ADR-0008). Steady-state `workdir` commands refuse them with exit 2 and the instruction `workdir convert --workdir <dir>`; the `migrate` command and the rewrite-to-v3-on-mutation behavior are removed.

**Stale artifact you may find:** A `workdir-dag.yaml` with `version: 3` (or v2/v1 shapes — no `version` key, map-form steps) in an un-converted workdir.

**How to handle it:**

- **Do not edit the dag by hand and do not run steady-state v4 commands against it** — they refuse with the conversion instruction.
- **Convert explicitly** when the workdir should join the v4 workflow: `workdir convert --workdir <dir>` (journaled, deterministic, byte-preserving — see `@references/migration.md`).
- **Old writers still operate on it**: `new-step`, `step-status`, `supersede`, `io`, `adopt` serve un-converted v1/v2/v3 archives only, and never touch a v4 root.
- Leave `workdir-convert-journal/` untouched after conversion — retained historical evidence, never a runtime file.

## 2026-08-26 — Kanban removal (tasks.yaml)

**What changed:** The per-step kanban/task subsystem was fully removed. The `workdir task` CLI commands are gone, `tasks.yaml` is no longer parsed, written, or managed, and the `/tasks` page and in-step kanban boards are removed. The review loop lives in the agent↔user dialog. Deliverables are tracked by directory convention (`outputs/` | `plots/` | `publish/`) and read straight from disk, grouped by auto-derived batches (file mtime clustering, gap > 2h — `src/core/derive.ts`).

**Stale artifact you may find:** `tasks.yaml` at the workdir root or inside step directories (`step-NN-name/tasks.yaml`) in workdirs created before 2026-08-26. May contain task entries, statuses (`backlog/todo/doing/review/done/dropped`), and an exploration `log`.

**How to handle it:**

- **Ignore completely** — never read it as a source of truth, never parse it, never act on its contents.
- **Never create** a new `tasks.yaml` anywhere; the CLI no longer scaffolds one.
- **Never edit** one — there is no tooling that consumes it.
- **Never delete** one — it is inert user data; deleting loses history for no gain.

The exploration notes that used to go in task logs belong in the step's `README.md` Timeline or `analysis.md`.

## Legacy workdir-dag.yaml v1 formats

**What changed:** `workdir-dag.yaml` moved to v2 (list-form steps with explicit `status`), then to v3 (v2 plus optional top-level `project`, per-step `environment`, per-step `imported_from` — see `@references/FORMAT-SPEC.md`). Older workdirs may carry v1 formats: **v1-list** (`steps:` list with `id`, no `version`/`status`) or **v1-map** (`steps:` as a map keyed by step name).

**Stale artifact you may find:** A `workdir-dag.yaml` without `version: 2` or `version: 3`, or with steps lacking `status` fields.

**How to handle it:** Under the v4-only runtime the steady-state CLI no longer reads these formats — commands refuse with `workdir convert --workdir <dir>` (exit 2). Only the retained old writers (`new-step`, `step-status`, `supersede`, `io`, `adopt`, statuses inferred `done`) still serve un-converted archives, and they never touch a v4 root (ADR-0008). Convert explicitly when the workdir joins the v4 workflow; see `@references/migration.md` for the write-scope rule (only `workdir-dag.yaml` plus the journal dir are written, everything else stays byte-identical).

## 2026-11-02 — Live frontend retirement (ADR-0005)

**What changed:** The localhost index service (`workdir-index serve`, port 12721) and its web UI are fully removed: browser assets, deliverable feeds, SSE/events, touch ingestion, file-serving/reveal/open actions, server metadata mutations, the `serve` entry and the CLI touch notifications. The `workdir` CLI plus the filesystem is the only management and read path; nothing listens, and every operation works with no service.

**Stale artifact you may find:** `data/events.db` in the package — the retired server's SQLite event log (append-only notification records, pruned ~90 days while the service ran).

**How to handle it:**

- **Leave it untouched** — it is archived liveness/activity history, not workflow state.
- **Never read it at runtime** or import anything from it into v4 provenance, freshness or readiness; there is no maintained reader.
- **Never delete it** — it preserves history; there is no managed cleanup.
- Workdir activity now derives from recorded step dates alone (`src/core/derive.ts`); scanner/derivation seams live in `src/core/` for a future generated-HTML overview.

## Legacy non-padded step dir names (`step-0-…`)

**What changed:** New steps are zero-padded (`step-NN-name`), so directory listings sort correctly. Very old workdirs predate the padding rule.

**Stale artifact you may find:** Step directories like `step-0-raw-data` or `step-1-extract` (single-digit, non-padded).

**How to handle it:** Leave the names **verbatim — never rename**. Step ids are the literal directory names; external tools (QGIS projects, scripts, Justfiles) hold references to those paths (ADR-0003). Zero-padding binds NEW steps only.
