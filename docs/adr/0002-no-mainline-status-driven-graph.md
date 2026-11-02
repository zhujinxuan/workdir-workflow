# No mainline; status-driven graph rendering

The step DAG has no declared mainline and no curated workdir-level deliverables list. Workdirs are reused for different analyses over their lifetime, so any hand-maintained "primary path" goes stale; multiple productive lines legitimately coexist. Instead the graph renders derived facts: step status (done / in-progress / failed / abandoned / superseded), terminal outputs (graph math: consumed by nobody), and `publish/` artifacts (directory-prefix classification). Step numbers are creation order only — a journal index, never dataflow order — and steps are append-only: speculation losers are marked `abandoned`, never deleted or renumbered. "Going back" does not exist as an operation; continuing from an old node means creating a new step whose inputs point at it.

## Consequences

- The kanban board's workdir status is likewise derived (active = in-progress step or event within 7 days; archived is the only explicit flag), so reused workdirs reactivate themselves.
- Retrieval across workdirs relies on tags (auto `skill:` provenance + human tags) and the terminal/publish deliverables feed, not on curated lists.
