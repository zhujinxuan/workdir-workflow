---
name: workdir-workflow
description: "Use for workdir requests: create engineering Cases, ingest Source data, run or revise Package Drafts, prepare Verify evidence, manage Project deliveries and current baselines, or inspect lineage and integrity with wpkg."
---

# Workdir workflow (v5)

**Produce in a Case; deliver from the Project.** A Case is a dated directory with mutable `drafts/` and an immutable `store/`. The Project's `deliveries/` is the human front door; `registry/` holds the user-directed timeline and named Current Slots. Cases live under the branch-independent `workdirs/` root, not in a tool checkout.

**Permanent Freeze:** Leave every existing v1–v4 `workdir-dag.yaml` tree and its paths untouched. Read it as history. To continue the work, create a separate v5 Case and explicitly ingest the authoritative inputs. `wpkg` refuses frozen targets with exit 2. No `migrate`, `convert`, or legacy writers. See [ADR-0009](docs/adr/0009-permanent-freeze-no-migrate.md) and [reading frozen trees](references/stale-formats.md).

## Run `wpkg`

Use the global `bun-wpkg` command:

```bash
bun-wpkg --help
```

If `bun-wpkg` is unavailable, run the skill's entry point with Bun and pass the same arguments:

```bash
bun "/absolute/path/to/workdir-workflow/src/cli/wpkg.ts" --help
```

Replace the placeholder with the actual absolute path to this skill's `src/cli/wpkg.ts` and keep it quoted. Both forms work from any working directory. Use `bun-wpkg <group> ... --help` for exact syntax. Commands that infer scope search upward from cwd; choose the intended Case or Project explicitly when inference would be ambiguous.

For a fresh checkout, copy [`wpkg.config.example.json`](wpkg.config.example.json) to `wpkg.config.json` at the checkout root. The local file is Git-ignored. Set `defaultRoot` to the absolute path of your workdirs root outside the checkout: the example's `./workdirs` resolves from the command's working directory, not from the config file. Add [repo ID mappings](references/recipe.md#bind-inputs-and-runtime) only when a Recipe needs them.

To keep the config elsewhere, use `--config /path/to/config.json` or set `WPKG_CONFIG`. `wpkg` picks `--config` first, then `WPKG_CONFIG`, then the checkout-root `wpkg.config.json`. Relative config file paths resolve from the command's working directory.

| Group | Scope and entry points |
|---|---|
| `bun-wpkg case` | `new <slug> --project <name>`, `copy <pkg_ref>`, [restore a Case](references/restore.md) `restore <YYYY-MM-DD-slug> --project <name> --record <hostId>,<pkgId>,<recordId>`, `doctor [--case <path>]` |
| `bun-wpkg pkg` | `ingest <slug> --from <path>`, `draft new/run/list/discard`, `seal <draft>`, `trace <pkg_ref>`, `diff <pkg_ref> <pkg_ref>` |
| `bun-wpkg pkg` portability | `verify`, `push`, `discover`, `check`, `fetch`, `repair`, `backup` |
| `bun-wpkg project` | `deliver create/attach-verify/suggest-verify/pack/cancel`, `dispatch report/list/sync/reconcile`, `slot set/list/check/bundle/sync`, `retitle`, `repair-links`, `doctor`, `view [project]` |
| `bun-wpkg blob` | `status`, `push [project-or-case]`, `pull <case-or-pkg-ref>`, `prune [--plan] [--budget <size>] [--case <path>]`, `prune --confirm`, `work [--background]` |
| `bun-wpkg blob` by SHA-256 | `read <sha256> --to <new-file>`, `verify <sha256>`, `preview <sha256>`, `register --backend <name> --rel-path <path>`, `backfill <sha256> [--enqueue]`, `prefetch <sha256> [--store <id>]` |
| `bun-wpkg view` | Browse active Projects under the configured workdirs root |

`<pkg_ref>` accepts a full `sha256:` Package ID, unique hexadecimal prefix, Store directory name, `delivery:<folder>`, or `current:<slot>` in the relevant scope. Resolve those references to full IDs for Recipe Input Slots; a mutable Current Slot is not a compute dependency.

Human-readable output is default. Use `--json` for one structured command envelope. Exit codes: `0` success; `1` Doctor blocker or Self-Check failure; `2` usage, validation, or freeze refusal; `3` unmet precondition (for example dirty tool checkout or unavailable mirror); `4` I/O or corrupt state.
With `--help --json` or `--version --json`, read the informational text from `data.text` in the success envelope.

For an existing v5 Package, [establish an observed baseline](commands/workdir-inspect.md#establish-a-portable-v5-baseline-writes-evidence) before relying on portable records. Keep both IDs: `pkg_id` alone cannot distinguish different historical outputs. For ordinary read-only inspection, use Doctor or trace.

For [Package publication, exact checks or cold fetch](references/portable-packages.md), use the configured receiver identity and distinguish past publication from current recoverability. **Bare `pkg push` covers the [entire configured root](references/manual-push.md)**, even inside a Case. For a selected input, use `pkg push <pkg_ref>` instead.

For shared Projects, [configure one interactive writer](references/project-delivery.md#one-interactive-writer). The executor does not adopt results, change existing titles or maintain a second Delivery ledger.

For an isolated delegation rehearsal with explicit records, [lock the original request and inputs](references/delegation.md). Acceptance is not permission to disconnect or proof of handoff. Real two-machine use has not been cleared.

## Produce and review

**Need the original?** For recovery, repair, or exit from two-machine operation, verify the [exact record and original bytes](references/recipe.md#recover-the-original-or-run-a-new-experiment). Never run the old Recipe for these tasks. If originals are missing, report what cannot currently be recovered. Only an explicit request for a new experiment warrants recomputation.

1. **Place inputs.** Use [Case setup](commands/workdir-new-case.md) to create the Case and ingest raw inputs as `Source` Packages. For an existing Package in another Case, use Closure Copy, not a new `Source`.
2. **Author and Seal.** Design every new or revised `Build` for [replay](references/recipe.md#design-a-build-for-replay). If that is genuinely impossible, explain why, which results are affected, and the limits on reuse in the Draft `README.md`. Follow [Draft execution](commands/workdir-run-draft.md); no routine rerun is needed at Seal. Keep compute lineage shallow (aim for at most four `Build` hops).
3. **Revise.** Edit an unsealed Draft in place. Use [Package seeding](commands/workdir-revise-package.md) for a sealed Recipe; `--from <pkg_ref> --detach` borrows it as an independent template without clustering it with past trials. Select the exact accepted input record, not the most recent trial.
4. **Review.** Use optional `check.py` for mechanical assertions before Seal; use a terminal `Verify` Package for human inspection or multi-input comparisons. Prefer lightweight read-only formats: CSV/Parquet for data, HTML/PNG for visuals, Markdown/PDF for prose. Reserve `.xlsx`/`.docx` for recipient requirements; they need an external app. Use [integrity checks](commands/workdir-inspect.md) to distinguish broken state from advisories.

## Deliver and maintain

- **Deliver:** Use the [Project delivery playbook](references/project-delivery.md) for Deliveries, Dispatch Records, Current Slots, and link repair. Author `registry/timeline.md` only from user-supplied narrative; do not infer decisions from Package activity.
- **Retitle:** `bun-wpkg project retitle <pkg_ref> "New title"` updates the README H1 across all Case copies of that Package in the Project. With `delivery:<folder>` it updates the Delivery title instead. Neither operation changes IDs, paths, or Links. Do not edit sealed files directly.
- **Source storage:** Ingest and reuse are local only. [Back up a Package to a named independent disk](references/disk-backup.md) separately. For [Source mirrors, mounted reads or photo registration](references/source-storage.md), use `register` or `backfill` only with explicit authorization. A mount hit or upload receipt is not permission to prune.
- **Find and maintain:** [Discover by Project or ID prefix](references/publication-catalog.md) before selecting exact records. Check [display title sync](references/publication-title.md) separately. For missing or corrupt originals, [inspect the affected chains](references/original-repair.md) before seeking repair authorization.
- **Slow connections:** [Queue a transfer](references/source-storage.md#queue-a-transfer-on-a-slow-connection), then launch `bun-wpkg blob work --background`. `blob status` reports local observations, not remote availability. A cache warning is not authorization. Review the [read-only plan](references/source-storage.md#plan-local-cache-reclamation) with `blob prune`; only `--confirm` starts a background round. An explicit `--budget` without `--plan` prunes immediately.
- **View:** Run `bun-wpkg view` to browse Projects or `bun-wpkg project view [project]` to start at one Project. Open the printed loopback URL and stop the read-only foreground Viewer with Ctrl+C. Use `--port` for a one-off override or see [Viewer port defaults](references/project-delivery.md#inspect-retitle-or-repair).

[Domain glossary](CONTEXT.md) · [jz-toolshed / PPU](references/scenarios/jz-toolshed.md) · [QGIS Cases](references/scenarios/qgis.md)
