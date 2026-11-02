# 04: Consume declared same-axis step outputs

**What to build:** Agents can connect ordinary steps through named declared outputs and typed inputs, with freshness evidence but no publication requirement.

**Blocked by:** 03 — Create and operate v4 axes and steps

**Status:** ready-for-agent

- [ ] New declared outputs have stable names and relative member paths, and same-axis inputs identify producer step/output through the public `step io` interface.
- [ ] Managed consumers record canonical path, length and SHA-256 fingerprints before execution, integration or publication; missing fingerprints are unknown evidence rather than fresh.
- [ ] Changed or missing producer bytes make dependents stale through read-only doctor findings without creating synthetic revisions or generation counters.
- [ ] Full step-DAG cycle checking accepts valid backward references and rejects cycles while preserving creation-order numbering.
- [ ] Preserved legacy string inputs remain unchanged and distinct from new typed handoffs.
- [ ] End-to-end tests cover declaration, consumption, fingerprint capture, producer changes, missing evidence and cycle rejection.
