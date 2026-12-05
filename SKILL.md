---
name: workdir-workflow
description: Create and manage experiment/sandbox work directories with a step DAG through the workdir CLI. Use for new one-off analyses, creating or revising steps, recording handoffs and deliveries, physical axis rename, and repairing replayability after a move.
---

# Workdir Workflow Skill

Create organized, step-based experiment workdirs whose dependency graph, statuses, published results and delivery records live in machine-managed YAML and step directories on disk, mutated only through the `workdir` CLI. There is no server or web UI — the former live frontend was retired (ADR-0005). The runtime is **v4-only** (ADR-0008): commands operate on format-v4 roots (the axis workflow); legacy v1/v2/v3 roots convert with `workdir convert`.

**Use when:** creating a workdir, adding/revising/linting steps, working in the current step, recording what a step produced, publishing results, managing deliveries, or renaming an axis and repairing its replayability.

**Do NOT use when:** inspecting existing workdirs (just read them), deleting workdirs, building permanent tools.

## The one hard rule

**`workdir-dag.yaml` is machine-managed. Agents NEVER hand-edit it.** Every structural mutation goes through the `workdir` CLI, which acquires the soft workdir lock (ADR-0007), revalidates the latest root, and writes atomically. Edit working scripts and prose directly as needed; preserve immutable publication, review-intake and delivery evidence.

## CLI

Run via Bun from this skill's package root (`{SKILL}` = this skill's directory):

```bash
bun {SKILL}/src/cli/workdir.ts <command>
```

**Format-v4 commands** (refuse legacy roots with exit 2 and `workdir convert --workdir <dir>`):

| Command | Purpose |
|---------|---------|
| `new <case> --project <p> [--skill s] [--title t]` | Create `{defaultRoot}/<p>/{date}-{case}/` as a v4 workdir whose `main` axis owns the physical `axis-1-main/` folder — the normal path, no `--root` needed |
| `new <case> --root <name\|path> [--project p] [--branch-coupled]` | Escape hatch for a specific root; refused inside a git checkout without `--branch-coupled` |
| `axis new <id> --purpose <text> [--title t]` | New purpose axis in a physical `axis-N-<id>/` folder |
| `axis new <id> --branch-from AXIS/STEP …` | Branch axis; the eligible source range runs through the anchor **inclusively**; actual consumption stays explicit via `--intakes name=AXIS/RESULT` |
| `axis new <id> --continues-from AXIS …` | Continuation axis (acyclic lineage, no inherited contract or delivery retargeting) |
| `axis list` / `axis show <id>` | Inspect axes with their paths and steps |
| `axis relocate <id> --path <axis-N-id> [--include a;b]` | Physically move a root-backed legacy axis's registered steps plus explicit unregistered companions; update live paths (limits and caller updates: `@references/migration.md`) |
| `axis split <source> <empty-destination> --steps "a;b" [--dry-run]` | Reassign selected step registrations without moving files; preserve fingerprint bytes and rewrite affected selector identities (see `@references/migration.md`) |
| `axis rename <old> <new>` | Rename the live axis and physically move its working folder; mark replayability dirty, preserve historical evidence and existing consumers; root-backed axes must relocate first |
| `axis describe <id> [--title t] [--purpose p]` | Change the display title or purpose in place without renaming the axis or moving files |
| `axis replayable <id> --note <evidence>` | Explicitly acknowledge repaired and verified replayability; requires a nonblank evidence note and a prior move marker; never executes scripts |
| `step new <name> [--skill s] [--inputs a;b] [--description d] [--from-checkout <p>] [--tools a;b]` | Create `step-NN-<name>/` inside the scoped axis (numbering restarts per axis; NN auto-allocated under the workdir lock); captures the enclosing checkout as the step `environment:` block |
| `step show [AXIS/STEP]` | Show a step (canonical selector, bare id, or cwd inference) |
| `step status <AXIS/STEP> <pending\|in-progress\|done\|failed\|abandoned>` | Set step status (append-only: no delete, supersede instead) |
| `step io [AXIS/STEP] [--inputs a;b] [--outputs c;d] [--adhoc e;f] [--rm x;y]` | Record legacy string inputs/outputs |
| `step io --output <name> --members <paths>` | Declare a named output bundle (the handoff contract; members need not exist yet) |
| `step io --use <step>:<output>` / `--use-intake <name>` | Typed same-axis input / cross-axis intake input |
| `step io --capture` | Record consumer fingerprints of current producer bytes (before execution, integration or publication) |
| `step supersede <old> <new>` | Mark old step replaced by new one |
| `result publish --step AXIS/STEP --output <declared> --readme <file> [--as <name>] [--members m;n] [--contracts f;g] [--command <argv>] [--note <text>]` | Publish declared members as an immutable result revision (manual by default; stages privately, runs required verification against staged bytes, installs complete, registers last — advancing `current` by default) |
| `result show AXIS/RESULT[@r<i>:sha256:<hash>]` / `select` / `supersede` | Inspect revisions; select `current` deliberately (never newest); supersede a result name |
| `intake add <name> --from AXIS/RESULT` | Named cross-axis dependency following the source `current_revision` |
| `intake pin <name> --revision <id> --reason <text>` / `follow <name>` / `refresh <name>` | Freeze an exact revision (mandatory reason) / resume following / move the pin forward |
| `review new AXIS/RESULT[@rev] [--members m;n]` | Independent editable `live/` copy of selected publication members for human review |
| `review intake <selector>` / `resolve <selector>` | Capture the saved live copy as an immutable numbered intake snapshot / record dispositions and resolve |
| `integrate [AXIS/STEP] --output <name>` | Register the immutable exact-input→output integration (publication alone never authorizes delivery) |
| `delivery target <name> --result AXIS/RESULT [--revision id --reason r] [--review-required]` | Explicit delivery target — never inferred from newest state or lineage |
| `delivery show [name]` / `deliver <name>` | Derived readiness + immutable records / staged gated delivery (registry-last) |
| `import <src-workdir> <src-step> [--into AXIS/STEP] [--paths a;b] [--note <text>]` | Cross-workdir data: hard copy + `imported_from` provenance edges (v4 roots); `<src-step>` is a source-root-relative path or a bare step id (resolved through a v4 source's registered paths) |
| `title <text>` / `tag add\|rm <tag>` / `archive [--off]` | Workdir root metadata (v4 roots) |
| `status [--axis a] [--result r] [--delivery-target t]` | Parsed dag summary as JSON incl. the structured findings for the selected scope |
| `doctor [--axis a] [--result r] [--delivery-target t]` | Read-only structured findings (stable codes, expected/actual, dependency paths, required actions); never repairs, never mutates |
| `convert [--workdir p] [--axis <id>] [--axis-purpose <text>]` | One-time journaled legacy/v1/v2/v3 → v4 conversion; optional initial axis ownership only, **no moves** (see `@references/migration.md`) — the only legacy-format conversion entry point |
| `recover` | Quarantine the lock of a dead/rebooted/unknown owner |
| `recover orphans` / `resume <path>` / `discard <path>` | Inventory / explicitly complete / explicitly remove unregistered operation artifacts |

**Old-writer island — legacy archives only:** `new-step`, `step-status`, `supersede`, `io`, `adopt` serve un-converted v1/v2/v3 workdirs (e.g. archived trees that were never converted) and **refuse a v4 root** with the upgrade instruction ("legacy roots convert with: workdir convert"). They are never a migration path. `migrate` no longer exists.

All commands accept `--workdir <path>`; without it they walk up from cwd to the nearest `workdir-dag.yaml` and infer scope from registered step/axis paths. Axis-scoped mutations at the workdir root require `--axis` — `main` is never silently selected. Human-readable output is the default; `--json` emits exactly one stable JSON document. Exit codes: `0` committed/successful read, `1` doctor/gate blocker, `2` usage/selection/validation refusal (incl. legacy-root refusal), `3` lock timeout/source drift/stale precondition (a non-commit — nothing was written), `4` platform/corrupt-state failure. Mutating a workdir under an **archive root** (a retired `temp/` tree) additionally requires `--branch-coupled` — read-only posture.

**Always pass `--skill <this-skill-or-task-name>`** when creating workdirs/steps from another skill — it populates the provenance axis (`skill:` tags).

## Placement, environments, cross-workdir data

- **New workdirs go to the default root**: `workdir new <case> --project <name>` creates `<workdirs root>/<project>/{date}-{case}/` (`defaultRoot` from workdir.config.json; `--project` is required there and becomes the dag's `project`). The root is branch-independent — workdirs survive checkouts and branch switches of any repo. Old `temp/` trees are archive roots: browseable, never written to.
- **`--branch-coupled` is the escape hatch** for checkout-coupled tool experiments — `workdir new` refuses a root inside a git checkout unless you pass it (the workdir then carries a `branch-coupled` tag). Default to the default root; accept coupling only when the experiment genuinely needs to live in the checkout.
- **Cross-workdir data → `workdir import`, never hand-cp**: it hard-copies the source step's outputs into the receiving step (`imported/<src-workdir>/<src-step>/…`) and writes `imported_from` provenance edges. Cross-workdir `inputs` are deprecated (FORMAT-SPEC rule 5, v3 legacy; new v4 work uses declared handoffs and intakes).
- **`workdir adopt` is legacy-island tooling**: stamping a physically-moved *un-converted* v1/v2/v3 workdir (project + environment backfill). It refuses v4 roots.
- **Environment blocks are captured, not declared**: `step new` records the enclosing tool checkout (repo, branch, commit, uv.lock sha) as the step's `environment:`. Run it from inside the checkout, or pass `--from-checkout <path>`. Record-only — nothing is enforced from it.
- **uv idiom — workdirs live outside checkouts**, so uv's walk-up discovery does NOT apply; a bare `uv run python <script>` finds no environment. Re-run a step's scripts against the checkout its `environment.repo` records:

```bash
uv run --project <env.repo> python <workdir>/<step>/script.py
# e.g. uv run --project C:/Users/zhu_j/workspace/kp-more-analysis python workdirs/kangping/<wd>/<step>/verify.py
```

## Physical rename and replay repair

`axis rename` deliberately supersedes the old immutable-axis-ID rule (ADR-0006). It changes the live ID and working folder together, preserving the folder ordinal where possible; it leaves no alias. Existing intakes, lineage and delivery targets follow the renamed **old work**, never a later axis reusing its old name. Publication/review storage, immutable manifests, integrations, deliveries, source provenance and conversion evidence retain their historical identities and paths. Use registered artifact paths, not paths reconstructed from the current axis ID.

1. Inspect `axis show <old>` and select an unused lowercase-slug ID. A converted axis with `path: .` refuses rename: first use `axis relocate <old> --path axis-N-<old>` with explicit `--include` companions as required by `@references/migration.md`. Respect relocation's existing evidence/overlap refusals; this is not permission to move the root manually.
2. Run the physical rename:

   ```bash
   bun {SKILL}/src/cli/workdir.ts axis rename main archive-2026-11-12 --workdir <dir>
   ```

   The old axis stays editable. The command does not reset steps, archive/freeze the axis, or create a replacement `main`. Only when requested, create a separate empty axis with `axis new main --purpose "<new delivery purpose>" --workdir <dir>`; it inherits no results, steps, inputs or targets. Existing consumers continue to select `archive-2026-11-12`.
3. **Dispatch a subagent to repair replayability after the physical rename.** Give it the old/new identities and paths and the affected step environments. It MUST inspect moved scripts, README/prose links, embedded absolute/root-relative paths, and cross-boundary callers/consumers (including references from other axes or external projects). Repair live references to the moved work; account for every affected caller without rewriting immutable historical evidence.
4. The repair subagent MUST run the relevant replay/verification commands using the steps' recorded environments (`uv run --project <environment.repo> …` for uv projects), and report commands, environment facts, observed outcomes and evidence paths. Missing environment/data/access, failing commands or unverified affected callers are blockers: report them and leave replayability dirty. Capturing fingerprints alone is not replay evidence; marking steps done, publishing or integrating also never clears the marker. Preserve genuine stale/unknown findings and recapture only as part of actual repaired execution.
5. Only after concrete successful evidence covers the moved workflow and affected callers, record the acknowledgement:

   ```bash
   bun {SKILL}/src/cli/workdir.ts axis replayable archive-2026-11-12 --workdir <dir> \
     --note "<commands, recorded environment, observed successful outcomes and evidence paths>"
   ```

   The CLI records the caller's acknowledgement, not automatic proof of script execution or delivery readiness. `axis list`/`show` and `status` expose the marker; `doctor` reports advisory `AXIS_REPLAYABILITY_DIRTY`. Dirty does not itself invalidate intact immutable results or add a readiness gate. An absent marker means no move-repair requirement was recorded, not verified replayability.

## Core concepts

- **Axes are purpose containers, steps are append-only.** The `main` axis carries the workdir's main delivery story — it is not a judgment that the DAG has one execution line; side axes are first-class (ADR-0006). Step numbers are creation order within their axis, never dataflow order; never renumber, never delete — mark `abandoned` or `supersede`.
- **Routine same-axis handoffs are cheap**: declare outputs (`step io --output/--members`), consume them as typed inputs with captured fingerprints. **Cross-axis consumption and managed delivery go through published revisions**: named intakes (follow `current` or pin exactly), immutable integrations, explicit delivery targets. Readiness is derived by `doctor`/`delivery show`, never stored.
- **Step lifecycle**: CLI sets `in-progress` at creation; close it with `step status`. A redo creates a NEW step and `supersede`s the old.
- **Deliverable kinds** by directory: `outputs/` data, `plots/` visual, `publish/` human-facing reports.
- **Deliverable batches are derived, not stored** — file mtimes clustered with a >2h gap starting a new batch (`assignBatches` in `src/core/derive.ts`, retained for a future generated-HTML overview).
- Agents just keep recording outputs via `step io` — batches are derived, never stored, no extra bookkeeping.

## Commands (agent workflows)

| Command | Reference |
|---------|-----------|
| `/workdir new-step <prompt>` | `@commands/workdir-new-step.md` |
| `/workdir revise-step <prompt>` | `@commands/workdir-revise-step.md` |
| `/workdir current-step <prompt>` | `@commands/workdir-current-step.md` |
| `/workdir lint-step <prompt>` | `@commands/workdir-lint-step.md` |

## Conventions

- Step naming: `step-NN-kebab-name`, zero-padded, numbering restarts within each axis. Legacy non-padded names stay verbatim (ADR-0003).
- `step-00-*` is raw data — copied originals (incl. `workdir import` copies), never modified.
- Scripts get descriptive names (`calculate_ppu.py`, not `script.py`); multiple scripts per step encouraged.
- Data flows by relative-path reference (`../step-NN-x/outputs/f.parquet`); `(copied)` = cut edge, non-workdir absolute sources only (legacy string form, preserved verbatim on converted steps). Data from ANOTHER workdir enters via `workdir import` — never hand-cp.
- Scripts re-run via `uv run --project <env.repo>` (uv idiom above); never `uv init` inside a workdir.

## Scenario Dispatch

| Context | Scenario | Location |
|---------|----------|----------|
| jz-toolshed tools | `@references/scenarios/jz-toolshed.md` | `workdirs/<project>/{date}-{case}/` |
| QGIS project | `@references/scenarios/qgis.md` | `decisions/`, `resources/` |

## References

- **@references/FORMAT-SPEC.md** — workdir-dag.yaml v4 (current) + step README; v3 retained as converter input
- **@references/migration.md** — legacy `convert` (ownership-only, resume conflicts, write scope) and explicit physical `axis relocate` (limits, path remapping, caller updates, rollback)
- **@references/stale-formats.md** — stale artifacts from retired designs (incl. legacy v3 roots) and how to handle them
- **@references/step-README-template.md** — README template
- **@references/step-lint.md** — lint checklist
- **CONTEXT.md** — domain glossary; **docs/adr/** — settled decisions (0006 axis/delivery semantics, 0007 soft lock, 0008 v4-only runtime)
- **.scratch/workdir-index/spec.md** — archived spec of the retired index service (historical record only; the live frontend was removed, ADR-0005)
