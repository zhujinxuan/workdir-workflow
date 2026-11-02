# Current persistence and mutation contracts

Evidence for [Audit current persistence and mutation contracts](../issues/01-current-contract-evidence.md). Investigated 2026-11-01 by CurrentContracts scout, with parent bounded source checks and corrections. Paths below are relative to `C:/Users/zhu_j/.agents/skills/workdir-workflow` unless absolute.

This is a source audit, not a runtime diagnosis or a design resolution. No production command, test suite, migration, concurrency reproduction or source edit was performed. The established historical failure was not rerun.

## Read/write formats

- `src/core/parse.ts:16-22,60-109`: explicit versions 2 and 3 are recognized first; otherwise array/map `steps` fall back to legacy list/map. An unrecognized future version with list-shaped steps is therefore classified as legacy, not necessarily refused. Legacy parsing uses default status `done`, constructs version 2, and retains only a subset of top-level metadata. Some missing statuses are inferred; valid explicit statuses can survive `salvageStep`'s successful parse (`:31-33`). A future-version file can consequently lose metadata or acquire inferred statuses. This is source-derived behavior, not an executed example.
- `src/core/parse.ts:60-92`: invalid YAML/unrecognized shapes produce null DAG; schema violations may instead produce a non-null salvaged DAG plus drift.
- `src/core/serialize.ts:30-59`: serialization constructs an explicit whitelist of step/top-level fields and unconditionally writes `version: 3`. It has no preserve-source-version mode and no arbitrary-field passthrough. Regardless of Zod's handling of extra properties, an unrecognized field is not emitted by this serializer.
- `src/core/schema.ts:36-62`: current model has step ids/statuses/path arrays, optional supersession/environment/import provenance, and top-level version/workdir/project/title/tags/created/archived. The object schemas do not request passthrough. [INFERENCE] Zod's normal strip behavior also removes unknown fields at parsing; no runtime unknown-field round trip was run.
- `src/core/migrate.ts:17-40`: explicit migration rewrites legacy shapes only, using the canonical serializer. Version-2/3 files are no-ops; null DAGs are not rewritten. Its documented scope is root metadata only, with step ids and input/output strings preserved and legacy inferred statuses made explicit. This old migrator is not evidence that arbitrary fields/statuses are preserved losslessly.

## Identity, paths and provenance

- `src/core/schema.ts:27-48`: step identity is one string; import provenance stores workdir/step/path strings plus copied_at and optional note. There are no axis ids or published-result revisions in this schema.
- `src/core/mutate.ts:172-225`: step ids are literal `step-NN-name` directory names, with the next number calculated from filesystem names and registered ids. Existing ids are not renumbered by this path.
- Scout source audit of `src/core/mutate.ts`, `src/cli/workdir.ts` and `src/server/scanner.ts`: workdir identification is basename-based; the scanner may suffix colliding display ids across roots, whereas touch uses the plain basename. Exact future identity handling remains a decision, not an inferred new requirement.
- `references/FORMAT-SPEC.md`, rules 2–5: step numbers denote creation order; legacy paths remain verbatim. Inputs are step-relative path strings, with legal non-workdir absolute references and `(copied)` cut edges. Historical cross-workdir reference inputs are deprecated, not proof that copies were made.
- Scout source audit of `src/core/import.ts`: sources are resolved among configured roots; ambiguous workdir names fail. Import copies selected bytes into the receiving step and subsequently records per-file imported_from edges; existing input arrays are not replaced. The copy and provenance update are separate operations, not a transaction.
- `src/core/schema.ts:14-23` and `references/FORMAT-SPEC.md`, environment section: environment records are optional, with source captured/assumed/unknown; they record context rather than enforcing an execution environment. The scout located capture/adopt code in `src/core/mutate.ts`; no new execution enforcement was found.

## Mutation and failure windows

- `src/core/fsutil.ts:4-8`: `atomicWrite` writes a temporary file in the same directory and renames it over the destination. It contains no lock acquisition, version comparison or fsync.
- `src/core/mutate.ts:172-225,229-247`: addStep and status mutation read a DAG, change the in-memory object and serialize a whole replacement. The shown read/modify/write path is not serialized across processes. [INFERENCE] Two writers can read the same starting state and the last replacement can discard another writer's changes. This was not reproduced.
- `src/core/mutate.ts:175,229-235`: despite the refusal comment, the guard is only `!parsed.dag`; a nonempty drift list with a salvaged DAG is not rejected. [INFERENCE] A later mutation can persist a lossy salvage. A blanket claim that all drifted files are protected would be false.
- `src/core/mutate.ts:177-198`: mkdir/EEXIST protects the exact directory name. Different names can both allocate the same numerical prefix; it is not a unique-number transaction. No concurrent commands were executed.
- `src/core/mutate.ts:200-225`: README/checklist creation and environment capture precede the DAG replacement. [INFERENCE] Interruption can leave a physical step directory without registration. Import has a similar bytes/provenance split, described above.
- Historical incident record: `C:/Users/zhu_j/workspace/sensitive/lnnk-辽宁/康平/qgis/publish/2026-10-25-可研修编/step-04-layout-evidence/step-lint.md:4` records concurrent CLI registration losing steps 01–03 and instructions that step agents stop mutating the DAG. This is the existing report, not a new repro or a complete incident root-cause analysis.

## Existing checks versus proposed v2 checks

- `src/core/parse.ts` and `src/core/schema.ts`: structural parsing/schema validation exists, with the salvage/refusal limitations above.
- `src/core/mutate.ts:200-201`: step-lint.md is generated text, not executed verification.
- Scout source audit of `src/cli/workdir.ts`: status reports parsed metadata/drift; no doctor command or managed publication/integration lifecycle was found. `src/core/schema.ts` also has no content-freshness or verification-evidence model. The scout's targeted src audit found no general step-cycle/freshness verification hook; that is a bounded source finding, not proof about arbitrary external scripts.
- `src/core/touch.ts` and CLI callers: best-effort notification follows mutations; the CLI's persisted state does not depend on a live index server. See also the independent boundary audit.

## Limits and unresolved facts

- No runtime execution of parser, Zod, locking, rename, import or validators was performed. In particular, Windows behavior for a locked destination and multi-file crash durability are not established by the tmp+rename implementation.
- External processes that may edit metadata or call the service are outside this source audit; the boundary audit records discoverable callers and search limits.
- The incident record supplies the historical observation, not all details of its cause or filesystem state.
- These findings do not choose new schema fields, a locking mechanism, revision storage, recovery rules or converter behavior. They identify constraints for the remaining human decision tickets.
