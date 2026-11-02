# Axes are purpose containers; delivery is explicit, integration-bound

---
Status: accepted (2026-11-03, axis-workflow v4 decision record `.scratch/workdir-axis-v2` §1/§2 and Further Notes, implemented as tickets 03/08/10; supersedes ADR-0002's no-mainline / no-deliverables-list decision for format-v4 roots)
---

Format v4 replaces the flat step list with named axes inside one workdir DAG. An axis is a purpose container: a stable lowercase-slug id with a declared consumer-facing purpose, its own steps, named published results and consumer intakes, at a fixed root-relative path. The `main` axis is the container for the workdir's main delivery story — it is **not** a judgment that the step DAG has one execution mainline, and it does not outrank side axes, which remain first-class productive lines with their own contracts. Branch origins (`{axis, anchor}`, anchor included) and continuation lineage (`continues_from`) are recorded relationships, never topology verdicts; continuation grants no inherited contract, rerouting or delivery retargeting. Step numbering restarts within each axis and steps stay append-only.

What the v4 model adds to the derived facts ADR-0002 keeps is an explicit delivery surface:

- **Delivery targets** are root-level stable names mapped to `{axis, result}`, optionally pinned to an exact revision with a reason, with an optional `review_required` policy. They are registered explicitly — never inferred from newest publication, newest step or continuation lineage.
- **Readiness is integration-bound.** Publication alone never authorizes delivery: an output without an exact integration (immutable record binding exact input revisions/fingerprints to one output revision) is `unintegrated`; a followed input that moved makes it `stale`. Unpinned targets select current but never fall back to an older integrated revision.
- **Delivery records are audit evidence, not readiness stamps.** A managed delivery binds target, exact integrated revision, integration identity and delivered-member hashes, installed completely before registry-last registration. Readiness itself stays derived — doctor and the managed gate recompute it on every run; nothing persists a "ready" flag.

## Consequences

- ADR-0002's prohibition of a declared mainline and a curated deliverables list is **superseded on format-v4 roots**: `main` and delivery targets exist, deliberately. Its underlying principles remain in force everywhere: steps are append-only with explicit supersession, step numbers are creation order, status drives the historical record, and workdir activity/status stay derived. The `main` axis names a purpose, not a topology judgment over side axes.
- The derived terminal-output/`publish/` views (ADR-0002) remain available as v3-era derived facts, but the "what shipped" story on a v4 root is the delivery targets and their records; `doctor --delivery-target` gates on them.
- Unrelated side-axis problems never block a selected delivery target's gate, and whole-workdir `doctor` still reports them — scoping excludes from gating, never from diagnosis.
