# Stale Formats & Design Changes

Guide for agents working in **existing** workdirs. Designs evolve; old workdirs keep artifacts from retired designs on disk. This file records each design change, the stale artifacts it left behind, and how to handle them. Never treat a stale artifact as live state.

## 2026-08-26 — Kanban removal (tasks.yaml)

**What changed:** The per-step kanban/task subsystem was fully removed. The `workdir task` CLI commands are gone, `tasks.yaml` is no longer parsed, written, or managed, and the `/tasks` page and in-step kanban boards are removed from the web UI. The review loop now lives in the agent↔user dialog. Deliverables are tracked by directory convention (`outputs/` | `plots/` | `publish/`) and shown on the workdir page at `http://127.0.0.1:12721/w/{id}`, grouped by auto-derived batches (file mtime clustering, gap > 2h).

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

**How to handle it:** Nothing is broken — the indexer reads both legacy formats directly (statuses inferred `done`), and v2 files are fully readable. Migrate lazily via the CLI when convenient; see `@references/migration.md` for the write-scope rule (only `workdir-dag.yaml` is rewritten, everything else stays byte-identical).

## Legacy non-padded step dir names (`step-0-…`)

**What changed:** New steps are zero-padded (`step-NN-name`), so directory listings sort correctly. Very old workdirs predate the padding rule.

**Stale artifact you may find:** Step directories like `step-0-raw-data` or `step-1-extract` (single-digit, non-padded).

**How to handle it:** Leave the names **verbatim — never rename**. Step ids are the literal directory names; external tools (QGIS projects, scripts, Justfiles) hold references to those paths (ADR-0003). Zero-padding binds NEW steps only.
