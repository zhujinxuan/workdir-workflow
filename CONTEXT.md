# CONTEXT.md — workdir-workflow glossary

Single source of truth for domain vocabulary. Use these terms as defined; don't drift to synonyms.

## Filesystem model

| Term | Definition |
|------|------------|
| **workdir** | A dated case directory `{root}/{YYYY-MM-DD}-{case-name}/` holding `workdir-dag.yaml` + step directories. Reusable: one workdir may host several unrelated analysis lines over its lifetime. |
| **step** | A numbered directory `step-NN-name/` inside a workdir. **NN is creation order, never dataflow order.** Speculative branches are just later-numbered steps whose inputs point backwards. Append-only: never renumber, never delete — mark status instead. |
| **workdir-dag.yaml** | The machine-managed dependency graph + step statuses at workdir root. **Agents never hand-edit it — all mutations go through the `workdir` CLI.** Humans may hand-edit as a recovery path. |
| **axis** (v4) | A named analysis line inside one workdir DAG: stable lowercase-slug id, declared purpose, physical `axis-N-<id>` folder at the workdir root (a converted main axis references root-level steps through their registered paths instead). Axis-scoped CLI mutations never default to `main` — pass `--axis` at the workdir root. |
| **step path** (v4) | Every registered step carries one explicit workdir-root-relative `path` independent of its id; cwd scope inference resolves through registered paths, and ambiguous or unregistered selections refuse. |
| **README.md** (step) | The only step file agents edit by hand: Inputs / Outputs / Timeline. Prose for humans; the CLI never parses Timeline. |

## Status & lifecycle

| Term | Definition |
|------|------------|
| **step status** | `pending \| in-progress \| done \| failed \| abandoned`. Explicit, CLI-set. Plus `superseded_by` pointing at a replacement step (a supersession edge in derived views). |
| **workdir status** | **Derived, never declared** (except `archived`): `active` = any step in-progress or a step `updated` date within the active window (default 7 days); `dormant` = otherwise; `archived` = the only explicit flag. Reused workdirs flip back to active on their own. |
| **mainline** | **Does not exist as a declared concept.** A workdir is a forest of analysis lines; the graph renders status, not topology judgements. Dead ends show via `abandoned`, results via badges. Under format v4 this is superseded on the root: the `main` axis is a purpose/delivery-story container, not a topology judgment (the statement above still holds for v3 roots). |

## Deliverables

| Term | Definition |
|------|------------|
| **deliverable** | Any file under a step's `outputs/` (data), `plots/` (visual), or `publish/` (human-facing report). Kind is classified by directory prefix — no per-file metadata. |
| **terminal output** | An output consumed by no other step's inputs (derived from graph math). Terminal outputs + `publish/` artifacts form the v3-era "what shipped" view — under format v4 the what-shipped story is the explicit delivery targets and their immutable delivery records (ADR-0006). |
| **cut edge** | An input annotated `(copied)` — data was copied, not referenced. Flagged as a cut edge in derived views. Under v3 the annotation applies to non-workdir absolute sources only; cross-workdir copies became `imported_from` edges. |
| **batch** | A derived mtime cluster of deliverables: sorted newest-first, a >2h gap between consecutive mtimes starts a new batch (batch 0 = newest). **Never stored** — `assignBatches` in `src/core/derive.ts` recomputes it from stated entries (retained derivation seam, ADR-0005). |

## Frontend retirement (ticket 12 — ADR-0005)

The live frontend/server (`workdir-index serve`, port 12721) is **retired**: browser assets/routes, deliverable feeds, SSE/events, touch ingestion, file-serving/teleport/open actions, server metadata mutations, the `serve` entry and CLI touch notifications are all removed. The CLI plus the filesystem is the only management and read path; every management/doctor/delivery operation works with no listening service. Retained scanning (`src/core/scanner.ts`), derivation and output-classification seams (`src/core/derive.ts`) stay available to a future generated-HTML overview — no replacement live frontend exists.

| Term | Definition |
|------|------------|
| **retirement limits** | External consumers, bookmarks, other machines and uninspected startup mechanisms were never provable absent — the cutover is deliberately **breaking**, not proven consumer-free. Only actually discovered running/startup instances were addressed (none were found at cutover). |
| **event archive** | `data/events.db` is untouched archived liveness/activity history. The runtime reader, the ~90-day pruning and the touch ingestion stopped with the server; nothing imports events into v4 provenance or readiness, and they are never authoritative workflow evidence. |
| **drift** | A workdir-dag.yaml that fails to parse or contradicts the disk. Surfaced by the CLI (`status`) and derived views as drift notes — never silently dropped, never fatal. **v4 boundary:** on a v4 root, *parseable-but-contradicting* state surfaces as notes (non-fatal); state the strict v4 parser cannot read at all is **corrupt workflow state**, and every v4 command (including `status`/`doctor`) refuses it with exit 4 — diagnosis cannot trust state it cannot parse. |
| **`skill:` tag** | CLI-owned provenance tag namespace (`--skill <name>` unions `skill:<name>` into workdir tags). Human tags are unprefixed. |

## v3 terms (workdir restructure — ADR-0004; live since the 2026-09 cutover)

| Term | Definition |
|------|------------|
| **workdirs root** | The single branch-independent directory holding all workdirs: `~/workspace/workdirs/{project}/{YYYY-MM-DD}-{case-name}/`. Replaces per-worktree `temp/` for analysis work. |
| **project** | The stable grouping entity under the workdirs root (`kangping`, `daan`, `songyuan`, `_misc`, …). A first-class dag field: `--project` at `workdir new` both places the workdir (`<workdirs root>/<project>/`) and stamps the field; `workdir adopt` stamps it for a physically-moved workdir. Placement, not metadata. |
| **self-contained** | The v3 workdir contract: never reference another workdir's files; upstream data enters as a physical copy with a provenance edge. Cross-workdir `inputs` are deprecated under v3. |
| **provenance edge** | A step-level `imported_from:` dag entry written by `workdir import`: source workdir, source step, path within that step, copied-at, optional note. Lives on the step that received the copy (normally step-00). `(copied)` survives only for non-workdir absolute sources. |
| **environment block** | Per-step `environment:` dag record of the tool checkout a step ran under: repo, branch, commit, dirty, uv.lock sha, tools, captured-at. Record-only, never enforced. `source:` = `captured` (CLI observed the checkout at `new-step` time) / `assumed` (adopt stamping, ≤7-day workdir) / `unknown` (adopt stamping, older); absent = never captured. |
| **archive root** | A retired worktree `temp/` tree kept registered in `workdir.config.json` in read-only posture — browseable, never written to; the CLI refuses mutations under one without `--branch-coupled`. |

## v4 terms (axis workflow — conversion)

| Term | Definition |
|------|------------|
| **format v4** | One authoritative root DAG in the axis layout: `version: 4`, an `axes` array, steps carrying explicit workdir-root-relative `path` fields; the converted primary axis id is `main`. Converted values are verbatim (ids, paths, statuses, io strings, supersession, environment, provenance). Written only by `workdir convert`; legacy writers refuse it with an upgrade instruction. |
| **old-writer island** | The retained legacy-only commands `new-step`, `step-status`, `supersede`, `io`, `adopt`: they serve un-converted v1/v2/v3 archives and refuse a v4 root with the upgrade instruction — never emitting v3 against v4. Not a migration path: `workdir convert` is the only migration entry point (ADR-0008), and `migrate` no longer exists. |
| **axis** | A purpose container with a stable slug id independent of paths (v4 roots only) — purpose/delivery-story grouping, not a directory. The converted axis `main` maps onto the workdir root (`path: .`). |
| **conversion journal** | Retained evidence dir `workdir-convert-journal/`: source snapshot + v4 candidate + invariant report. Historical evidence of the one-time conversion — never a runtime compatibility file, never read or consulted at runtime (its resume/finalize path is `workdir convert` alone; `recover` never lists or inspects it). |
| **declared output** (v4) | A named bundle of step-relative member paths declared on a step (`step io --output <name> --members <paths>`). Declaration is the handoff contract — members need not exist on disk yet. Re-declaring a name replaces its members; removal is refused while a typed input references it. |
| **typed input** (v4) | A same-axis step input naming a producer `{step, output}` (`step io --use <producer-step>:<output>`). Cross-axis consumption goes through named intakes (later ticket); legacy string inputs stay verbatim and separate. |
| **input fingerprint** (v4) | Consumer-recorded `{path, length, sha256}` of producer bytes, captured with `step io --capture` before execution, integration or publication. No fingerprints = unknown evidence, never fresh; changed or missing producer bytes make dependents stale. |
| **doctor** (v4) | `workdir doctor`: read-only structured findings (stable code, severity, target/subject, expected vs actual, dependency path, reason, required action) over declared-handoff freshness — exit 1 on blockers, never repairs, never mutates, no lock. |
| **command method** (v4) | Closed provenance descriptor for command-produced publications: ordered argv plus exact code state — the enclosing VCS repo (commit, tree, hashed dirty overlays/deletions) or a canonical non-VCS code-file list — and the applicable runtime/platform/dependency-lock environment. Part of revision identity; `result publish --command` binds it. |
| **checks contract** (v4) | A revision-bound contract file shaped `{"version":1,"checks":[{"id","argv","env"?}]}` declaring required check ids. Contract files without that shape stay opaque bytes. Verifiers run against the staged publication bytes at publish time only — doctor never executes them. |
| **verification record** (v4) | Immutable per-check record binding revision id, producer manifest hash, outcome, verifier method and evidence-file hashes, at `verification/checks/<check>.json` with payloads under `verification/evidence/<check>/`. Excluded from revision identity; the root registration binds every record by path/length/SHA-256. Missing required evidence is unknown, failed checks are blockers, and later tool/environment changes never invalidate intact evidence. |
| **intake** (v4) | A named consumer dependency on one cross-axis published result (`{axis, result}`), belonging to the consumer axis. No pin = **follow** the source result's explicit `current_revision`; a **pin** freezes the exact full revision ID with a mandatory reason. `intake pin/follow/refresh` are the only explicit mutations — nothing resolves by "newest". Same-axis consumption never uses intakes (use typed inputs); result supersession keeps existing intakes valid but new ones must bind to the corrected result. |
| **intake input** (v4) | A step-level reference to an intake name of its own axis (`step io --use-intake <name>`) — how consuming steps express cross-axis inputs. The step-DAG edge runs from the resolved revision's producing step, so cycle checking covers the full cross-axis graph (earlier-A→B→later-A chains stay valid; loops refuse). |
| **branch origin** (v4) | `{axis, anchor}` recorded on a branch axis at creation (`axis new --branch-from AXIS/STEP`). The eligible source range runs through the anchor **inclusively** and governs deliberate consumption: `intake add/pin/refresh` on a branch axis refuse revisions produced outside the range — moving past the anchor is always an explicit pin. Follows are the freshness mechanism: they move with the source's current by design (spec §1 US21/US29, the follow-update scenario), so a post-anchor publication neither refuses nor hides — consuming branches see staleness through the ordinary freshness model. Branching never copies files, moves the source's integration steps, or reroutes anything. |
| **continuation lineage** (v4) | `continues_from: <axis-id>` on a continuation axis (`axis new --continues-from`). Peer-to-peer, acyclic, recorded at creation only — it grants no inherited purpose/contract/verification/dependencies/delivery targets and never substitutes for exact dependency records. |
| **integration** (v4) | An immutable exact-input→output record on an explicit integration step (`workdir integrate`): the exact resolved intake revisions and/or unpublished handoff fingerprints the step consumed, bound to one exact published output revision. Historical integrations are never rewritten — changed expected inputs require a new output revision and a new integration. |
| **unintegrated / stale** (v4) | Derived readiness classes (spec §5), never persisted: `unintegrated` means the selected output lacks an exact integration (publication alone never authorizes delivery, and there is no fallback to an older integrated revision); `stale` means an integration exists but a followed intake moved, a pin changed or an unpublished fingerprint no longer matches the producer bytes. |
| **delivery target** (v4) | A root-level stable name mapped to `{axis, result}` (`delivery target <name> --result AXIS/RESULT`), optionally pinned to an exact revision with a mandatory reason, with an optional `review_required` policy. Targets are always explicit — never inferred from newest state or continuation lineage. `review_required` binds a fresh review (via `review new`) to every newly selected revision; every captured intake on it must be resolved. |
| **delivery record** (v4) | Immutable audit evidence of one managed delivery (`deliveries/<target>/delivery-<n>/`): binds the target, the exact integrated output revision, the exact integration identity and delivered-member path/length/SHA-256 descriptors. Registry-last: installed completely before registration. It is not a readiness stamp; arbitrary manual copying stays outside managed gating. |

## Concurrency (soft-lock protocol)

| Term | Definition |
|------|------------|
| **workdir.lock** | The fixed sidecar lock file at every workdir root, acquired by atomic exclusive creation (`wx`/CREATE_NEW — never an OS-held file lock). JSON metadata: operation, operation UUID, pid, process-start identity, hostname, boot identity, created-at, lease expiry. Every structural/root mutation acquires it (bounded ≤20s wait), re-reads and revalidates the latest root, commits atomically, then releases in a finally path only when the operation UUID still matches. |
| **lock lease** | The twenty-second validity window a live owner renews before expiry when necessary. Expiry triggers recovery checks but NEVER authorizes takeover — a paused live writer keeps the workdir. |
| **quarantine** | Atomic same-directory rename of a lock file to `workdir.lock.quarantine-<uuid>`, preserving the original bytes as recovery evidence. Automatic only for conclusively dead (pid gone) or rebooted (boot identity newer than the lock) owners. |
| **recover** | `workdir recover`: the explicit path for unknown ownership — cross-host, unparseable or incomplete lock metadata. Never guesses liveness; refuses a live owner with exit 2. v4-only (ADR-0008): a legacy root refuses with the conversion instruction, and `recover orphans/resume/discard` never read conversion journals. Quarantine rechecks the lock's operation UUID immediately before the rename, so two contenders recovering the same dead lock can never quarantine each other's replacement and both enter critical sections. |
| **non-commit** | A structured `{ok: false, committed: false, reason: lock-timeout \| stale-precondition \| source-drift}` JSON document on stdout with exit 3: nothing was written to the root. |

## Avoid

- Treating step numbers as execution or dataflow order.
- Declaring a "mainline", curating a workdir-level deliverables list, or maintaining a workdir status by hand — under format v4 delivery is expressed through explicit registered delivery targets (`{axis, result}` mappings, optionally pinned), which are deliberate records, not topology judgments (ADR-0006).
- Hand-editing `workdir-dag.yaml` (agents) — use the CLI; it is the only mutation path (ADR-0005).
- Hand-copying files out of another workdir — use `workdir import` so provenance edges exist.
- Treating a stale `tasks.yaml` as live data — it is inert legacy (see `references/stale-formats.md`).
- Saying "branch" for a git-style checkout model: there is no "go back", only new steps pointing at old nodes.
