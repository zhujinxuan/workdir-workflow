# Axes are purpose containers; delivery is explicit, integration-bound

---
Status: accepted (2026-11-03, axis-workflow v4 decision record `.scratch/workdir-axis-v2` §1/§2 and Further Notes, implemented as tickets 03/08/10; supersedes ADR-0002's no-mainline / no-deliverables-list decision for format-v4 roots)
---

Format v4 replaces the flat step list with named axes inside one workdir DAG. An axis is a purpose container: a lowercase-slug id with a declared consumer-facing purpose, its own steps, named published results and consumer intakes, at a registered root-relative working path. The `main` axis is the container for the workdir's main delivery story — it is **not** a judgment that the step DAG has one execution mainline, and it does not outrank side axes, which remain first-class productive lines with their own contracts. Branch origins (`{axis, anchor}`, anchor included) and continuation lineage (`continues_from`) are recorded relationships, never topology verdicts; continuation grants no inherited contract, rerouting or delivery retargeting. Step numbering restarts within each axis and steps stay append-only.

What the v4 model adds to the derived facts ADR-0002 keeps is an explicit delivery surface:

- **Delivery targets** are root-level stable names mapped to `{axis, result}`, optionally pinned to an exact revision with a reason, with an optional `review_required` policy. They are registered explicitly — never inferred from newest publication, newest step or continuation lineage.
- **Readiness is integration-bound.** Publication alone never authorizes delivery: an output without an exact integration (immutable record binding exact input revisions/fingerprints to one output revision) is `unintegrated`; a followed input that moved makes it `stale`. Unpinned targets select current but never fall back to an older integrated revision.
- **Delivery records are audit evidence, not readiness stamps.** A managed delivery binds target, exact integrated revision, integration identity and delivered-member hashes, installed completely before registry-last registration. Readiness itself stays derived — doctor and the managed gate recompute it on every run; nothing persists a "ready" flag.

## Consequences

- ADR-0002's prohibition of a declared mainline and a curated deliverables list is **superseded on format-v4 roots**: `main` and delivery targets exist, deliberately. Its underlying principles remain in force everywhere: steps are append-only with explicit supersession, step numbers are creation order, status drives the historical record, and workdir activity/status stay derived. The `main` axis names a purpose, not a topology judgment over side axes.
- The derived terminal-output/`publish/` views (ADR-0002) remain available as v3-era derived facts, but the "what shipped" story on a v4 root is the delivery targets and their records; `doctor --delivery-target` gates on them.
- Unrelated side-axis problems never block a selected delivery target's gate, and whole-workdir `doctor` still reports them — scoping excludes from gating, never from diagnosis.

## Explicit physical rename and replayability (2026-11-12)

The original immutable-axis-ID/fixed-path assumption is deliberately superseded by `axis rename <old> <new>`. This explicit operation renames the live purpose container and moves its single owned working directory, updating live working paths, lineage, intake sources, registry producer identities and delivery targets to keep selecting the **same old work**. It leaves the axis editable, with no alias, implicit archive/reset or fresh `main`. Creating a new independent `main` remains a separate `axis new main --purpose ...` operation; old consumers are not retargeted to it. Converted root-backed axes must first pass the existing explicit `axis relocate` rules (ADR-0003's conversion write scope is unchanged).

Historical publication/review storage and immutable manifests, integrations, deliveries, imported provenance and conversion evidence keep their original identities/paths. Registered artifact paths own their bytes; `storage_namespace` separates storage ownership from the mutable live ID so reusing `main` cannot hijack old artifacts.

A physical rename records advisory dirty replayability, visible in axis inspection/status and doctor warning `AXIS_REPLAYABILITY_DIRTY`. It does not invalidate intact immutable results or introduce a readiness gate; genuine freshness/integrity checks remain independent. `axis replayable <id> --note <evidence>` is an explicit caller acknowledgement after repairing and executing relevant replay/verification in recorded environments, not proof performed by the CLI. It retains the move reason and evidence note. Ordinary capture/status/publication/integration never clears the marker. The mandatory agent repair workflow lives in `SKILL.md`; exact schema and command envelopes live in `references/FORMAT-SPEC.md`.
