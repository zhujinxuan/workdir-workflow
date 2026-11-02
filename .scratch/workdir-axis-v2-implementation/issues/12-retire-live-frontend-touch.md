# 12: Retire the live frontend and touch surface

**What to build:** The package operates entirely through the v4 CLI and filesystem, with the unused live frontend/server removed and reusable filesystem behavior retained for future generated HTML.

**Blocked by:** 10 — Integrate results and deliver scoped targets

**Status:** ready-for-agent

- [ ] Browser assets/routes, deliverable feeds, SSE/events, touch ingestion, file-serving/teleport/open actions, server metadata mutations, the server entry and obsolete port configuration are removed.
- [ ] CLI mutations emit no touch dependency and every management/doctor/delivery operation works with no listening service.
- [ ] Reusable scanning, project identification, output classification and derivation behavior moves to retained core/generator seams with its useful behavioral tests preserved.
- [ ] In-package callers, tests and documentation reflect CLI-only management; obsolete server tests are removed rather than re-pinned.
- [ ] Unrelated step-local applications and the archived event database remain untouched, with no event import into v4 provenance/readiness.
- [ ] Only discovered running/startup instances are addressed; documentation states that external consumers and uninspected startup mechanisms remain unknown and cutover is deliberately breaking.
- [ ] No replacement live frontend or generated-HTML implementation is introduced.
