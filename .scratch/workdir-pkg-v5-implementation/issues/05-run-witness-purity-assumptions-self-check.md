# 05: `Run Witness` fast-seal, per-package `Purity Assumption`, and unhashed `check.py` (`Self-Check`)

**Type:** feature
**What to build:** Eliminate redundant re-runs via CLI-signed `Run Witness` fast-sealing, enforce per-package `impl.externals` purity assumptions (`pure`, `assumed-pure`, `impure`), and wire optional unhashed `check.py` self-verification into `draft run --check` and `seal`.

**Blocked by:** 04 — Single-shot `Draft`, `Hosted`/`Scripted` Runner (`V5_CONTEXT`), terminal `Verify`, and atomic `Seal`

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Define `zod` `.strict()` schema for `.run-witness.json` and `manifest.json` `self_check` receipts, plus `impl.externals` purity entries (`{ name, assumed: pure | impure, version?, binary_sha256? }`).
- [x] Record `.run-witness.json` on clean `draft run` and enforce the 3-tier `seal` decision: (1) `pure`/`assumed-pure` Store cache hit, (2) clean-witness fast-seal when resolved `identity` and `out/` bytes match bit-for-bit, (3) clean re-execution fallback whenever witness is absent, stale, dirty-repo, or invalidated by manual edits (zero `--trust-out`).
- [x] Derive `meta.hermeticity` (`pure`, `assumed-pure`, `impure`) automatically from runtime kind and `impl.externals`; for `impure` packages, disable input-only Store cache short-circuits and fold the `out/` content-tree hash into `pkg_id` while still honoring same-Draft `Run Witness` fast-seal.
- [x] Support optional unhashed `check.py` (`doCheck`) executed via `draft run --check` and unconditionally at `seal` (aborting with Draft and `Run Witness` intact on non-zero exit), persisting `{ script_sha256, exit_code, duration_ms, stdout_tail, stderr_tail, checked_at }` inside `manifest.json` `self_check` without altering `pkg_id`.
- [x] Verify via CLI subprocess tests: editing `check.py` after `draft run` does not trigger compute re-execution; failed `check.py` preserves Draft; `impure` re-runs with different output bytes yield distinct `pkg_id`s; `pure` cache hits reuse existing Store packages idempotently.

## Comments

Resolved on `feat/workdir-pkg-v5` (commit `b89fc6e`, merged). `bunx tsc --noEmit` exit 0; `bun test` 30 pass, 0 fail.
