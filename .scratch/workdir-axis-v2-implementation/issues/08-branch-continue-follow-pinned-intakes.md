# 08: Branch and continue axes with followed or pinned intakes

**What to build:** Analysts can create branch and continuation axes with explicit lineage and consume selected published results through named followed or pinned dependencies.

**Blocked by:** 03 — Create and operate v4 axes and steps; 05 — Publish and select immutable manual result revisions

**Status:** ready-for-agent

- [ ] Branch creation records an inclusive source anchor and accepts only explicitly selected result intakes, without automatic file copying or moving source integration work.
- [ ] Continuation creation records acyclic peer lineage while retaining independent purpose, contract, verification, dependencies and delivery targets.
- [ ] `intake add/show/pin/follow/refresh` resolves followers through current and pins through exact full revision IDs with reasons; refresh and unfollow are explicit mutations.
- [ ] Consuming steps reference intake names, enabling full cross-axis step-DAG cycle checks including valid earlier-A→B→later-A patterns.
- [ ] Continuation and branching never reroute tasks, retarget delivery, inherit contracts or replace ordinary dependency records.
- [ ] End-to-end tests cover anchor inclusivity, selected inputs, follow/pin/refresh resolution, historical pins, lineage cycles and valid cross-axis step graphs.
