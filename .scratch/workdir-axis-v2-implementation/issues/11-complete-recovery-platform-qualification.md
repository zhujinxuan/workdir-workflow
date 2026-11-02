# 11: Complete orphan recovery and platform qualification

**What to build:** Operators can explicitly recover interrupted conversion, publication and delivery artifacts, and supported platforms receive concrete crash-consistency qualification instead of documentation-only assumptions.

**Blocked by:** 10 — Integrate results and deliver scoped targets

**Status:** ready-for-agent

- [ ] `workdir recover` inventories consumer-invisible private/final-path orphans and supports same-operation resume after full byte/precondition revalidation or explicit discard.
- [ ] Orphans never block unrelated operations, allocation never overwrites their paths, and a never-registered index is reusable only after explicit discard.
- [ ] Recovery never modifies registered publications, integrations, intakes or deliveries and never performs age-based cleanup or doctor repair.
- [ ] Controlled interruption tests cover staging, final-path installation, registration, integration, delivery and conversion journal outcomes without exposing partial registered state.
- [ ] A portable conformance suite demonstrates one-winner exclusive creation, failure-atomic root replacement/installation and safe stale-lock quarantine on each supported Windows, macOS and Linux filesystem/runtime target.
- [ ] Qualification results are recorded per platform; crash consistency is not claimed for an untested or failed target, and network/shared filesystems require separate evidence.
- [ ] The implementation introduces no daemon, central consumer, coordination database, scheduler or automatic retry layer.
