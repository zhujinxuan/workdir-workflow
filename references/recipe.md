# Author a Recipe

## Bind inputs and runtime

In the Draft's `spec.yaml`, use `schema: workdir-pkg-spec/v5`, `role: build` or `verify`, `inputs`, `params`, and `impl`. An Input Slot has `{pkg: "sha256:<64 hex digits>", path: "optional/file"}`; `path` is relative to the upstream `out/` and omitted to use that whole tree. Resolve Delivery and Current Slot selectors to full IDs before recording them. Copy missing cross-Case inputs with `wpkg case copy`. Build and Verify may consume Source or Build, never Verify.

Put computation parameters in JSON-compatible `params` and extra config files in `config/`; keep prose and timestamps out of the Recipe. Use logical `repo_id` values mapped by `wpkg.config.json`. `uv` and `repo` runtime resolution needs a clean checkout (and an exact `commit` if declared); `uv` also binds `uv.lock`. Cases are outside checkouts, so include `uv run --project <checkout>` explicitly in the invoked argv when using uv; declaring the runtime does not wrap the command. Scripted Recipes receive the checkout path as `WPKG_REPO_PATH`.

## Pick one execution mode

- **Hosted:** `impl.mode: hosted` and `impl.commands` as a list of argv arrays. The runner substitutes `{inputs.<slot>}`, `{config}`, `{out}`, and `{params.<key>}` before invoking each array from the Draft. Use commands that write results to `{out}`; an argv array is not a shell pipeline.
- **Scripted:** `impl.mode: scripted`, code in `scripts/`, and explicit `impl.entrypoint` such as `["bun", "scripts/calculate-ppu.mjs"]`. Read the JSON file named by `V5_CONTEXT`: it exposes `inputs.<slot>.resolved_path`, `params`, `config_dir`, `out_dir`, and `work_dir`. Derive paths from that context, not from a neighboring Case or a drive letter.

By default `uv`/`repo` runtimes are treated as pure and `system` as impure. Declare external tools or services with `impl.externals` (`name`, `assumed: pure | impure`, optional `version` and `binary_sha256`) when the default is insufficient. Impure outputs participate in the ID and do not use an input-only cache hit. For secrets, declare only variable names in `impl.env_required`; source values from the host and keep values and hashes out of files, logs, and outputs.

## Produce and check artifacts

- A new execution clears `out/`. Produce nonempty expanded outputs; keep scratch and generated staging inputs in `work/`. Use `README.md` for a title, interpretation, and notable limitations. Use `wpkg project retitle` for a sealed title change.
- Optional root `check.py` runs via `python` on `PATH` with `WPKG_OUT_DIR`, `WPKG_CONFIG_DIR`, and `WPKG_DRAFT_DIR` (and `V5_CONTEXT` for Scripted mode). Make it a read-only assertion; a nonzero exit blocks Seal. Its receipt is evidence, not part of the compute identity. Editing the Self-Check alone does not invalidate matching compute evidence.
- Use a separate terminal `Verify` for visual QA, human interpretation, or comparing several Builds. Emit the evidence itself, not a synthetic verified badge. Put recipient-specific spreadsheets or transformed bundles in a downstream Build; generate outbound archives from a Delivery, not inside Store output.
- Seal accepts only `spec.yaml`, `out/`, optional `config/`, `scripts/` (Scripted only), `README.md`, and `check.py` as Package content. The CLI generates `manifest.json`; Draft-only metadata, run evidence, and `work/` do not ship in the Package. Unknown root files block Seal.

[Run and seal a Draft](../commands/workdir-run-draft.md) · [Recipe schema](../src/schemas/package.ts)
