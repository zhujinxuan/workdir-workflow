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

**Build Replayability** (可重放性):
The ability to run a Build Recipe again with the same bound inputs and required tool versions, distinct from recovering the original output bytes or verifying that the new results match.

**Manifest**:
The machine-generated seal snapshot of resolved identity, input/specification/implementation digests, output integrity, and provenance.

**Package Identity** (`pkg_id`):
The stable content address of a Package, determined by its role, schema, inputs, computation and implementation (and produced bytes when impure), independent of local paths, branch names, or prose.  
_Avoid_: Step ID, revision number, directory path

**Historical Result** (历史成果):
A full Package ID together with its exact output tree and recursively selected upstream results, including each slot name and path restriction. Package Identity alone does not establish the same historical result.

**Record ID** (记录标识, `record_id`):
A digest of [package-external recovery evidence](commands/workdir-inspect.md#establish-a-portable-v5-baseline-writes-evidence), not a field in the v5 Manifest. It covers original provenance, the exact recovery file set, and the upstream record bound to each Input Slot. It is known before Push and is distinct from `pkg_id` and file hashes; neither replica locations nor publication receipts affect it.

Recovery preserves the package-root `README.md` body and `out/README.md` byte for byte. It excludes the display H1 in the package-root `README.md`, including the file itself if Retitle created it solely for the title. Only the latest synchronized display title is retained; Retitle leaves Package IDs, Record IDs, and upstream bindings unchanged. See [一次手动推送怎样覆盖本机所有封存包？](.scratch/v5-portable-packages/issues/13-default-publication.md#answer).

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

**Publication Candidate Replica** (发布候选副本):
An independent copy eligible for receiver-side verification. A location, cache hit or upload acknowledgment alone does not establish readability.

**Publication Record** (发布记录):
An immutable, target-specific commit binding the exact Record and Package IDs to a recovery archive, upstream bindings and receiver readback evidence.

**Repair Record** (修复记录):
An immutable [repair receipt](references/original-repair.md) linking a failed original location and digest to a separately stored, receiver-verified copy on the same target. It does not replace a publication commit.

**Published** (已发布):
A [publication commit](references/portable-packages.md) exists for this record on the named target. Subsequent loss of bytes changes current recoverability, not that historical fact.

**Cache watermarks**:
The high-water mark is the local Source Blob Cache size at which reclamation is suggested. The low-water mark is the smaller size a confirmed round aims to reach, not a hard limit.

**Confirmed prune round**:
One user-authorized attempt to reclaim eligible Source bytes in a Workdirs root. Resumption continues the same authorization; it does not cover newly added content or waive protection of Current Slots and active work.

**Executor Prune Preauthorization** (执行机回收预授权):
A planning-only alternative to per-round confirmation, off by default on E14 and mini PC and valid on each machine from explicit opt-in until explicitly disabled. It covers only standard watermark-based reclamation of the local Source Blob Cache before pulling inputs or after **Handoff Complete**, with all protections and independent replica checks intact; ASUS still requires confirmation for each round. See [E14 和 mini PC 如何独立管理执行任务的 Source 缓存？](.scratch/v5-portable-packages/issues/18-executor-source-cache.md#answer).

**Dehydrated Source**:
A Source Package retaining its identity and metadata after mirror-verified removal of local output materializations.  
_Avoid_: Deleted Package, unbacked missing Source

### Delivery and narrative

**Delivery Zone**:
The Project's chronological front door for named Deliveries and their send ledgers.  
_Avoid_: Case-level publish directory, portal

**Delivery**:
A named folder permanently bound to one `Build` Package, with optional links to `Verify` evidence and an append-only ledger of actual external send events.

**Safe to Disconnect** (可断开):
A planning-only state: the executor has durably accepted the task and verified that all selected inputs are ready. SSH can be disconnected without interrupting the task; this does not mean the executor can be shut down or restarted, or that **Handoff Complete** has been reached. See [哪些证据足以放行双机接入，哪些必须中止或回退？](.scratch/v5-portable-packages/issues/10-roundtrip-acceptance.md#answer).

**Handoff Complete** (交接完成):
A planning-only state: all agreed result Packages (including any agreed `Verify` Packages) and their required dependencies have been published to RustFS and confirmed independently recoverable with ASUS-equivalent read permissions. The Agent-channel response is separate: handoff requires neither ASUS to be online nor acknowledgment of receipt, and it does not trigger shutdown. See [交接中断后怎样查证、补办并保留凭据？](.scratch/v5-portable-packages/issues/16-handoff-recovery.md#answer).

**Dispatch Record**:
A factual record of an external send. Actual send time, report time and ledger registration time are distinct; a legacy registration timestamp cannot establish send order. Recording a Dispatch never sends files and does not imply adoption.

**Pending Dispatch Report** (待入账记录):
An original report of an actual external send awaiting reconciliation with the Project’s Delivery ledger. An independently readable NAS copy is distinct from booking the event. It is not an instruction to send.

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
