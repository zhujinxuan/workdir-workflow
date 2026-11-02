# No mainline; status-driven graph rendering

---
Status: superseded for format-v4 roots (2026-11-03) — see ADR-0006. The declared-mainline and curated-deliverables prohibitions no longer hold on v4 roots (the `main` axis and explicit delivery targets exist by design); the status-driven, append-only graph principle itself remains in force and still governs legacy v1/v2/v3 roots.
---

The step DAG has no declared mainline and no curated workdir-level deliverables list. Workdirs are reused for different analyses over their lifetime, so any hand-maintained "primary path" goes stale; multiple productive lines legitimately coexist. Instead the graph renders derived facts: step status (done / in-progress / failed / abandoned / superseded), terminal outputs (graph math: consumed by nobody), and `publish/` artifacts (directory-prefix classification). Step numbers are creation order only — a journal index, never dataflow order — and steps are append-only: speculation losers are marked `abandoned`, never deleted or renumbered. "Going back" does not exist as an operation; continuing from an old node means creating a new step whose inputs point at it.

## Consequences

- Workdir status is likewise derived (active = in-progress step or a step `updated` date within the active window; archived is the only explicit flag), so reused workdirs reactivate themselves. Since ADR-0005 the event feed is gone; activity derives from recorded step dates alone.
- Retrieval across workdirs relies on tags (auto `skill:` provenance + human tags) and the derived terminal/`publish/` deliverable classification (`src/core/derive.ts`), not on curated lists.
