---
name: workdir-workflow
description: Create and manage experiment/sandbox work directories with a step DAG and a localhost deliverables index. Trigger on: "create workdir", "experiment directory", "temp workspace", "new step", "revise step", "current step", "lint step", or when starting a new one-off analysis, wind farm assessment, or spatial analysis project.
---

# Workdir Workflow Skill

Create organized, step-based experiment workdirs whose dependency graph, statuses, and deliverables are indexed by a localhost service (`:12721`) with a web UI.

**Use when:** creating a workdir, adding/revising/linting steps, working in the current step, recording what a step produced.

**Do NOT use when:** inspecting existing workdirs (just read them — or open `http://127.0.0.1:12721`), deleting workdirs, building permanent tools.

## The one hard rule

**`workdir-dag.yaml` is machine-managed. Agents NEVER hand-edit it.** Every structural mutation goes through the `workdir` CLI, which writes atomically and notifies the index service (touch). The step `README.md` is the only file agents edit by hand.

## CLI

Run via Bun from this skill's package root (`{SKILL}` = this skill's directory):

```bash
bun {SKILL}/src/cli/workdir.ts <command>
```

| Command | Purpose |
|---------|---------|
| `new <case> --project <p> [--skill s] [--title t]` | Create `{defaultRoot}/<p>/{date}-{case}/` with v3 dag — the normal path, no `--root` needed |
| `new <case> --root <name\|path> [--project p] [--branch-coupled]` | Escape hatch for a specific root; refused inside a git checkout without `--branch-coupled` |
| `new-step <name> [--skill s] [--inputs a;b] [--description d] [--from-checkout <p>] [--tools a;b]` | Create `step-NN-name/` (NN auto-allocated, concurrency-safe); captures the enclosing checkout as the step `environment:` block |
| `step-status <step> <pending\|in-progress\|done\|failed\|abandoned>` | Set step status |
| `supersede <old-step> <new-step>` | Mark old step replaced by new one |
| `io <step> [--inputs a;b] [--outputs c;d] [--adhoc e;f] [--rm x;y]` | Record step inputs/outputs (the revise-step write path) |
| `import <src-workdir> <src-step> [--into <step>] [--paths a;b] [--note <text>]` | Cross-workdir data: hard copy into `<step>/imported/<src-workdir>/<src-step>/` + `imported_from` provenance edges |
| `adopt <path> --project <p> --env-source assumed\|unknown [--from-checkout <p>] [--tools a;b]` | Stamp a physically-moved legacy workdir: v3 rewrite, top-level project, environment backfill on un-stamped steps |
| `tag add\|rm <tag>` / `title <text>` / `archive [--off]` | Workdir metadata |
| `migrate [--workdir p] \| --all [--root r]` | Legacy workdir-dag.yaml → v3 (see `@references/migration.md`) |
| `status` | Print parsed dag summary as JSON (also the drift check) |

All commands accept `--workdir <path>`; without it they walk up from cwd to the nearest `workdir-dag.yaml`. Mutating a workdir under an **archive root** (a retired `temp/` tree) additionally requires `--branch-coupled` — read-only posture. Output is JSON on stdout; errors are JSON on stderr, exit 1.

**Always pass `--skill <this-skill-or-task-name>`** when creating workdirs/steps from another skill — it populates the index's provenance axis (`skill:` tags).

## Placement, environments, cross-workdir data

- **New workdirs go to the default root**: `workdir new <case> --project <name>` creates `<workdirs root>/<project>/{date}-{case}/` (`defaultRoot` from workdir.config.json; `--project` is required there and becomes the dag's `project`). The root is branch-independent — workdirs survive checkouts and branch switches of any repo. Old `temp/` trees are archive roots: browseable, never written to.
- **`--branch-coupled` is the escape hatch** for checkout-coupled tool experiments — `workdir new` refuses a root inside a git checkout unless you pass it (the workdir then carries a `branch-coupled` tag). Default to the default root; accept coupling only when the experiment genuinely needs to live in the checkout.
- **Cross-workdir data → `workdir import`, never hand-cp**: it hard-copies the source step's outputs into the receiving step (`imported/<src-workdir>/<src-step>/…`) and writes `imported_from` provenance edges. Cross-workdir `inputs` are deprecated (FORMAT-SPEC rule 5).
- **`workdir adopt` exists for migration stamping**: after physically moving a legacy workdir into the project layout, it rewrites the dag to v3, sets `project`, and backfills an environment block on every step lacking one (`--env-source assumed` = checkout facts labelled assumed; `unknown` = minimal history marker).
- **Environment blocks are captured, not declared**: `new-step` records the enclosing tool checkout (repo, branch, commit, uv.lock sha) as the step's `environment:`. Run it from inside the checkout, or pass `--from-checkout <path>`. Record-only — nothing is enforced from it.
- **uv idiom — workdirs live outside checkouts**, so uv's walk-up discovery does NOT apply; a bare `uv run python <script>` finds no environment. Re-run a step's scripts against the checkout its `environment.repo` records:

```bash
uv run --project <env.repo> python <workdir>/<step>/script.py
# e.g. uv run --project C:/Users/zhu_j/workspace/kp-more-analysis python workdirs/kangping/<wd>/<step>/verify.py
```

## Core concepts

- **Step numbers are creation order, never dataflow order.** A speculative branch is just a later-numbered step whose inputs point backwards. Append-only: never renumber, never delete — mark `abandoned` or `supersede`.
- **No mainline.** Productive vs dead-end reads from status and derived facts, not from any declared primary path. See `docs/adr/0002`.
- **Step lifecycle**: CLI sets `in-progress` at creation; close it with `step-status`. A redo creates a NEW step and `supersede`s the old.
- **Deliverable kinds** by directory: `outputs/` data, `plots/` visual, `publish/` human-facing reports.
- **Deliverables are shown on the web UI grouped by auto-derived batches** — file mtimes clustered with a >2h gap starting a new batch; the top-3 newest batches are tinted, older ones neutral.
- Agents just keep recording outputs via `io` — batches are derived, never stored, no extra bookkeeping.

## Commands (agent workflows)

| Command | Reference |
|---------|-----------|
| `/workdir new-step <prompt>` | `@commands/workdir-new-step.md` |
| `/workdir revise-step <prompt>` | `@commands/workdir-revise-step.md` |
| `/workdir current-step <prompt>` | `@commands/workdir-current-step.md` |
| `/workdir lint-step <prompt>` | `@commands/workdir-lint-step.md` |

## Conventions

- Step naming: `step-NN-kebab-name`, zero-padded for NEW steps. Legacy non-padded names stay verbatim (ADR-0003).
- `step-00-*` is raw data — copied originals (incl. `workdir import` copies), never modified.
- Scripts get descriptive names (`calculate_ppu.py`, not `script.py`); multiple scripts per step encouraged.
- Data flows by relative-path reference (`../step-NN-x/outputs/f.parquet`); `(copied)` = cut edge, non-workdir absolute sources only. Data from ANOTHER workdir enters via `workdir import` — never hand-cp.
- Scripts re-run via `uv run --project <env.repo>` (uv idiom above); never `uv init` inside a workdir.

## Scenario Dispatch

| Context | Scenario | Location |
|---------|----------|----------|
| jz-toolshed tools | `@references/scenarios/jz-toolshed.md` | `workdirs/<project>/{date}-{case}/` |
| QGIS project | `@references/scenarios/qgis.md` | `decisions/`, `resources/` |

## References

- **@references/FORMAT-SPEC.md** — workdir-dag.yaml v3 + README formats
- **@references/migration.md** — legacy migration guide (write-scope rule)
- **@references/stale-formats.md** — stale artifacts from retired designs and how to handle them
- **@references/step-README-template.md** — README template
- **@references/step-lint.md** — lint checklist
- **CONTEXT.md** — domain glossary; **docs/adr/** — settled decisions
- **.scratch/workdir-index/spec.md** — the index service spec
