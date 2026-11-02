# 04 — Decide immutable publication and editable review storage

**Type:** grilling
**Status:** resolved
**Blocked by:** 03
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [workdir axis v2 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first; it is the sole store of already-confirmed decisions. Do not reopen settled product decisions without a concrete contradiction and user approval.

HITL decision ticket: requires human-in-the-loop grilling with the user; agents may prepare evidence but the user settles the choices.

Blocked by [03 — Decide canonical identities and persisted axis relationships](03-persisted-model.md): the storage format depends on the settled identity and revision model; unblocked when it is resolved.

## Question

How are published results and human-review copies stored, versioned and linked so publication bytes stay immutable while reviews remain freely editable? Concretely:

- storage layout for immutable member files and the README/contract of a publication;
- revision identity and explicit publication/head selection mechanics;
- stage-to-published visibility: how work-in-progress becomes a visible publication;
- copying only selected files into a publication versus publishing direct versioned outputs;
- detection of content mutation (how a changed published or review file is noticed);
- linkage between verification evidence and the environment/code that produced it;
- how independent editable review copies relate to their source publication: baseline/source provenance, explicit stable saved-file intake when the user indicates readiness, advanced source reconciliation, and required review checkpoints.

Choose the concrete format and storage approach here without writing the specification text for it.

## Agreed inputs (settled, do not reopen)

- Two separate directories are required: authoritative publication and copied human-review files, because MS Office locks opened files and users edit/comment for later agent absorption. Review copies are independent bytes — never hardlinks to publication.
- Published revision bytes and consumer contracts are preserved immutably; an absorbed review leads to a new revision; the old publication never changes.
- Review intake is explicit when the user indicates readiness: capture saved bytes, respect locks, retain review provenance, reconcile the original baseline against current work, resolve conflicts/comments rather than mechanically accepting everything.
- Every published result requires a name, declared member files, a consumer README and applicable verification; formal schema files/models are optional when useful — no universal schema system or mandatory schema per extension.
- Consumer-facing contracts are version-bound to result revisions.
- Human review is a binding acceptance checkpoint; agents publish and integrate within authorized tasks by default.
- Doctor never executes arbitrary code.

## Unresolved decisions (this ticket)

- Concrete directory/storage format for publication and review trees.
- Revision identity scheme and how "head"/current publication is explicitly selected.
- Stage-versus-published visibility rules and the selected-file-copy versus direct-versioned-outputs choice.
- Content-mutation detection mechanism.
- Exact linkage format between a verification record and its environment/code version.
- Storage treatment of review provenance, intake snapshots and reconciliation state.

## Not asked here

Whether publication requires a ZIP/archive/external release (settled: no inherent requirement), or whether reviews may be hardlinks (settled: never).

## Comments

- **2026-11-01 — Q1 accepted:** authoritative publications use self-contained revision directories at `publications/<axis>/<result>/revisions/<revision>/`, containing the exact RFC 8785 `manifest.json` preimage, declared `members/`, revision-bound `README.md` and optional `contracts/`. Revisions own ordinary file copies; there is no content-addressed blob store or direct registry into step outputs. Result names are path-safe; Windows directory tokens encode canonical `r1:sha256:<hash>` as `r1-sha256-<hash>` without changing the canonical revision ID.
- **2026-11-01 — Q2 accepted:** publication copies only selected declared members into private staging, adds README/contracts, method and manifest, and runs applicable verification against the staged bytes. Only registration in root metadata makes the complete revision a visible publication; unregistered staging is never a publication. Direct generation into visible revision directories and in-place publication of working outputs are rejected. Crash/lock ordering remains ticket 06.
- **2026-11-01 — Q3 accepted:** each result registry has an explicit mutable `current_revision`. Successful publication advances it to the new revision by default; explicit selection can choose another existing revision. Followers resolve this pointer, pins remain fixed, and managed delivery still requires eligible integration rather than inferring delivery from `current_revision`.
- **2026-11-01 — Q4 accepted:** durable independent review instances live at `reviews/<axis>/<result>/<review-id>/`, with exact source-revision provenance, editable `live/` bytes, immutable numbered `intakes/` saved-byte snapshots, and reconciliation state. Multiple reviews may exist for one source revision; intake never overwrites live files, and review bytes/state are outside the publication revision hash.
- **2026-11-01 — Q5 accepted:** doctor recomputes the manifest identity and declared member/README/contracts lengths and SHA-256 digests; mismatch, missing and unexpected files are publication-integrity findings. Review creation and intake record hashes, while later live-review differences are expected edits rather than publication corruption. Readiness consequences remain ticket 05.
- **2026-11-01 — Q6 accepted:** a successful publication always allocates the per-result `max(index) + 1`; indices are never reused after reselection or removal attempts. Identical manifest hashes may occur under different indices as distinct revision events with distinct verification/review linkage. The index remains excluded from the canonical hash preimage.
- **2026-11-01 — Q7 accepted:** the canonical method descriptor is a closed discriminated JSON object. `kind: command` carries `code`, ordered argv `command`, and `environment`; code is either VCS `{repo, commit, tree}` plus hashed overlays/deletions for a dirty tree or a canonical file list for non-VCS code. Environment names runtime/platform and dependency-lock hash where applicable. `kind: manual` has no invented code, command or environment. Timestamps and absolute machine paths are excluded.
- **2026-11-01 — Q8 accepted:** immutable verification records live under the revision's `verification/`, staged before registration but excluded from the revision manifest/hash. Each names full `revision_id` and producer manifest hash, references rather than duplicates producer code/environment, and supplies verifier code/command/environment plus evidence-file hashes. Evidence semantics and freshness rules remain ticket 05.
- **2026-11-01 — Q9 accepted:** each review declares selected source members and copies only those paths to `live/`. User-ready intake respects sharing/Office locks, captures corresponding saved live files into a new immutable numbered intake, and verifies source hashes before and after copying. A lock or mid-capture change aborts intake without overwriting live files or creating a usable snapshot.
- **2026-11-01 — Q10 accepted:** each immutable intake has separate mutable reconciliation state (`pending`, `in-progress` or `resolved`), original source revision and current working baseline, explicit comment/conflict dispositions, and references to changed working sources or resulting publications. Resolving one intake does not resolve later intakes; delivery enforcement remains ticket 05.
- **2026-11-01 — Q11 accepted:** result names use lowercase ASCII slugs. Review IDs are per-result `review-<decimal>` and intake directories per-review `<decimal>`, allocated monotonically without reuse. Member paths are relative UTF-8 NFC with `/` separators; absolute paths, parent traversal, Windows device names, trailing dots/spaces, empty segments and case-insensitive collisions are rejected. Canonical arrays sort by relative path; argv order remains significant.
- **2026-11-01 — Q12 accepted:** at registration, the root revision registry stores path, length and SHA-256 for each verification record; evidence-file hashes in that record bind payloads transitively. Doctor checks both levels and reports missing/unexpected evidence files. Verification remains excluded from revision identity.
- **2026-11-01 — Q13 accepted:** visible revisions and intakes use managed immutability plus cryptographic detection, not ACLs or read-only attributes. CLI/workflow operations never modify them, outside edits are reported without automatic repair, and regenerated outputs become new revisions.
- **2026-11-01 — Q14 accepted:** visible publication revisions and immutable review intakes have no managed deletion or garbage collection. Current selection and supersession change interpretation, not history; existing pins and review provenance remain intact. Only unregistered staging/orphan cleanup is deferred to ticket 06.
- **2026-11-01 — Q15 accepted:** the root review registry stores each review's exact source revision/selected members and path, length and SHA-256 for every immutable intake record; intake records bind snapshot bytes transitively. Live bytes and mutable reconciliation state are excluded. Doctor distinguishes expected live/reconciliation changes from provenance/snapshot corruption.

## Answer

Authoritative publications are self-contained ordinary-copy directories at `publications/<axis>/<result>/revisions/<revision>/`, containing the exact RFC 8785 `manifest.json` preimage, declared `members/`, revision-bound `README.md`, optional `contracts/`, and `verification/`. Result names are lowercase ASCII slugs; member paths use portable relative UTF-8 NFC `/` paths and reject traversal, Windows-invalid forms and case-insensitive collisions. Canonical revision IDs remain `r{index}:sha256:{64-lowercase-hex}`; only their directory tokens replace colons with hyphens. Publication always allocates `max(index) + 1`, never reuses an index, and permits identical hashes under distinct indices without changing the settled hash preimage or algorithm.

Publication copies only selected declared members into private staging, adds the canonical method descriptor, README/contracts and manifest, and runs applicable verification against staged bytes. Root registration alone makes a complete revision visible and advances the result's explicit `current_revision` by default. Explicit selection can choose another existing revision; followers resolve the pointer, pins stay fixed, and managed delivery remains integration-gated. Direct generation into visible directories and in-place publication of working outputs are rejected.

The closed method descriptor is `kind: command` or `kind: manual`. Command methods bind VCS commit/tree plus hashed dirty overlays/deletions, or a canonical non-VCS code file list; ordered argv; and runtime/platform/dependency-lock environment where applicable. Manual methods invent no code, command or environment. Verification records reference the full revision ID and producer manifest hash rather than duplicating producer facts, and add verifier code/command/environment plus evidence-file hashes. They are staged before registration but excluded from revision identity; the root registry stores their path, length and SHA-256 so doctor can check records and referenced evidence without changing revision hashes.

Independent review instances live at `reviews/<axis>/<result>/review-<n>/`. Each declares selected source members and exact source-revision provenance, keeps an editable independent `live/` copy, and captures user-ready saved bytes into immutable monotonically numbered intakes. Intake respects Office/sharing locks and verifies source hashes before and after copying; locks or mid-capture changes abort without overwriting live bytes or creating a usable snapshot. Each intake has independent mutable reconciliation state and explicit comment/conflict dispositions linked to working changes or resulting publications; later intakes are not silently resolved. The root review registry anchors source provenance and intake-record hashes, while live bytes and reconciliation state remain intentionally mutable.

Visible revisions and intake snapshots use managed immutability plus cryptographic detection, not ACLs or read-only attributes, and have no managed deletion or garbage collection. Doctor checks canonical manifest identity, declared member/README/contracts bytes, verification records/evidence, and review provenance/intake snapshots; missing, unexpected or changed immutable bytes are integrity findings, while live-review edits are expected. No automatic repair occurs. Freshness/readiness consequences remain ticket 05, and lock/crash/visibility ordering remains ticket 06.

