# Workdir package workflow — v5 glossary

Cases produce immutable Store Packages; Projects organize what people see, use as a baseline, and send. For instructions see [SKILL.md](SKILL.md); for archival vocabulary see the [frozen glossary](references/v4-frozen-glossary.md).

## Language

### Production and storage

**Workdirs root**:
The branch-independent top-level directory containing Projects and the local Source Blob Cache.

**Project**:
A named engineering engagement grouping related Cases alongside a Delivery Zone and Project Registry.  
_Avoid_: Repo, workspace, root

**Case**:
A dated, self-contained production directory within one Project, containing its own Drafts and Store.  
_Avoid_: Workdir, analysis line

**Self-contained Case**:
A Case whose Store contains its full transitive Package dependencies, retaining the identity of any Source whose bytes are recoverable from verified mirrors.

**Archive root**:
A retired location holding historical workflow trees for inspection only.

**Package** (Store Package):
An immutable, content-addressed unit of input, computation, or review evidence within a Case Store.  
_Avoid_: Step, revision, publication, result

**Package Role**:
`Source` is ingested external data; `Build` is computed engineering output, including a one-hop recipient-tailored bundle; `Verify` is terminal review evidence attached to upstream Packages and cannot be a compute input.  
_Avoid_: Step type, deliverable kind, verification certificate

**Recipe**:
The compute-determining specification, configuration, and optional inline scripts that define how a Package is produced, separate from display prose and audit evidence.  
_Avoid_: Step script, command method

**Manifest**:
The machine-generated seal snapshot of resolved identity, input/specification/implementation digests, output integrity, and provenance.

**Package Identity** (`pkg_id`):
The stable content address of a Package, determined by its role, schema, inputs, computation and implementation (and produced bytes when impure), independent of local paths, branch names, or prose.  
_Avoid_: Step ID, revision number, directory path

**Hosted Mode**:
A Recipe that invokes an ordered list of declared external CLI commands without inline scripts.

**Scripted Mode**:
A Recipe whose compute logic is inline code executed against a declared tool runtime.

**Input Slot**:
A named, immutable reference to an upstream Package by full Package ID, optionally narrowing its outputs to a relative path.

**Draft**:
A mutable, single-use workspace for authoring and iterating a Recipe before Seal.  
_Avoid_: In-progress step, editable Package

**Seal**:
The irreversible transition from a Draft to an immutable Package, retiring the Draft on success.  
_Avoid_: Publish, commit, mark done

**Run Witness**:
A CLI-recorded receipt tying an active Draft's outputs to its executed Recipe and clean runtime so Seal can reuse that execution when it still matches.  
_Avoid_: Manually approved output, assumed replay

**Self-Check** (`doCheck`):
An optional mechanical pre-Seal assertion over produced outputs, outside Package Identity and separate from human review evidence.  
_Avoid_: Verify Package, verification certificate

**Purity Assumption**:
A per-Package classification (`pure`, `assumed-pure`, or `impure`) of external computation; impure Packages depend on actual produced bytes rather than an input-only cache identity.

**Required Environment Declaration**:
The names of required host-provided secrets or API keys, never their values or hashes.

**Draft Seeding**:
A fresh Draft based on an existing Package's Recipe and Self-Check but not its README or outputs. Normally links the trials with non-data `revised_from`; detaching treats the Recipe as an independent template.

**Closure Copy**:
Verbatim reuse of a Package and its entire transitive Input Slot closure in a different Case Store, preserving Package IDs and excluding non-data trial ancestry.  
_Avoid_: Intake, import edge, re-ingesting a Build as Source

**Shallow Lineage**:
The recommendation to keep compute depth at four `Build` hops or fewer; `Source` starts at zero and terminal `Verify` adds no hop.

**Source Blob Cache**:
A machine-local, content-addressed pool of read-only Source bytes shared across Cases and backed by configured mirrors.

**Blob Location**:
A candidate place to retrieve a Source file’s exact bytes. It neither identifies the blob nor verifies that the bytes are currently retrievable, and it is not evidence of independent redundancy.

**Cache watermarks**:
The high-water mark is the local Source Blob Cache size at which reclamation is suggested. The low-water mark is the smaller size a confirmed round aims to reach, not a hard limit.

**Confirmed prune round**:
One user-authorized attempt to reclaim eligible Source bytes in a Workdirs root. Resumption continues the same authorization; it does not cover newly added content or waive protection of Current Slots and active work.

**Dehydrated Source**:
A Source Package retaining its identity and metadata after mirror-verified removal of local output materializations.  
_Avoid_: Deleted Package, unbacked missing Source

### Delivery and narrative

**Delivery Zone**:
The Project's chronological front door for named Deliveries and their send ledgers.  
_Avoid_: Case-level publish directory, portal

**Delivery**:
A named folder permanently bound to one `Build` Package, with optional links to `Verify` evidence and an append-only ledger of actual external send events.

**Dispatch Record**:
A factual record of an external send: channel, recipient, operator, timestamp, optional note, and optional Outbound Bundle digest. It is not a decision or adoption milestone.

**Do-not-send**:
An explicit, irreversible decision not to dispatch a Delivery that has never been sent.

**Outbound Bundle**:
A prunable archive of dereferenced Delivery bytes prepared for external transmission; the Store retains the canonical files.

**Link**:
A filesystem pointer in the Delivery Zone or a Current Slot to a Package's outputs, distinct from the portable recorded target.

**Repair Links**:
Explicit recovery of missing or stale Links from their portable targets after verifying Package Identity, without replacing ordinary files or directories.

**Project Registry**:
User-directed Project context: timeline narrative and named Current Slots, not a place to stash raw inputs or infer decisions.  
_Avoid_: Narrative Registry, asset dump, agent changelog

**Current Slot**:
A named, replaceable pointer and brief rationale for one authoritative `Build` or official `Source` Package.

**Baseline Bundle**:
A `Build` whose named inputs form one authoritative baseline. Its manifest identifies members that can remain internal or may also have been dispatched. A Current Slot may point to the Bundle as a single Package.

**Retitle**:
A hash-neutral display-title change across a Project's copies of one Package, or to a single Delivery.

**Viewer**:
An on-demand, foreground, read-only local HTTP interface for Project timeline, lineage, inspection, and artifact previews.  
_Avoid_: Daemon, writer, event store

**Doctor**:
A read-only health inspection of Store identity and closure, Drafts, and (at Project scope) delivery and registry Links.

**Drift**:
A discrepancy between recorded v5 state and observed files or Links, distinct from intentional, mirror-backed Source dehydration.

### Governance

**Permanent Freeze Invariant**:
Every new major format leaves all older-major trees permanently read-only; ongoing analysis starts in a new Case by explicitly re-ingesting selected authoritative inputs.  
_Avoid_: Backward-compatible writes, migration tool, format converter

## Guardrails

- Author in an active Draft and use `wpkg` for managed changes. Keep sealed Store content and retired Drafts untouched; title changes go through Retitle.
- Bind accepted upstream inputs by Package ID, not by rejected trial ancestry. Keep Verify terminal and report evidence, not invented verdicts.
- Change the Project narrative or authoritative pointers only on user direction. Leave all frozen trees untouched; there is no migration or conversion path.
