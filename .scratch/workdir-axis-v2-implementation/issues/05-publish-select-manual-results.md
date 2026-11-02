# 05: Publish and select immutable manual result revisions

**What to build:** An agent can publish selected step outputs as a self-contained manual result revision, and consumers can inspect or deliberately select its immutable current revision.

**Blocked by:** 04 — Consume declared same-axis step outputs

**Status:** ready-for-agent

- [ ] `result publish/show/select/supersede` stages selected declared members with a manual method, consumer README, optional contracts and the settled self-contained revision layout.
- [ ] RFC 8785 manifests and canonical IDs bind exact inputs, method and member/README/contracts bytes; producer axis/step is registered without entering the hash preimage.
- [ ] Member-path portability rules, monotonic indices, distinct events with identical hashes and colon-safe directory tokens are enforced.
- [ ] Complete staged revisions install before registry-last visibility; publication advances current by default, explicit selection reselects existing revisions, and interrupted unregistered directories remain invisible.
- [ ] Doctor detects missing, changed or unexpected immutable publication bytes and never repairs them.
- [ ] Result-name supersession hides old names from current pickers by default while preserving historical revisions and pins.
- [ ] CLI/filesystem tests prove canonical identity, current selection, publication visibility, integrity findings and immutable history.
