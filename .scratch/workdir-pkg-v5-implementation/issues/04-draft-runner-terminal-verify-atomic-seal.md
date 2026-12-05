# 04: Single-shot `Draft`, `Hosted`/`Scripted` Runner (`V5_CONTEXT`), terminal `Verify`, and atomic `Seal`

**Type:** feature
**What to build:** Deliver the complete mutable `Draft` workspace (`drafts/<slug>-<draft6>/`), thin CLI Runner for `Hosted Mode` and `Scripted Mode` across `uv`/`repo`/`system` runtimes, secret pre-flight checks, strict terminal-leaf `Verify` enforcement, and 4-step atomic `Seal` into `<case>/store/`.

**Blocked by:** 02 — Canonical `Package Identity`, copy-only `Source` `ingest`, and local `Source Blob Cache`

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Define `zod` `.strict()` schemas for `.draft.json`, `V5_CONTEXT` (`work/.v5-context.json`), and runtime descriptors (`uv`, `repo`, `system` resolved by logical `repo_id`).
- [x] Implement `wpkg pkg draft new`, `draft list`, and `draft discard` using concurrent-safe `drafts/<slug>-<draft6>/` directories, bare `<slug>` resolution when unambiguous (requiring `<slug>-<draft6>` on collision), and ignored `work/` scratch space.
- [x] Implement thin CLI Runner execution (`wpkg pkg draft run` and `seal` execution fallback) supporting `Hosted Mode` ordered explicit `argv` placeholders (`{inputs.<slot>}`, `{config}`, `{out}`, `{params.<key>}`) and `Scripted Mode` (`entrypoint` + `V5_CONTEXT` + `scripts/` tree hash ignoring `__pycache__/`, `*.pyc`, `.venv/`).
- [x] Enforce pre-flight checks before canonical runs and `seal`: `impl.env_required` variable presence/non-emptiness (never writing secret values or hashes to `spec.yaml`/`manifest.json`), git-clean requirement on `uv`/`repo` checkouts at `seal` (no `--allow-dirty`), closed package-root stray-file fail-fast guard, non-empty `out/` invariant, and strict terminal-leaf `Verify` rule (no `Build` or `Verify` may consume a `Verify` in `inputs`).
- [x] Implement 4-step atomic `wpkg pkg seal`: pre-flight → clean run → staging assembly (`store/.staging-<slug>-<pid>/`) + atomic rename to `store/<slug>-<short8>/` (no OS NTFS ACL locks) → immediate Draft deletion.
- [x] Verify full `Draft → draft run → seal` flows across `Hosted` and `Scripted` modes, dirty-repo refusal, stray-file refusal, terminal-leaf `Verify` refusal, and missing `env_required` failure via CLI subprocess tests.

## Comments

Resolved on `feat/workdir-pkg-v5` (commit `ac07a6b`, merged). `bunx tsc --noEmit` exit 0; `bun test` 18 pass, 0 fail.
