# Filesystem is the source of truth; the service is a read-through indexer

---
Status: superseded (2026-11-02) — see ADR-0005. The read-through service and touch-event liveness were removed with the live frontend; the filesystem-as-source-of-truth principle itself remains in force and is now the whole interface.
---

Workdir state (workdir-dag.yaml, tasks.yaml, README.md) lives only on disk and is mutated exclusively through the `workdir` CLI. The index service holds no authoritative state: it scans roots, derives everything (statuses, terminal outputs, workdir activity), and can be rebuilt from a full rescan at any time. Liveness comes from a fire-and-forget `touch` POST after each CLI mutation, not from dual-writing into a service database — agents pushing state to a service would create two write paths that drift apart, and agents already write the filesystem. Consequence: a hand-edit or a down service costs liveness (stale board, lost events), never correctness; events in SQLite are ephemeral notification records pruned at 90 days.

## Considered Options

- **Agents push state to a REST API (service-owned DB)** — rejected: dual-write drift, and every agent becomes dependent on the service being up.
- **Filesystem watcher instead of touch** — deferred: touch covers CLI mutations; add a watcher only if manual edits turn out to be common.
