---
name: workdir-workflow
description: "Use for workdir requests: create engineering Cases, ingest Source data, run or revise Package Drafts, prepare Verify evidence, manage Project deliveries and current baselines, or inspect lineage and integrity with wpkg."
---

# Workdir workflow (v5)

**Produce in a Case; deliver from the Project.** A Case is a dated directory with mutable `drafts/` and an immutable `store/`. The Project's `deliveries/` is the human front door; `registry/` holds the user-directed timeline and named Current Slots. Cases live under the branch-independent `workdirs/` root, not in a tool checkout.

**Permanent Freeze:** Leave every existing v1–v4 `workdir-dag.yaml` tree and its paths untouched. Read it as history. To continue the work, create a separate v5 Case and explicitly ingest the authoritative inputs. `wpkg` refuses frozen targets with exit 2. No `migrate`, `convert`, or legacy writers. See [ADR-0009](docs/adr/0009-permanent-freeze-no-migrate.md) and [reading frozen trees](references/stale-formats.md).

## Run `wpkg`

Examples use the installed `wpkg` command. Otherwise invoke `bun "$SKILL/src/cli/wpkg.ts"` with the same arguments (`SKILL` is this skill's directory). Use `wpkg <group> ... --help` for exact syntax. Commands that infer scope search upward from cwd; choose the intended Case or Project explicitly when inference would be ambiguous.

For a fresh checkout, copy [`wpkg.config.example.json`](wpkg.config.example.json) to `wpkg.config.json` at the checkout root. The local file is Git-ignored. Set `defaultRoot` to the absolute path of your workdirs root outside the checkout: the example's `./workdirs` resolves from the command's working directory, not from the config file. Add [repo ID mappings](references/recipe.md#bind-inputs-and-runtime) only when a Recipe needs them.

To keep the config elsewhere, use `--config /path/to/config.json` or set `WPKG_CONFIG`. `wpkg` picks `--config` first, then `WPKG_CONFIG`, then the checkout-root `wpkg.config.json`. Relative config file paths resolve from the command's working directory.

| Group | Scope and entry points |
|---|---|
| `wpkg case` | `new <slug> --project <name>`, `copy <pkg_ref>`, `doctor [--case <path>]` |
| `wpkg pkg` | `ingest <slug> --from <path>`, `draft new/run/list/discard`, `seal <draft>`, `trace <pkg_ref>`, `diff <pkg_ref> <pkg_ref>` |
| `wpkg project` | `deliver create/attach-verify/pack/cancel`, `dispatch`, `slot set/list/check/bundle`, `retitle`, `repair-links`, `doctor`, `view [project]` |
| `wpkg blob` | `status`, `push [project-or-case]`, `pull <case-or-pkg-ref>`, `prune [--budget <size>] [--case <path>]` |

`<pkg_ref>` accepts a full `sha256:` Package ID, unique hexadecimal prefix, Store directory name, `delivery:<folder>`, or `current:<slot>` in the relevant scope. Resolve those references to full IDs for Recipe Input Slots; a mutable Current Slot is not a compute dependency.

Human-readable output is default. Use `--json` for one structured command envelope. Exit codes: `0` success; `1` Doctor blocker or Self-Check failure; `2` usage, validation, or freeze refusal; `3` unmet precondition (for example dirty tool checkout or unavailable mirror); `4` I/O or corrupt state.
With `--help --json` or `--version --json`, read the informational text from `data.text` in the success envelope.

## Produce and review

1. **Place inputs.** Use [Case setup](commands/workdir-new-case.md) to create the Case and ingest raw inputs as `Source` Packages. For an existing Package in another Case, use Closure Copy, not a new `Source`.
2. **Author and Seal.** Follow [Draft execution](commands/workdir-run-draft.md). Put durable computation in a Recipe, scratch in the active Draft's `work/`, and expanded outputs in `out/`. A successful `wpkg pkg seal` installs the immutable Package and retires the Draft. Keep compute lineage shallow (aim for at most four `Build` hops).
3. **Revise.** Edit an unsealed Draft in place. Use [Package seeding](commands/workdir-revise-package.md) for a sealed Recipe; `--from <pkg_ref> --detach` borrows it as an independent template without clustering it with past trials. Select the actual accepted input by ID, not the most recent trial.
4. **Review.** Use optional `check.py` for mechanical assertions before Seal; use a terminal `Verify` Package for human inspection or multi-input comparisons. Prefer lightweight read-only formats: CSV/Parquet for data, HTML/PNG for visuals, Markdown/PDF for prose. Reserve `.xlsx`/`.docx` for recipient requirements; they need an external app. Use [integrity checks](commands/workdir-inspect.md) to distinguish broken state from advisories.

## Deliver and maintain

- **Deliver:** Use the [Project delivery playbook](references/project-delivery.md) for Deliveries, Dispatch Records, Current Slots, and link repair. Author `registry/timeline.md` only from user-supplied narrative; do not infer decisions from Package activity.
- **Retitle:** `wpkg project retitle <pkg_ref> "New title"` updates the README H1 across all Case copies of that Package in the Project. With `delivery:<folder>` it updates the Delivery title instead. Neither operation changes IDs, paths, or Links. Do not edit sealed files directly.
- **Source storage:** `wpkg pkg ingest` preserves originals and deduplicates files in the [Source Blob Cache](references/source-storage.md). Only CLI-managed, mirror-verified dehydration may remove local Source materializations.
- **View:** Run `wpkg project view [project]`, open the printed loopback URL, stop with Ctrl+C. The foreground Viewer ignores frozen trees and writes nothing. Use Package/Delivery inspection and read-only previews, not the Viewer as a mutation path.

[Domain glossary](CONTEXT.md) · [jz-toolshed / PPU](references/scenarios/jz-toolshed.md) · [QGIS Cases](references/scenarios/qgis.md)
