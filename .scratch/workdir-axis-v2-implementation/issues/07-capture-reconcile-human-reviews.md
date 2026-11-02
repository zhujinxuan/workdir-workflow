# 07: Capture and reconcile independent human reviews

**What to build:** Users can edit independent review copies and explicitly turn saved feedback into immutable, traceable intakes for deliberate reconciliation.

**Blocked by:** 05 — Publish and select immutable manual result revisions

**Status:** ready-for-agent

- [ ] `review new/show/intake/resolve` creates per-result review instances with exact source revision/member provenance and independent editable live copies, never hardlinks.
- [ ] Explicit intake respects Office/sharing locks, verifies hashes before and after capture, and allocates immutable per-review numbered snapshots without reuse.
- [ ] Lock or mid-capture change aborts without changing live bytes or creating a usable snapshot; uncaptured live edits remain informational.
- [ ] Intake records bind every snapshot member by path, length and SHA-256, while root review registrations bind intake records and preserve exact source provenance.
- [ ] Reconciliation tracks pending/in-progress/resolved state, working baseline and explicit comment/conflict dispositions without resolving later intakes implicitly.
- [ ] Doctor distinguishes expected live/reconciliation changes from intake/provenance corruption and performs no repair.
- [ ] Behavioral tests cover multiple reviews, repeated intakes, sharing locks, capture races, dispositions, transitive hash validation and late-intake state.
