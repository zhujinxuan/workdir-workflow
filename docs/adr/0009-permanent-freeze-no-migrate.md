# Permanent Freeze Invariant: no migration or backward-compatible writes to frozen v1–v4 workdirs

---
Status: accepted (2026-12-06, workdir-pkg-v5 specification & decision record 08; supersedes ADR-0008's v4-only steady state and `workdir convert` model)
---

Every new major `workdir-workflow` format version permanently freezes all prior-version directories read-only. With the introduction of `workdir-pkg-v5` (`wpkg`), all existing v1–v4 `workdir-dag.yaml` trees are frozen indefinitely as historical archives.

- **`migrate`, `convert`, and dual-format compatibility layers are permanently prohibited.** Agents and tools MUST NEVER design, propose, or implement `migrate`, `convert`, old-writer islands, or backward-compatible writes against frozen v1–v4 `workdir-dag.yaml` trees.
- **Retired v4 commands are removed, not maintained alongside v5.** All v4 write and migration commands (`axis`, `step`, `result`, `intake`, `review`, `integrate`, `convert`, and legacy old-writer commands) are removed from active runtime code after tagging the pre-v5 snapshot as `v4-frozen`.
- **Hard refusal at the v5 CLI boundary (Exit 2).** Any `wpkg` command executed inside or targeting a directory tree containing `workdir-dag.yaml` (at the target path, `cwd`, or any ancestor directory) exits immediately with code `2` (`FROZEN_V1_V4_WORKTREE`), zero disk writes, zero legacy YAML parsing, and explicit re-ingest guidance (`wpkg case new` + `wpkg pkg ingest`).
- **Coexistence without mutation.** The v5 ephemeral `Viewer` (`wpkg project view`) ignores frozen v1–v4 directories inside mixed `<project>/` roots so new v5 Cases can live alongside historical v4 directories without breaking existing QGIS or Obsidian path references.

## Consequences

- Historical v1–v4 directories remain byte-untouched and inspectable as static files, while any continued engineering work starts cleanly in a v5 Case by explicitly re-ingesting authoritative inputs (`wpkg case new` + `wpkg pkg ingest`).
- `ADR-0008`'s `workdir convert` and old-writer island are superseded and retired; `v4-frozen` preserves the final v4 snapshot in git history.
- Future major format upgrades follow the same invariant: freeze prior major versions read-only rather than carrying converters forward.
