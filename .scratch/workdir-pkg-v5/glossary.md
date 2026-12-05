# Workdir package workflow v5 — effort glossary

> **Status:** Effort-level staging glossary for `workdir-pkg-v5` (updated inline during grilling tickets `03`–`08`). It is NOT active repo documentation yet; it merges into [CONTEXT.md](../../CONTEXT.md) only after the v5 specification is implemented.

## Language

### Production & Storage

**Project**:
A top-level engineering engagement directory under the workdirs root (e.g., `kangping`, `dingyuan`) that groups related analysis cases alongside a shared Delivery Zone and Narrative Registry.
_Avoid_: Repo, workspace, root

**Case**:
A dated, self-contained production directory (`<project>/<YYYY-MM-DD-case>/`) holding only its own Draft workspace and immutable Store. All internal/external communication, `wpkg` CLI commands, schemas, and Viewer UI standardize on `Case`; `workdir` is retained solely as the workspace root folder name (`workdirs/`) and the skill trigger keyword (`workdir-workflow`).
_Avoid_: Workdir (in v5 schema/CLI/UI), analysis line

**Package** (Store Package):
The single immutable, content-addressed unit stored inside a Case (`<case>/store/`), uniquely identified by its schema, inputs, Recipe spec, and implementation.
_Avoid_: Step, revision, publication, result

**Package Role**:
The functional category of a Store Package — `Source` (external raw inputs), `Build` (computed engineering outputs or 1-hop recipient-tailored expanded bundles), or `Verify` (strictly terminal-leaf human-eyeball visual evidence, QA checks, or multi-scheme comparison reports attached to one or more `Source`/`Build` packages without altering their identity, feeding downstream `Build`s, or acting as a mandatory truth stamp).
_Avoid_: Step type, deliverable kind, check-only step, verification certificate

**Recipe**:
The pure compute-determining authoring source (`spec.yaml`, plus optional multi-file `config/` and optional inline `scripts/`) that defines how a Package is produced, strictly free of non-compute display or audit metadata.
_Avoid_: Step script, command method, pipeline config

**Manifest**:
The machine-generated, self-contained seal snapshot (`manifest.json`) inside a Store Package that captures its resolved Package Identity, derived three-way sub-hashes, non-compute provenance metadata, output integrity receipts, and optional self-describing extensions.
_Avoid_: Hand-edited metadata, DAG index

**Package Identity**:
The immutable content-addressed identifier (`pkg_id`) derived purely from a Package's canonical identity record (schema, role, inputs, parameters/config tree, and resolved implementation), independent of host paths, timestamps, git branches, or prose notes.
_Avoid_: Step ID, revision number, directory path

**Hosted Mode**:
A Recipe implementation mode that invokes one or more ordered standard CLI commands against a clean external tool runtime via declarative placeholders, with zero inline scripts.
_Avoid_: Shell wrapper, glue script

**Scripted Mode**:
A Recipe implementation mode that executes custom inline code (`scripts/`, content-hashed as a tree) against a clean pinned tool or system runtime when loops, branching, dynamic configuration rendering, or custom logic are required.
_Avoid_: Ad-hoc script, untracked helper

**Input Slot**:
A named dependency binding in a Recipe's `inputs` pointing to an upstream Store Package by `pkg_id` (whole package or optional relative subpath), transitively pinning its immutable contents without per-file hash boilerplate.
_Avoid_: Imported file list, typed_input fingerprint, hardcoded PINNED hash

**Draft**:
A mutable, single-use workspace (`<case>/drafts/`) where a Recipe is authored and iterated until it succeeds, auto-seals into the Store, and permanently retires.
_Avoid_: In-progress step, open branch, editable package

**Seal**:
The irreversible one-way transition that validates a Draft, writes its immutable Package into `<case>/store/`, and retires the Draft permanently.
_Avoid_: Publish, commit, mark done, freeze-step

**Run Witness**:
A CLI-recorded execution receipt inside an active Draft proving its outputs were produced cleanly by the declared Recipe against clean external repositories, allowing `Seal` to skip redundant re-execution when nothing has changed since the run.
_Avoid_: Manual run cache, `--trust-out` escape hatch, unwitnessed build

**Self-Check** (`doCheck`):
An optional mechanical pre-seal assertion gate (`check.py`) that validates computed outputs before a Draft can seal into the Store without participating in `Package Identity`, keeping compute identity separate from assertion edits and distinct from downstream human-facing `Verify` packages.
_Avoid_: Verification certificate, mandatory check gate, `Verify` package

**Purity Assumption** (`pure` / `assumed-pure` / `impure`):
A per-package declaration of whether external software invoked by a Recipe is treated as deterministic (`pure` / `assumed-pure`) or non-deterministic/stateful (`impure`), governing Store cache-hit eligibility and whether produced outputs participate in `Package Identity`.
_Avoid_: Global purity policy, silent system dependency, unverified hermeticity

**Required Environment Declaration** (`impl.env_required`):
A names-only list in a Recipe's implementation declaring host-provided secrets or API keys (e.g., `TIANDITU_API_KEY`) checked non-empty before execution without ever storing secret values or secret hashes inside Store files.
_Avoid_: Inline API keys in `spec.yaml`/`manifest.json`, using env vars for non-secret compute parameters

**Draft Seeding** (`--from` / `--detach`):
Starting a new Draft by copying an existing Package's Recipe and `check.py` (excluding `README.md`, pulling missing upstream closures cross-Case when needed); records a non-data `revised_from` clustering hint by default for iterative retries, or omits it via `--detach` when borrowing a Recipe as a template for an independent new branch so visualization does not fold the two into one trial cluster.
_Avoid_: Reopening a Draft, chaining revisions as data inputs, cloning `README.md`

**Closure Copy**:
The strict verbatim mechanism for cross-Case (or cross-Project) reuse that copies a target Package together with its complete transitive `inputs` dependency closure byte-for-byte into the consuming Case's Store — preserving identical package identities (never flattening to `Source`) and excluding non-data `revised_from` trial siblings.
_Avoid_: Intake, cross-workdir import edge, symlink across cases

**Shallow Lineage**:
The non-blocking recommended compute-depth bound (`<= 4` `Build` hops: `Source = 0`, `Build = 1 + max(input depths)`, `Verify` adds `0` hops as a terminal leaf) achieved by referencing upstream Packages directly rather than chaining long linear step histories.
_Avoid_: Step chain, axis continuation, deep DAG

**Source Blob Cache**:
The machine-local content-addressed file pool (`<workdirs-root>/.wpkg-blobs/sha256/`, default `10 GB` LRU, read-only `+R`/`0444`) deduplicated across Cases via NTFS Hardlinks in `Source` `out/` trees and backed by configured mirrors (`rustfs` mount and Volume-UUID removable HDDs).
_Avoid_: Per-Case raw file duplication, hardcoded drive-letter mirror paths

**Dehydrated Source**:
A `Source` Package whose local `out/` Hardlinks have been safely unlinked by `wpkg blob prune` only after verifying every file's `sha256` exists on at least one mirror, keeping `manifest.json`, `spec.yaml`, and `README.md` intact for transparent on-demand `wpkg blob pull`.
_Avoid_: Deleted package, broken `Source` without mirror backup

### Delivery & Narrative

**Delivery Zone**:
The human-facing project front door (`<project>/deliveries/`) organized chronologically, exposing named Delivery folders with Links into Case Stores alongside each Delivery's send ledger.
_Avoid_: Deliveries-per-case, publish directory, portal

**Delivery**:
A named chronological folder inside the Delivery Zone permanently bound to one immutable `Build` Package (`deliverable/`), zero or more appendable attached `Verify` Packages (`verification/`), and an append-only ledger (`delivery.yaml`) of external send events.
_Avoid_: Single-send duplicate folder, mutable release folder

**Dispatch Record**:
A strictly factual, append-only ledger entry inside a Delivery recording one external human send event (channel, recipient, operator, timestamp, optional note, and optional Outbound Bundle digest) without inferring adoption or project milestones.
_Avoid_: Delivery target readiness, milestone sign-off, scheme adoption flag

**Outbound Bundle**:
An on-demand, fully dereferenced archive (`.zip`/`.7z`) or directory exported from a Delivery for external transmission, named with the target Package's short hash suffix and logged by full digest in the Dispatch Record while remaining safely prunable because canonical files stay in the Store.
_Avoid_: Store-side duplicate ZIP, raw symlink archive, unprunable cache

**Repair Links**:
The explicit, idempotent recovery operation that regenerates missing or stale Delivery Zone and Current Slot Links from their portable relative metadata targets after verifying target Package Identity, while hard-refusing to overwrite any real non-link file or directory.
_Avoid_: Auto-fixing inside `doctor`, destructive link reset

**Project Registry**:
The low-frequency, strictly user-dictated project context (`<project>/registry/`, holding strictly `timeline.md` and `current/` named baseline slots; free-form `registry/assets/` is retired in favor of official `Source` Packages linked through `current/`) overlaid read-only with the Delivery Zone in visualization.
_Avoid_: Raw-input dump, `registry/assets/` unhashed shelf, agent-managed changelog, auto-inferred project state, Narrative Registry

**Current Slot**:
A named single-pointer subdirectory under `<project>/registry/current/` pairing lightweight slot metadata (`slot.yaml`) and a live Link (`out/`) to exactly one authoritative Store Package (`Build` baseline or authoritative official `Source` Package) with a brief one-line note (multi-discipline baselines compose into a normal multi-input `Build` package first); updating a slot atomically supersedes its prior pointer.
_Avoid_: Pin, anonymous bookmark, rejected flag, multi-package slot array

**Viewer**:
The on-demand, ephemeral, strictly read-only local HTTP visualization interface (`wpkg project view`) presenting Layout A (collapsible Project Timeline + Star-Map + Inspector Drawer) and 3-tier non-blocking file previews with zero daemon, zero SQLite, and zero disk writes.
_Avoid_: Always-on background daemon, server-side metadata mutation, `file://` static-only dump

**Retitle**:
The hash-neutral project-wide display-title update (`wpkg project retitle`) modifying unhashed `README.md` H1 across all Case copies of a `pkg_id` within a Project (or `delivery.yaml` `title:` for a Delivery) without altering `pkg_id` or links.
_Avoid_: Per-Case diverging titles, mutating `slug` or `store/` directory names

**Doctor**:
The strictly read-only integrity check over v5 Store closures, `deliveries/` and `registry/current/` links, `<= 4` shallow-lineage depth advisories, and orphaned active `drafts/`; never mutates disk (`repair-links` is a separate explicit operation).
_Avoid_: Auto-fixer, v4 migration checker

### Governance

**Permanent Freeze Invariant**:
The standing rule that every new major `workdir-workflow` format version permanently freezes all prior-version workdirs read-only, prohibiting any automated `migrate` or `convert` command in favor of explicit agent re-ingestion.
_Avoid_: Backward-compatible writes, migration tool, format converter

---

## Pending terms (to crystallize in upcoming tickets)

*(None — all effort-level terms have crystallized through tickets `01`–`11` and are ready for post-implementation merge into `CONTEXT.md`.)*

---

## Post-implementation merge & retirement plan (vs. repo `CONTEXT.md`)

When `workdir-pkg-v5` is implemented, [CONTEXT.md](../../CONTEXT.md) should be restructured so the active mental model reflects Store Packages cleanly without mixing v4 and v5 concepts:

| Disposition | Current `CONTEXT.md` sections / terms | Action at v5 implementation |
|---|---|---|
| **Keep & evolve into v5** | `workdirs root`, `project`, `self-contained`, `archive root`, `drift`, `doctor`, `Frontend retirement` (local read-only visualization stance), `skill:` tag (if retained on case/spec) | Merge new v5 `## Language` from this file; adopt `wpkg` 4-group CLI (`project`/`case`/`pkg`/`blob`) + `Source Blob Cache`; retain `workdir` solely as `workdirs/` root name and `workdir-workflow` skill trigger keyword; update `self-contained` to Case-scoped Closure Copy + mirror-backed `Source` dehydration; update `doctor` to Store/Link/dehydration integrity checks; evolve `Frontend retirement` into v5's ephemeral read-only local HTTP Viewer (`ADR-0010`). |
| **Demote to frozen v1–v4 reference** (`references/v4-frozen-glossary.md`) | **Filesystem & status:** `workdir`, `step`, `workdir-dag.yaml`, `axis`, `step path`, `README.md` (step), `step status`, `workdir status`, `mainline`<br>**v3/v4 deliverables & handoffs:** `deliverable`, `terminal output`, `cut edge`, `batch`, `provenance edge`, `environment block`, `format v4`, `declared output`, `typed input`, `input fingerprint`, `command method`, `checks contract`, `verification record`, `intake`, `intake input`, `branch origin`, `continuation lineage`, `integration`, `unintegrated / stale`, `delivery target`, `delivery record`<br>**v4 concurrency:** `workdir.lock`, `lock lease`, `quarantine`, `recover`, `non-commit` (unless v5 explicitly reuses a lock protocol) | Remove from active `CONTEXT.md` so agents writing v5 Cases never confuse `step`/`axis`/`intake`/`integration` with `Package`/`Draft`/`Delivery Zone`. Move verbatim into a read-only `references/v4-frozen-glossary.md` so agents reading frozen historical v1–v4 workdirs still decode them accurately. |
| **Delete permanently** | `old-writer island`, `conversion journal`, active `workdir convert` migration statements, and v4-specific `Avoid` bullets (`Hand-editing workdir-dag.yaml`, `workdir import`, `tasks.yaml`, etc. — or move historical notes to `v4-frozen-glossary.md`) | Delete all `convert` / migration-path framing under the **Permanent Freeze Invariant**; replace `## Avoid` with v5 guardrails (never mutate `store/`, never reopen a retired Draft, never chain revisions onto rejected siblings, never auto-write `registry/timeline.md`, never build `migrate`/`convert`). |
