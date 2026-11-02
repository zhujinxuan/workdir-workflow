# 02: Convert legacy roots to the v4 main axis

**What to build:** An operator can explicitly convert a legacy workdir into deterministic v4 with every recorded step on `main`, retained source evidence and no historical file repair or movement.

**Blocked by:** 01 — Soft-lock existing CLI mutations

**Status:** ready-for-agent

- [ ] `workdir convert` supports the settled legacy/v2/v3 shapes through an explicit journaled transaction containing original source snapshot/hash, v4 candidate and invariant report.
- [ ] Candidate generation occurs outside the lock; commit rechecks the source hash, aborts on drift and atomically replaces the authoritative root.
- [ ] Interruption before replacement leaves the legacy root authoritative for resume/restart; interruption after replacement leaves v4 authoritative for validation/report finalization only.
- [ ] Every recorded step appears exactly once on `main`, preserving IDs, explicit paths, statuses, input/output strings, supersession, environment and provenance verbatim without normalization.
- [ ] Conversion invents no relationships or evidence, changes no existing working bytes, and leaves unregistered directories untouched and unregistered.
- [ ] Identical input produces identical canonical v4; old writers refuse v4 with an upgrade instruction and v4 inspection works through the public CLI.
- [ ] Mixed legacy fixtures and migration-safety tests prove deterministic output and byte-identical pre-existing files.
