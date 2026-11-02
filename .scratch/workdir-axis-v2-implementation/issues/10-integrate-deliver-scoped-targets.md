# 10: Integrate results and deliver scoped targets

**What to build:** Analysts can register exact integrations and use explicit delivery targets to produce complete managed deliveries only when their scoped dependency chain is ready.

**Blocked by:** 09 — Diagnose integrity and freshness across scoped dependencies

**Status:** ready-for-agent

- [ ] `workdir integrate` registers immutable exact-input→output integrations for explicit integration steps and never rewrites historical integrations.
- [ ] `delivery target/show/deliver` supports named followed or pinned targets and a `review_required` policy without inferring targets from newest state or continuation lineage.
- [ ] Required review binds the exact selected revision through `review new`; every captured intake must resolve, and a new selected revision requires fresh acceptance.
- [ ] Current outputs without exact integration are unintegrated; changed expected inputs or final artifacts are stale, with no fallback to older integrated revisions.
- [ ] Managed delivery runs the shared gate, stages complete artifacts, rechecks every expectation under the lock, installs before registry-last visibility and records exact integration/member hashes.
- [ ] Gate refusal exits `1` without delivery commit, expectation drift exits `3`, and unrelated side-axis findings never block the selected target.
- [ ] Delivery records remain immutable audit evidence rather than persisted readiness; arbitrary manual copying remains ungated.
- [ ] End-to-end tests cover missing integration, outdated final files, required and late reviews, concurrent target movement, interrupted installation and complete delivery.
