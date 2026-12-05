# 03 — Decide core package model, identity hash, and Hosted vs. Scripted recipes

**Type:** grilling
**Status:** resolved
**Blocked by:** 09
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.

HITL decision ticket: requires live grilling with the user (`grilling` + `domain-modeling`). Set `Status: claimed` before starting work.

Blocked by [09 — Define v5 Store Feature & Operations Map (intent & capability boundary)](09-feature-and-operations-map.md) (intent-level capabilities to satisfy; if any conflicts with Store purity/identity, amend 09 rather than bending the model).

## Question

What is the canonical on-disk layout, metadata schema, and content-addressed `pkg_id` computation for an immutable Store Package?

## Agreed inputs (settled, do not reopen)

- One core Store entity: immutable Package (`Source`, `Build`, `Verify`) stored per case under `<project>/<YYYY-MM-DD-case>/store/`.
- `pkg_id = hash(schema + inputs + spec.yaml + implementation)`.
- Two implementation modes under one rule: **Hosted** (deterministic tool CLI, zero inline glue code) and **Scripted** (tool env + content hash of inline `scripts/`).
- Store packages carry no mutable lifecycle or adoption state.

## Unresolved decisions (this ticket)

1. **Package directory structure & `pkg_id` format:**
   - Exact directory name (`store/<short-hash>-<slug>/` vs. full hash) and reserved subdirectories (`artifacts/`, `scripts/`, `spec.yaml`, `manifest.json`, `checks/`).
   - Exact canonical hash algorithm (e.g. SHA-256 over RFC 8785 canonical JSON) and hash truncation rules (full hash in metadata vs. prefix in folder names + collision handling).
2. **`inputs` & `Source` package granularity:**
   - How external files bundle into a `Source` package (single bundle vs. per-role bundles, preserving relative paths vs. flattening) and how `Build`/`Verify` `inputs` reference `(pkg_id, rel_path)` or whole-package outputs.
3. **`spec.yaml` vs. `implementation` boundary:**
   - Exact fields of `spec.yaml` (intent, parameters, expected output schema/contract, `role`, `schema` version, optional `revised_from`).
   - Exact `implementation` descriptor for Hosted vs. Scripted modes, including how dirty external tool checkouts (`jz-toolshed` with uncommitted changes) are either refused or hashed into `implementation` so purity holds.
4. **Difference / comparison semantics:**
   - How metadata separates `inputs` vs. `spec.yaml` vs. `implementation` so CLI/UI diffs can classify two packages as "input changed", "spec/caliber changed", or "script/tool implementation changed".

## Not asked here

- Draft lifecycle / `seal` escape hatch (ticket 04).
- Build vs. Verify preview boundary and cross-workdir closure copy (ticket 05).
- Delivery Zone links and `dispatch.yaml` (ticket 06).

## Answer

Settled the core Store Package model, on-disk layout, canonical identity hashing, and `Hosted` vs. `Scripted` recipe contracts (Q1–Q10) with the user on 2026-12-03. All decisions satisfy [09 — Define v5 Store Feature & Operations Map (intent & capability boundary)](09-feature-and-operations-map.md) with no Store purity conflicts.

### 1. Three-file separation & Store directory layout (Q1, Q2, Q9)

- **Directory naming:** `<case>/store/<slug>-<short8>/` (`slug` capped to ASCII `<= 24` chars; `short8` is the first 8 lowercase hex chars of `pkg_id`, auto-extending to `12`/`16` chars on collision with a *different* full `pkg_id` inside the same Case). If an identical full `pkg_id` already exists in `<case>/store/` (even under a different `slug` or re-ingested from another path), seal is an **idempotent hit** reusing the existing Store directory rather than creating a duplicate.
- **Reserved package root entries (closed set):**
  - `spec.yaml` — 100% pure compute-determining recipe authored by human/agent (`schema`, `role`, `inputs`, `params`, `impl`); zero display/audit metadata (`slug`, `created_at`, `revised_from`, `git_branch`, `ingested_from`, prose notes).
  - `manifest.json` — machine-generated, self-contained seal snapshot & audit receipt (`schema: "workdir-pkg-manifest/v5"`).
  - `config/` *(optional)* — multi-file tool configs authored for this package (e.g., `ppu-pipeline` `project.toml` + per-turbine `turbines/*.toml`), mechanically swept into `spec_hash`.
  - `scripts/` *(Scripted mode only)* — custom inline code mechanically swept into `impl_hash`.
  - `out/` — produced artifacts (or raw ingested file tree for `Source` packages), kept short to stay within Windows `MAX_PATH` / Excel `~218`-char limits.
  - `README.md` *(optional)* — human/agent prose notes, 0% participating in `pkg_id`.
- **Mechanical anti-leak rule:** At `seal`, any unrecognized stray file or directory at the package root outside this reserved set triggers a **hard fail-fast error** so no config or code file can silently sit unhashed on disk.

### 2. Self-contained `manifest.json` `identity`, 3-way sub-hashes & canonical `pkg_id` (Q1, Q5, Q6, Q8)

- **`manifest.json` structure:**
  - `schema`: `"workdir-pkg-manifest/v5"`
  - `pkg_id`: `"sha256:<64-lowercase-hex>"` (CLI accepts git-style unique prefixes)
  - `identity`: complete resolved compute-identity snapshot (`schema`, `role`, `inputs` [or `Source` `out/` file tree], `params`, `config_tree`, `impl` [with resolved `git_commit`, `uv.lock` SHA-256, `scripts_tree_sha256`]).
  - `hashes`: three pure sub-digests derived solely from `identity` using **SHA-256 over RFC 8785 (JCS) canonical JSON** (`spec.yaml` restricted to JSON-compatible YAML types so whitespace/comments/key order never affect identity):
    - `hashes.inputs = sha256(jcs(identity.inputs))`
    - `hashes.spec = sha256(jcs({ params: identity.params, config_tree: identity.config_tree }))`
    - `hashes.impl = sha256(jcs(identity.impl))`
    - `pkg_id = sha256(jcs({ schema: identity.schema, role: identity.role, inputs: hashes.inputs, spec: hashes.spec, impl: hashes.impl }))`
  - **Non-hashed sections:**
    - `meta`: `slug`, `created_at`, `revised_from`, `git_branch` (audit hint only), `ingested_from`, `hermeticity`.
    - `outputs`: tamper-evidence inventory `[{ path, size, sha256 }]` over `out/` (kept outside `pkg_id` so non-deterministic timestamps inside `.xlsx`/`.zip` do not fork `pkg_id`).
    - `extensions` *(optional, omitted on normal packages)*: `extensions.<name>: { schema, data }` carrying compact inline self-describing schema + data only for non-predefinable package provenance (e.g., future S3/rustfs backing locators or special solver notes); business results stay in `out/`.
- **Cross-OS file-tree hashing (`Source` `out/`, `config/`, `scripts/`):** sorted by POSIX `/` relative paths + raw file-byte SHA-256; ignores `mtime`, file permission bits, host absolute paths, and remote/S3 URLs (`scripts/` auto-ignores `__pycache__/`, `*.pyc`, `.venv/`).
- **3-way Diff & `doctor` semantics:**
  - CLI 3-way Diff reads only `manifest.json` from both packages: compares `hashes.{inputs, spec, impl}` first for instant classification, then expands only the changed `identity.*` sub-tree(s).
  - `doctor` verifies both **(1) internal consistency** (`identity` → `hashes` → `pkg_id` matches `manifest.json` and dir prefix) and **(2) on-disk parity** (`spec.yaml`, `config/`, `scripts/`, and `out/` match `identity` and `outputs` SHA-256s).

### 3. `Source` granularity, Nix-style Input Slots & S3/DVC compatibility (Q3)

- **Two input paths:** Existing upstream Store outputs are **never** re-ingested as `Source` (cross-Case reuse uses Closure Copy preserving `pkg_id`). External non-package files enter via `ingest` as lightweight **role-grouped `Source` packages** (never one monolithic Case-wide bundle), preserving their relative directory tree inside `out/` (never flattened; single-file ingest lands directly at `out/<filename>`).
- **Downstream `inputs`:** Named Input Slots (`inputs.<slot>: { pkg: sha256:..., path?: "<rel-path-under-out>" }`) following Nix `${pkg}` / `${pkg}/rel` semantics — transitively pinning all upstream contents in one line and eliminating v4's per-file hash boilerplate.
- **Future S3 / rustfs / DVC orthogonality:** Because a `Source` package's `pkg_id` depends strictly on its relative-path content tree (never host path or S3 URI; those live in non-hashed `meta`/`extensions`), backing storage can later evolve to S3/rustfs/DVC lazy materialization with zero changes to `pkg_id` or downstream `spec.yaml`.

### 4. `Hosted` vs. `Scripted`, multi-runtime descriptors & clean-repo discipline (Q4, Q7, Q10)

- **Three `runtime.kind` variants** (always hashing portable logical `repo_id`, never local drive paths so Windows ↔ remote Linux `pkg_id` stays identical):
  - `uv`: logical `repo_id` + resolved `git_commit` + `uv.lock` SHA-256.
  - `repo`: logical `repo_id` + resolved `git_commit` (+ optional declared binary SHA-256 for native engines like HydroSim).
  - `system`: tool name + captured version string (honestly flagged `meta.hermeticity: "system"`, e.g., PowerShell + Excel COM).
- **`flake.nix` / `flake.lock` split:** `spec.yaml` declares logical `repo_id` (with optional `commit:` pin override); `seal` resolves exact `git_commit` + `uv.lock` SHA-256 into `manifest.json` `identity.impl` (hashed) and records `git_branch` in `meta` (unhashed audit hint).
- **`Hosted` mode:** zero `scripts/` directory; ordered `commands:` list of explicit `argv` arrays executed fail-fast in sequence with declarative placeholders (`{inputs.<slot>}`, `{config}`, `{out}`, `{params.<key>}`), e.g., `ppu-pipeline validate` → `ppu-pipeline calculate`.
- **`Scripted` mode:** used when loops, branching, dynamic config path rendering, or custom logic are needed; specifies `entrypoint` and hashes the full `scripts/` tree into `impl_hash`.
- **Clean-repo rule at `seal` (both `Hosted` and `Scripted`):** Dirty external tool checkouts are **hard-refused at `seal`** (no `--allow-dirty` patch mechanism). During `Draft` iteration, dirty external repos run freely; before sealing co-developed changes, commit on a branch or `git worktree` (keeping `main` clean; `git worktree remove` deletes only the directory and preserves branches; long-lived unmerged branches use a protected `keep/*` prefix; formal delivery packages are recommended to re-seal & verify on merged `main`).

### Handoff notes to downstream tickets

- [04 — Decide Draft workspace lifecycle, build purity, and self-verification gate](04-draft-lifecycle-and-build-purity.md): `--from` should copy `spec.yaml`, `config/`, and `scripts/`, write `revised_from` into `manifest.json` `meta`, enforce root stray-file refusal at `seal`, and support seeding from packages resolved off Timeline / `Current Slot` for orthogonal quick-turn analyses.
- [07 — Prototype PPU end-to-end walkthrough in v5 package model](07-ppu-end-to-end-prototype.md): stress-test `ppu-pipeline`'s 26 per-turbine TOMLs under `config/` (`Hosted` vs. `Scripted` path rendering for `timeseries` paths).
- [08 — Decide Delivery-first visualization contract, CLI coexistence, and permanent freeze governance](08-visualization-and-governance-handoff.md): consider CLI resolution sugar (`delivery:<name>` / `current:<slot>` → `pkg_id`) for fast orthogonal re-runs without touching Timeline.
