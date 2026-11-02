# 03 — Decide canonical identities and persisted axis relationships

**Type:** grilling
**Status:** resolved
**Blocked by:** 01, 02
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [workdir axis v2 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first; it is the sole store of already-confirmed decisions. Do not reopen settled product decisions without a concrete contradiction and user approval.

HITL decision ticket: requires human-in-the-loop grilling with the user; agents may prepare evidence but the user settles the choices.

Blocked by the two AFK evidence audits — [01 — Audit current persistence and mutation contracts](01-current-contract-evidence.md) (current schema/identity facts) and [02 — Audit historical data and frontend retirement boundaries](02-boundary-evidence.md) (real legacy shapes the model must absorb); unblocked once both are resolved.

## Question

What is the canonical persisted model — the schema, identities and relationships — for axis-v2 workdirs? Concretely:

- canonical identities for workdir, axis and step: stable ids versus display names, and how identity composes (axis + step numbering restarts per axis);
- explicit path representation, including converted root-level steps referenced by the converted main axis through ordinary v2 path metadata without moving files;
- inclusive branch source anchors (branch at/after A05 draws from the inclusive eligible range A00–A05);
- optional continuation lineage (`continues_from`) as a relationship in the same axis schema — not a special axis type, nested DAG or execution mode, and never a replacement for ordinary dependency records naming actual source result revisions;
- named results and revisions: published result bundles with declared member files/revisions;
- consumer dependencies and per-consumer pins on named result revisions;
- integrations and explicitly designated current delivery targets;
- persisted **version naming** that avoids the collision between user-facing workflow generation "v2" and the existing on-disk schema version 3.

The chosen model must respect full step-DAG cycle checking while allowing a valid A-earlier → B → A-later pattern (the collapsed axis-level graph need not be acyclic).

## Agreed inputs (settled, do not reopen)

- Axes live inside one workdir; the root DAG is one authoritative structure with axis-scoped views.
- Identity is axis plus step; numbering restarts per axis; converted ids unchanged; the 12-step threshold triggers a split/continuation proposal, never automatic creation.
- Branch is an origin relationship/action, not a Git-like container; branch source anchor is inclusive (A00–A05).
- Continuation is optional, explicit, and a peer axis inside the workdir; creating one does not reroute work or change delivery targets.
- Every published result has a name, declared member files, a consumer README and applicable verification; formal schema files are optional.
- Delivery targets are explicitly designated; never inferred from newest step, mtime or publication.
- Current persisted schema is version 3 (see `references/FORMAT-SPEC.md`); workflow generation v1→v2 is a separate naming space.

## Unresolved decisions (this ticket)

- Concrete stable-id scheme versus display-name identity, and its representation on disk.
- Exact schema fields/relationships for branch anchors, continuation lineage, result bundles, consumer pins, integrations and delivery targets.
- The persisted version identifier/naming scheme and how it disambiguates from schema version 3 and workflow-generation labels.
- How converted root-level steps are addressed by explicit paths in the new model.

## Not asked here

Whether axes exist, root-DAG authority, the inclusive cutoff, default-follow of upstream inputs, or whether continuation is allowed — all settled; see baseline.


## Comments

- **2026-11-01 — version naming clarification:** the user asked whether calling the new format v2 conflicts with an existing workdir version. Existing YAML is version 3. Recommendation offered: call the feature "axis workflow" and target persisted format version 4, with legacy/v2/v3 → v4 conversion. This is a candidate for this HITL decision, not yet an accepted schema choice. The effort directory's axis-v2 slug is only a working label. The old parser may classify an unknown-version file with a list-shaped steps field as legacy and its writer always emits version 3; preventing old writers from touching converted data must be part of cutover, not assumed to follow from a version bump.
- **2026-11-01 — Q1 accepted:** workdirs, axes and steps use immutable human-readable persisted IDs, separate from mutable display titles and filesystem paths. Existing workdir identifiers and step IDs survive conversion unchanged; axes use explicit slugs (`main` for the converted main axis), and canonical step references compose `axis_id + step_id`. UUID aliases are not introduced.
- **2026-11-01 — Q2 accepted:** every registered step has one explicit workdir-root-relative `path`, persisted with `/` separators and independent of step identity. Converted root-level steps keep their existing locations; new steps use physical axis folders. Existing input/output strings remain verbatim and step-relative; conversion does not normalize paths, repair dependencies, move files or register unregistered directories.
- **2026-11-01 — Q3 accepted:** the new persisted format is `version: 4`; the user-facing feature is called “axis workflow,” not “format v2.” Conversion targets v4 from legacy/v2/v3. Cutover must separately prevent old writers from rewriting converted data as v3; the version bump alone is not protection.
- **2026-11-01 — Q5 accepted:** an ordinary axis may carry optional `continues_from: <axis-id>` lineage. The lineage graph must be acyclic; actual intake remains in ordinary dependencies naming exact source result revisions. Continuation has no special axis type, contract inheritance, automatic rerouting or duplicated dependency records, and does not restrict valid cross-axis step-DAG patterns.
- **2026-11-01 — Q6 accepted:** each axis owns named results with immutable revisions. Result names are stable within an axis; revision IDs are unique within a result. Canonical references compose `axis_id + result_name + revision_id`. Each revision records its producing step, declared members, revision-bound consumer README and applicable verification. Consumers use the axis-level published-result registry, never step/filesystem scans; exact revision-ID syntax, member storage and publication/head mechanics remain ticket 04 decisions.
- **2026-11-01 — revision-ID direction for ticket 04:** revision IDs are computed, never manually edited. User proposed a Nix-like `r{index}:{hash}` form: a human-readable per-result sequence plus a computed hash. The exact canonical hash preimage, algorithm/encoding, index allocation and storage remain publication-storage decisions in ticket 04.
- **2026-11-01 — Q6 amendments accepted:** distinguish declared step outputs from published named results. Ordinary same-axis handoffs consume declared step outputs through explicit step-input records without publication; these records still support provenance, freshness and full step-DAG cycle checks. Publication is reserved for cross-axis consumption, managed delivery and intentional reusable/pinned checkpoints. Correct a confusing active name by republishing the verified outputs under a corrected named result and marking the old result superseded; current pickers hide superseded results by default, existing pins remain valid until explicit refresh, and followers migrate explicitly without silent rewiring. Read-only result lint combines deterministic ambiguity rules with optional explicit subagent semantic review; neither autonomously renames results.
- **2026-11-01 — revision hashing accepted as input to ticket 04:** revision IDs use `r{index}:sha256:{64-lowercase-hex}`; the decimal per-result index starts at 1 and is excluded from the hash. Hash a UTF-8 RFC 8785-canonical JSON manifest with SHA-256. The manifest binds exact input revision hashes, a required canonical method descriptor, output member paths/byte lengths/SHA-256 digests, and revision-bound README/contracts. The combined input+method+output identity deliberately extends a derivation-only Nix-style hash so nondeterministic output differences also change revision identity. Method descriptors distinguish source tree/code, command and environment; manual results use explicit `kind: manual`. Exclude timestamps, absolute machine paths and review copies; verification evidence links to the resulting revision ID without changing it. Persist full hashes, sort arrays canonically, use `/` paths, and allow truncation only for display. Exact method-descriptor serialization remains ticket 04 detail.
- **2026-11-01 — Q4 accepted:** a branch axis records `branched_from: {axis, anchor}`. The anchor defines the inclusive eligible source-step range; selected published result revisions remain ordinary dependency records rather than origin fields or automatic file copies.
- **2026-11-01 — Q7 accepted:** cross-axis consumer axes own named intake dependencies with canonical source `{axis, result}` and optional `{revision, reason}` pins. Omitted pins follow; explicit refresh changes a pin. Consuming steps reference intake names to supply full step-DAG edges, and separate intake names may select different revisions of one source result.
- **2026-11-01 — Q8 accepted:** immutable integration records connect an explicit integration step, exact resolved input result revisions and one output result revision. New upstream revisions require new integration/output revisions; following never rewrites historical integrations.
- **2026-11-01 — Q9 accepted:** workdir-root `delivery_targets` explicitly name target `{name, result {axis, result}}` with optional `{revision, reason}` pins. Unpinned targets resolve only through eligible integrated revisions; pins fix expected revisions until explicit refresh. Continuation never retargets delivery automatically. Newest steps, mtimes and arbitrary latest publications never designate delivery; publication/head selection and readiness/review rules remain tickets 04/05.

## Answer

The canonical persisted model is format **v4**, with one authoritative root DAG and explicit axis-scoped records. Workdirs, axes and steps use immutable human-readable IDs separate from display titles and paths; converted IDs remain unchanged, step identity composes `axis_id + step_id`, and every registered step has an explicit workdir-root-relative `/` path so converted root-level steps require no moves.

Branch axes record `branched_from: {axis, anchor}`; eligible declared sources include the anchor step, while actual selected result revisions remain ordinary dependencies. Ordinary axes may record acyclic `continues_from: <axis-id>` lineage without inheriting contracts, rerouting work or replacing dependency records.

Declared step outputs support ordinary same-axis handoffs without publication. Axis-level named results are published for cross-axis consumption, managed delivery and intentional reusable/pinned checkpoints. Their revisions are immutable and record producer, exact inputs, method, declared members, revision-bound README/contracts and verification links. Confusing names are corrected by republication under a corrected name plus supersession of the old result; existing pins remain valid and follower migration is explicit. Read-only deterministic and optional agent-assisted lint reports naming ambiguity without autonomous renames.

Revision IDs are `r{index}:sha256:{64-lowercase-hex}`. A per-result decimal index starts at 1; SHA-256 covers a UTF-8 RFC 8785-canonical JSON manifest binding input revision hashes, a required canonical method descriptor (`kind: manual` where applicable), output member paths/byte lengths/content hashes, and README/contracts. Timestamps, absolute machine paths and review copies are excluded; verification evidence references the revision without changing its identity.

Consumer axes declare named intakes referencing `{axis, result}`; omitted pins follow, while pins select a revision with a reason and require explicit refresh. Consuming steps reference intake names to supply full step-DAG edges. Immutable integration records bind an explicit integration step and exact input revisions to one output result revision; changed upstreams require new integration/output revisions.

Workdir-root `delivery_targets` explicitly name target results and optionally pin expected revisions with reasons. Unpinned targets resolve only eligible integrated revisions; continuation never retargets delivery automatically. Publication/head mechanics remain ticket 04, and freshness/readiness/review gates remain ticket 05, with the revision-hash algorithm already settled as input to ticket 04.
