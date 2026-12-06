# v4-only steady state; convert is the only migration entry point

---
Status: accepted (2026-11-03, axis-workflow v4 decision record `.scratch/workdir-axis-v2` §7, implemented as tickets 02/13; supersedes the v1→v3 lazy-migration model of `references/migration.md`)
---

The maintained runtime operates **only on format v4**. Steady-state commands (`new`, `status`, `axis`, `step`, `result`, `intake`, `review`, `integrate`, `delivery`, `doctor`, `recover`, `convert`, and the root metadata operations `title`/`tag`/`archive`/`import`) refuse a legacy (v1/v2/v3) root with exit 2 and the instruction `workdir convert --workdir <dir>`. There is no legacy reader/writer fallback, no dual-read, no conversion-on-read, and no v3 output anywhere in the steady-state path — dual-format writes cannot reappear by accident.

- **`workdir migrate` and the v1→v3 rewrite are removed.** ADR-0004's v3 era stamped `project`/`environment`/`imported_from` lazily, on first mutation; that on-mutation rewrite is gone. `workdir convert` — journaled, deterministic, one-time per workdir — is the only migration entry point.
- **The conversion journal is historical evidence.** `workdir-convert-journal/` (source snapshot, v4 candidate, invariant report) is retained forever and never read at runtime; a v4 root without a journal needs no fabricated report.
- **The standalone converter is retained.** The legacy/v2/v3→v4 converter with its fixtures and tests (`tests/convert.test.ts`) stays maintained so late archives remain explicitly convertible, without keeping legacy readers in the normal runtime.
- **The old-writer island is retained on purpose.** `new-step`, `step-status`, `supersede`, `io` and `adopt` still serve un-converted v1/v2/v3 archives — and refuse a v4 root with the upgrade instruction ("…this legacy tool reads and writes only v2/v3 and must not touch it; upgrade to a v4-capable workdir CLI (legacy roots convert with: workdir convert)"), never emitting v3 against a v4 root. They are the only legacy writers left.

ADR-0003's write-scope rule — migrations touch only root metadata and never rename step folders or move bytes — remains in force unchanged: conversion preserves every recorded id, path, status, I/O string, supersession, environment block and provenance edge verbatim, inventing nothing.

## Consequences

- A legacy workdir is either explicitly converted or explicitly still served by the old-writer island; no command silently operates across the boundary in either direction.
- Historical evidence is never destroyed for compatibility: conversion journals, `data/events.db` (ADR-0005's archived event history) and all pre-existing files stay byte-untouched.
- Documentation that predates this cutover (lazy v3 migration, `format: v2` lint expectations) describes retired behavior and must not be followed on a v4 runtime.

> **Later checkout cleanup:** The event database was a repository artifact, not part of a frozen workdir. Its retention in the checkout was superseded as noted in [ADR-0005](0005-live-frontend-retirement.md#archived-event-history).
