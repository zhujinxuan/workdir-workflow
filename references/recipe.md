# Author a Recipe

## Bind inputs and runtime

In the Draft's `spec.yaml`, use `schema: workdir-pkg-spec/v5`, `role: build` or `verify`, `inputs`, `params`, and `impl`. An Input Slot has `{pkg: "sha256:<64 hex digits>", path: "optional/file"}`; `path` is relative to the upstream `out/` and omitted to use that whole tree. Resolve Delivery and Current Slot selectors to full IDs before recording them. Copy missing cross-Case inputs with `wpkg case copy`. Build and Verify may consume Source or Build, never Verify.

Put computation parameters in JSON-compatible `params` and extra config files in `config/`; keep prose and timestamps out of the Recipe. Use logical `repo_id` values mapped by `wpkg.config.json`, not absolute checkout paths in Recipe argv. Seal requires a clean checkout; when `commit` is declared, the checkout must match it. The `uv` runtime also binds `uv.lock`.

## Pick one execution mode

- **Hosted:** Set `impl.mode: hosted` and write `impl.commands` as ordered argv arrays, not shell pipelines. The runner substitutes `{inputs.<slot>}`, `{config}`, `{out}`, `{work}`, and `{params.<key>}`. `system` starts each command in the Draft; `repo` and `uv` start each command in the resolved checkout and export it as `WPKG_REPO_PATH`. For `repo`, use checkout-relative paths to select the intended tool. For `uv`, write the command itself (for example `["python", "tools/run.py", "{out}"]`). The runner wraps it with `uv run --locked --exact --no-active --project <checkout> --directory <checkout> --`, syncing the checkout's environment and refusing a stale lock. Do not embed `uv run` or a host checkout path in Hosted argv.
- **Scripted:** Set `impl.mode: scripted` and put code in `scripts/`, with an explicit `impl.entrypoint` such as `["bun", "scripts/calculate-ppu.mjs"]`. The entrypoint runs from the Draft. Read the JSON file named by `V5_CONTEXT`: it exposes `inputs.<slot>.resolved_path`, `params`, `config_dir`, `out_dir`, and `work_dir`. Derive paths from that context, not from a neighboring Case or a drive letter. A Scripted entrypoint manages its own subprocesses; to call a tool in a bound `uv` checkout, use `uv run --locked --project` with `WPKG_REPO_PATH`.

By default `uv`/`repo` runtimes are treated as pure and `system` as impure. Declare external tools or services with `impl.externals` (`name`, `assumed: pure | impure`, optional `version` and `binary_sha256`) when the default is insufficient. Impure outputs participate in the ID and do not use an input-only cache hit. For secrets, declare only variable names in `impl.env_required`; source values from the host and keep values and hashes out of files, logs, and outputs.

## Produce and check artifacts

- A new execution clears `out/`. Produce nonempty outputs; keep scratch and generated staging inputs in `work/`. Build `out/` must contain expanded files, not packaged archives such as ZIP, 7z, or TAR. Use `README.md` for a title, interpretation, and notable limitations. Use `wpkg project retitle` for a sealed title change.
- Optional root `check.py` runs via `python` on `PATH` with `WPKG_OUT_DIR`, `WPKG_CONFIG_DIR`, and `WPKG_DRAFT_DIR` (and `V5_CONTEXT` for Scripted mode). Write a read-only assertion over package files, not Draft scratch state. Seal runs it on staged package files, using the verified cached outputs on a Store hit. A failure or mutation of witnessed package files blocks Seal and retains the original Draft. New Packages store the receipt; a Store hit reports the new receipt without rewriting the existing manifest. Editing `check.py` alone changes neither the ID nor the Run Witness.
- Use a separate terminal `Verify` for visual QA, human interpretation, or comparing several Builds. Emit the evidence itself, not a synthetic verified badge. Put recipient-specific spreadsheets or transformed bundles in a downstream Build; generate outbound archives from a Delivery, not inside Store output.
- Seal accepts only `spec.yaml`, `out/`, optional `config/`, `scripts/` (Scripted only), `README.md`, and `check.py` as Package content. The CLI generates `manifest.json`; Draft-only metadata, run evidence, and `work/` do not ship in the Package. Unknown root files block Seal.

[Run and seal a Draft](../commands/workdir-run-draft.md) · [Recipe schema](../src/schemas/package.ts)
