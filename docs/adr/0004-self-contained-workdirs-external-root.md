# Self-contained workdirs under a branch-independent root

---
Status: accepted (2026-09-13, jz-toolshed `.scratch/workdir-restructure` wayfinder map, ticket 02)
---

Workdirs move out of per-worktree `temp/` into a single branch-independent root `~/workspace/workdirs/<project>/<date>-<case>/`, grouped by project. A workdir is **self-contained**: it never references another workdir's files — upstream data enters as a physical copy via `workdir import`, which records a provenance edge (`imported_from:`) in the dag. Worktree `temp/` is deprecated for analysis work, with a `--branch-coupled` escape hatch for tool experiments.

**Why.** Checkout-coupled workdirs rot: analysis scattered across 5 worktrees, a branch switch lands new workdirs in stale trees, and cross-tree references break silently (the 2026-09-13 inventory found ~300 non-self references and 13 rotted files). The dag is also the future consumption contract for the Obsidian ontology, which needs stable project dirs and machine-readable provenance.

**Trade-off accepted.** Disk duplication — the same source data may be copied into several consuming workdirs. Disk is cheap; a cold S3/NAS tier is planned. Rejected: keeping workdirs in-tree with better reference hygiene (doesn't fix branch-switch coupling), and symlink/reference-based sharing (rots exactly like the status quo).

**Consequences.** dag format bumps to v3: per-step `environment:` block (record-only provenance of the tool checkout), step-level `imported_from:` edges, first-class `project:` field. Cross-workdir `inputs` become deprecated; `(copied)` survives only for non-workdir absolute sources. Migration of all legacy workdirs is a separate effort.

**Note (2026-11-03):** format v4 (the axis workflow, ADR-0008) is now the current root format; v3 is historical — legacy roots convert with `workdir convert`, and the on-mutation v3 rewrite described above is retired.
