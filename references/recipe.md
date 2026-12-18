# Author a Recipe

## Bind inputs and runtime

In the Draft's `spec.yaml`, use `schema: workdir-pkg-spec/v5`, `role: build` or `verify`, `inputs`, `params`, and `impl`. An Input Slot has `{pkg: "sha256:<64 hex digits>", path: "optional/file"}`; `path` is relative to the upstream `out/` and omitted to use that whole tree. Resolve Delivery and Current Slot selectors to full IDs before recording them. Copy missing cross-Case inputs with `bun-wpkg case copy`. Build and Verify may consume Source or Build, never Verify.

Put computation parameters in JSON-compatible `params` and extra config files in `config/`. Keep incidental prose and timestamps out of the Recipe. A Baseline Bundle is a snapshot: the recorded member titles and creation time are output data, and the generated Recipe captures them so it can reproduce the same bytes. For a `repo` or `uv` runtime, add a `repos` entry in your [local wpkg config](../SKILL.md#run-wpkg): the key is the Recipe's logical `repo_id`, and the value is the absolute path to the local checkout. Keep checkout paths out of the Recipe's argv. Seal requires a clean checkout; when `commit` is declared, the checkout must match it. The `uv` runtime also binds `uv.lock`.

## Design a Build for replay

For each new or revised Build, ask whether someone starting without your machine could run the same calculation again. Check these while authoring, not by routinely rerunning the Build:

- **Inputs.** Trace every slot to the chosen upstream record and its dependencies. Verify the exact bytes are obtainable, the selected `path` exists, and the tool reads only the intended file or subtree. Check for hidden inputs such as a neighboring file, a user profile, a stale `work/` file, or a live service's latest response. Bind required data, including fixed service snapshots, as inputs.
- **Parameters and time.** Make result-changing defaults, units, cutoffs, and reference dates explicit in `params` or `config/`. Pass a fixed “as of” time and time zone instead of reading the clock. Where the method allows, stop after `10,000` iterations rather than after `60` seconds: different machines finish different amounts of work in a minute.
- **Tools and environment.** Verify that the exact tool commit can be checked out and the required runtime, locked dependencies, and external binaries can still be obtained for the target platform. Pin the commit and versions; check the lock against the available packages. Capture relevant locale, precision, and other environment choices as explicit settings. A clean checkout alone says nothing about future availability.
- **Randomness and parallelism.** Fix the random algorithm and version as well as the seed. Control input ordering, worker count, random stream assignment, tie-breaking, and reduction order where they matter. Use a stable merge order instead of taking whichever worker finishes first.

If a factor cannot be fixed, explain the reason, affected outputs, and limits on replay or comparison in `README.md`. For example, a service that supplies only current prices prevents replay of the cost estimate, not the independently computed quantities. This review requires no per-Package application or certification. It establishes neither actual execution nor engineering agreement nor byte equality.

## Recover the original or run a new experiment

**Recovery, repair, and exit from two-machine operation** use the exact historical record and original bytes, never the old Recipe. Match the full Package ID and Record ID, follow each slot's exact upstream record and selected path, and check the complete file sets, sizes, and SHA-256 digests against the records. A Package ID alone can cover different Build outputs. If original records or bytes are missing, identify the gap and report the affected result as currently unrecoverable. A new calculation cannot fill the gap.

**Example: random candidate points for a layout.** An externally supplied sample can be a Source. If a sampling Build produced the points, keep that Build and its original dependencies. Bind the layout's Input Slot to the selected Build and its actual candidate file, not a re-ingested Source. Even with the same seed, a different algorithm version or parallel execution order can yield different points.

| Request and evidence | Action |
|---|---|
| Use the selected points. The sampler is unavailable, but the originals are complete. | Verify and use the sealed batch. The layout needs the points, not the sampler. |
| Recover the batch. Only the seed survives. | Stop and name the missing original record or files. The seed is not the sample. |
| The user explicitly requests a new draw. | Start a [new experiment](../commands/workdir-run-draft.md) with the agreed inputs and sampling parameters. Execute the new Draft, seal the batch, and retain the actual run and Seal evidence. Keep the old selection unchanged. |

Even if the new points match, report a new calculation, not proof of recovery. Compare engineering results separately using the appropriate acceptance criteria.

## Pick one execution mode

- **Hosted:** Set `impl.mode: hosted` and write `impl.commands` as ordered argv arrays, not shell pipelines. The runner substitutes `{inputs.<slot>}`, `{config}`, `{out}`, `{work}`, and `{params.<key>}`. `system` starts each command in the Draft; `repo` and `uv` start each command in the resolved checkout and export it as `WPKG_REPO_PATH`. For `repo`, use checkout-relative paths to select the intended tool. For `uv`, write the command itself (for example `["python", "tools/run.py", "{out}"]`). The runner wraps it with `uv run --locked --exact --no-active --project <checkout> --directory <checkout> --`, syncing the checkout's environment and refusing a stale lock. Do not embed `uv run` or a host checkout path in Hosted argv.
- **Scripted:** Set `impl.mode: scripted` and put code in `scripts/`, with an explicit `impl.entrypoint` such as `["bun", "scripts/calculate-ppu.mjs"]`. The entrypoint runs from the Draft. Read the JSON file named by `V5_CONTEXT`: it exposes `inputs.<slot>.resolved_path`, `params`, `config_dir`, `out_dir`, and `work_dir`. Derive paths from that context, not from a neighboring Case or a drive letter. A Scripted entrypoint manages its own subprocesses; to call a tool in a bound `uv` checkout, use `uv run --locked --project` with `WPKG_REPO_PATH`.

By default `uv`/`repo` runtimes are treated as pure and `system` as impure. Declare external tools or services with `impl.externals` (`name`, `assumed: pure | impure`, optional `version` and `binary_sha256`) when the default is insufficient. Impure outputs participate in the ID and do not use an input-only cache hit. For secrets, declare only variable names in `impl.env_required`; source values from the host and keep values and hashes out of files, logs, and outputs.

## Produce and check artifacts

- A new execution clears `out/`. Produce nonempty outputs; keep scratch and generated staging inputs in `work/`. Build `out/` must contain expanded files, not packaged archives such as ZIP, 7z, or TAR. Use `README.md` for a title, interpretation, and notable limitations. Use `bun-wpkg project retitle` for a sealed title change.
- Optional root `check.py` runs via `python` on `PATH` with `WPKG_OUT_DIR`, `WPKG_CONFIG_DIR`, and `WPKG_DRAFT_DIR` (and `V5_CONTEXT` for Scripted mode). Write a read-only assertion over package files, not Draft scratch state. Seal runs it on staged package files, using the verified cached outputs on a Store hit. A failure or mutation of witnessed package files blocks Seal and retains the original Draft. Declared `impl.env_required` values in check stdout and stderr are redacted before truncating receipt tails or emitting failure diagnostics. New Packages store the receipt; successful Store reuse returns the current receipt in `--json` without changing the cached `manifest.json` or `check.py`. Save that JSON output to retain the receipt from this invocation. For durable new Package evidence about an existing Build, seal a separate terminal Verify that binds that Build by Package ID and emits the actual evidence in `out/`. Editing `check.py` alone changes neither the ID nor the Run Witness.
- Use a separate terminal `Verify` for visual QA, human interpretation, or comparing several Builds. Emit the evidence itself, not a synthetic verified badge. Put recipient-specific spreadsheets or transformed bundles in a downstream Build; generate outbound archives from a Delivery, not inside Store output.
- Seal accepts only `spec.yaml`, `out/`, optional `config/`, `scripts/` (Scripted only), `README.md`, and `check.py` as Package content. The CLI generates `manifest.json`; Draft-only metadata, run evidence, and `work/` do not ship in the Package. Unknown root files block Seal.

[Run and seal a Draft](../commands/workdir-run-draft.md) · [Recipe schema](../src/schemas/package.ts)
