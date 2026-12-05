# 04 — Decide Draft workspace lifecycle, build purity, and self-verification gate

**Type:** grilling
**Status:** resolved
**Blocked by:** 03
**Labels:** wayfinder:grilling, ready-for-human
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.

HITL decision ticket: requires live grilling with the user (`grilling` + `domain-modeling`). Set `Status: claimed` before starting work.

## Question

How does the single-shot Draft workspace operate from creation through mid-way interrupts, self-verification, auto-sealing, and post-seal revision seeding?

## Agreed inputs (settled, do not reopen)

- `<case>/drafts/` holds mutable, single-use build cradles.
- Before sealing, mid-way user interrupts/clarifications edit `spec.yaml` and `scripts/` in place inside the active Draft.
- Once build succeeds and agent self-verification passes, the package seals immediately into `<case>/store/` and the Draft retires permanently (never reopened).
- Post-seal revisions open a **new Draft** (pointing `inputs` at the same shallow upstreams, optionally tagged with non-data `revised_from: <prev_pkg_id>`).

## Unresolved decisions (this ticket)

1. **Draft layout & naming:**
   - How active vs. retired drafts live under `<case>/drafts/` (e.g., deleted on seal vs. kept in `drafts/_retired/` vs. moved/archived), and what minimum files a Draft contains (`spec.yaml`, `scripts/`, `work/`, `verify.py` or `checks`).
2. **Build purity vs. long-running simulation ergonomics:**
   - Strict Nix execution (`pkg build` computes `pkg_id` first, checks `store/` cache, and executes cleanly into a staged Store folder) vs. a pragmatic `seal` path for slow runs (e.g., 20-minute `hydrosim`) where the Draft already ran cleanly and inputs/scripts have unchanged hashes since run start.
3. **Self-verification gate (`doCheck`):**
   - What constitutes mandatory built-in self-verification before auto-seal (e.g., `verify.py` exit 0, tool validator exit 0, non-empty declared outputs), how evidence is recorded inside the sealed package, and how failures behave.
4. **Seeding & clustering metadata:**
   - Exact UX and semantics for `draft new --from <pkg_id>` (copying `spec.yaml` + `scripts/` + setting `revised_from`) and whether aborted/abandoned Drafts leave any trace or are simply discarded.

## Not asked here

- Whether human-readable PNG/HTML belongs in Build vs. Verify (ticket 05).
- Garbage collection of unreferenced Store packages (deferred in map `## Not yet specified`).

## Answer

Settled the single-shot Draft workspace lifecycle, build purity & per-package software purity assumptions, optional `doCheck` self-verification gate, atomic commit protocol, and `--from` / `--detach` seeding semantics (Q1–Q8) with the user on 2026-12-04. All decisions satisfy [09 — Define v5 Store Feature & Operations Map (intent & capability boundary)](09-feature-and-operations-map.md) with no Store purity conflicts, and record two clean additive refinements to [03 — Decide core package model, identity hash, and Hosted vs. Scripted recipes](03-package-model-and-identity.md) (noted below).

### 1. Draft directory layout, `work/` scratch & immediate retirement (Q1)

- **Active Draft location & naming:** `<case>/drafts/<slug>/`. Creating a second active Draft with an already-occupied `<slug>` fails fast (preventing accidental parallel drafts under the same name).
- **Draft-only files (never copied into `store/`):**
  - `.draft.json` — CLI-managed Draft metadata (`slug`, `revised_from`, `created_at`), absorbed into `manifest.json` `meta` at `seal`.
  - `.run-witness.json` — CLI-managed clean execution receipt written by `draft run`.
  - `work/` *(optional)* — designated scratch subdirectory for exploratory/debug artifacts during iteration; ignored during identity hashing, never copied to `store/`, and deleted with the Draft on retirement. All other unrecognized files/dirs at Draft root remain hard fail-fast errors at `seal`.
- **Retirement (`seal` and `discard`):** Both successful `seal` and explicit `draft discard` **delete `<case>/drafts/<slug>/` immediately** (no `drafts/_retired/` archive). Every sealed artifact, Recipe, and `check.py` lives immutably in `<case>/store/<slug>-<short8>/`, and `<case>/drafts/` contains strictly active WIP Drafts — aligning cleanly with `Doctor` check #4 (orphaned active `drafts/` reminder).

### 2. Build purity, CLI-witnessed `draft run`, and per-package purity assumptions (Q2)

- **CLI-witnessed `draft run` fast-path:**
  - `draft run` wipes `out/`, executes the declared Recipe (`Hosted` `commands` or `Scripted` `entrypoint`) via CLI, and writes `.run-witness.json` capturing the pre-run resolved `identity` hash, external-repo clean status, and post-run `out/` file SHA-256 inventory.
  - At `seal`, execution follows a strict 3-tier decision:
    1. **Store cache-hit short-circuit** (`pure` / `assumed-pure` only): compute `pkg_id` first; if `<case>/store/` already holds that exact full `pkg_id`, reuse it idempotently, skip re-execution, and retire the Draft.
    2. **Clean-witness fast-seal** (all purity levels): if `.run-witness.json` came from a **clean external repo** AND current Draft `identity` + `out/` bytes match the witness bit-for-bit, skip redundant re-execution (eliminating double waits on 20-minute HydroSim runs) and proceed directly to `doCheck` + `seal`.
    3. **Clean re-execution fallback:** manual ad-hoc shell runs, dirty-repo runs, or any post-run edits invalidate the witness; `seal` runs the Recipe cleanly from scratch. There is no `--trust-out` unwitnessed escape hatch.
- **Per-package external software purity assumptions (`impl.externals`) — additive refinement to ticket `03`:**
  - Declared per package inside `spec.yaml` under `impl.externals`: an optional list of `{ name, assumed: pure | impure, version?, binary_sha256? }` (authors may document rationale in YAML `# comments`, which RFC 8785 JCS ignores so comments never churn `pkg_id`).
  - Defaults: `uv` / `repo` runtimes default to `pure`; `system` runtimes default to `impure` unless explicitly marked `assumed: pure`.
  - **Three-level `manifest.json` `meta.hermeticity`:** derived automatically as `"pure"` (pure `uv`/`repo` with no externals), `"assumed-pure"` (uses `system` or `externals`, all explicitly declared `assumed: pure`), or `"impure"` (`system` without `pure` override, or any external declared `assumed: impure`).
  - **`impure` sealing & `pkg_id` semantics:** An `impure` package **disables input-only Store cache-hit short-circuit** (while still honoring the same-Draft `draft run` witness so a single slow run is not executed twice), and **folds the produced `out/` content tree hash into `pkg_id`** — ensuring distinct outputs from re-running an impure tool produce distinct `pkg_id`s without colliding with prior immutable Store packages, while byte-identical outputs still deduplicate idempotently.

### 3. Optional `doCheck` self-verification gate & Role boundaries (Q3, Q6, Q7)

- **Optional `check.py` (unhashed reserved root file) — additive refinement to ticket `03`:**
  - Adds optional `check.py` to the closed set of reserved package root entries (`spec.yaml`, `manifest.json`, `config/`, `scripts/`, `out/`, `README.md`, `check.py`).
  - `check.py` stays **outside `pkg_id`** (matching `README.md` and preserving `spec.yaml` + `scripts/` as 100% pure compute-determining inputs). Fixing a typo or tightening an assertion in `check.py` after a 20-minute `draft run` does **not** invalidate `.run-witness.json` or trigger a re-run.
  - `check.py`'s SHA-256 and compact execution receipt (`{ script_sha256, exit_code, duration_ms, stdout_tail, stderr_tail, checked_at }`, truncated tails e.g. 4 KB) are stored inline in `manifest.json` under non-hashed `self_check` (no `checks/` subdirectory, avoiding Win32 `MAX_PATH` bloat) and tamper-verified by `Doctor`.
  - Hosted built-in pre-validators (e.g., `ppu-pipeline validate`) remain in `Hosted` `commands:`; post-build assertions for either `Hosted` or `Scripted` packages use `check.py`.
- **Role boundaries & execution timing:**
  - `Source` packages enter `<case>/store/` directly via `ingest` (no `Draft`, no `doCheck`).
  - `Build` and `Verify` packages share the **exact same** `Draft → draft run → check.py (optional) → seal` lifecycle.
  - **Non-empty `out/` invariant:** Both `Build` and `Verify` packages MUST produce at least one file inside `out/` before `seal` succeeds (even purely numeric `Verify` checks write a `report.md` or `summary.json` into `out/`).
  - `draft run` defaults to compute-only (with optional `--check` flag); `seal` **always** runs `check.py` when present and aborts on non-zero exit while keeping the Draft intact.

### 4. No OS-level permission locks & 4-step atomic `seal` commit (Q4, Q8)

- **No OS ACL / permission lock at `seal`:** `seal` intentionally omits `icacls (OI)(CI)(RX)` / `chmod -R a-w` so sealed Store directories remain frictionless to copy across OSes (e.g., copying packages to delegate tasks) without NTFS ACL headaches. Store immutability is upheld by CLI write guardrails and `Doctor` full SHA-256 verification.
- **4-step atomic commit order:**
  1. **Pre-flight:** verify closed root entry set (no stray files), clean external repos (`uv`/`repo`), and Store cache-hit short-circuit (`pure`/`assumed-pure`).
  2. **Execute & `doCheck` in Draft:** run Recipe cleanly if witness missed, verify non-empty `out/`, then run optional `check.py` against Draft `out/`. Any failure aborts cleanly with Draft, `out/`, and `.run-witness.json` preserved intact for in-place fixes.
  3. **Staging assembly + atomic rename:** assemble `<case>/store/.staging-<slug>-<pid>/` (copying/moving reserved package entries, excluding `work/`, `.draft.json`, `.run-witness.json`, and writing `manifest.json`), then atomically `rename` to `<case>/store/<slug>-<short8>/`.
  4. **Retire Draft:** delete `<case>/drafts/<slug>/` strictly **after** the atomic `rename` succeeds. Any crash-leftover `store/.staging-*` directories are flagged by `Doctor` for cleanup.

### 5. `--from <pkg_id>` seeding & `--detach` semantics (Q5)

- **Copied payload:** `draft new --from <pkg_id>` copies `spec.yaml`, `config/`, `scripts/`, and optional `check.py` — **explicitly excluding `README.md`** so stale narrative prose from an earlier attempt is never silently carried forward.
- **Cross-Case seeding:** `--from` accepts packages from other Cases (including future `delivery:` / `current:` references) and automatically runs `Closure Copy` to populate any upstream `inputs` closures missing from the target Case's `store/`.
- **`revised_from` default vs. `--detach`:**
  - By default, `--from` writes `revised_from: <source_pkg_id>` into `.draft.json` (sealed into `manifest.json` `meta.revised_from`), signaling an **iterative retry / refinement along the same task thread** so the Viewer folds earlier unreferenced tries under a `+N` cluster pill without adding data-lineage depth.
  - Passing **`--detach`** omits `revised_from` completely. Use `--detach` when borrowing an older package's Recipe strictly as a **starting template for an independent new branch or orthogonal scenario** (e.g., cloning Kangping's PPU setup to start a brand-new tariff/layout branch) so the Viewer treats it as its own standalone lineage instead of collapsing the source package into its `+N` prior-tries cluster.

### Handoff notes to downstream tickets

- [05 — Decide Build vs. Verify boundaries and cross-workdir Closure Copy](05-build-vs-verify-and-closure-copy.md): `Verify` shares the identical Draft/`seal`/non-empty-`out/` lifecycle as `Build`; `Closure Copy` is also invoked automatically by cross-Case `draft new --from`.
- [07 — Prototype PPU end-to-end walkthrough in v5 package model](07-ppu-end-to-end-prototype.md): exercise `impl.externals` (e.g., HydroSim / Excel COM purity assumptions), `draft run` witness fast-seal, and unhashed `check.py` recovery without re-running compute.
- [08 — Decide Delivery-first visualization contract, CLI coexistence, and permanent freeze governance](08-visualization-and-governance-handoff.md): document `--detach` prominently in the CLI reference & user guide (contrasting iterative retry vs. template-fork usage), surface 3-level `meta.hermeticity` (`pure` / `assumed-pure` / `impure`) in Viewer node inspection, and include `check.py` parity + leftover `store/.staging-*` detection in `Doctor`.
