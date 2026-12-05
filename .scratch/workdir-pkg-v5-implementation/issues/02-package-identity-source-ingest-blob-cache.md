# 02: Canonical `Package Identity` (RFC 8785 JCS), copy-only `Source` `ingest`, and local `Source Blob Cache`

**Type:** feature
**What to build:** Define strict Zod schemas and canonical RFC 8785 JCS identity hashing for Store Packages, and deliver end-to-end `wpkg pkg ingest` so external raw inputs enter `<case>/store/<slug>-<short8>/` non-destructively while deduplicating file bytes into the machine-local read-only `Source Blob Cache` via NTFS Hardlinks.

**Blocked by:** 01 — Governance baseline, clean-slate v4 removal, strict TS + `@stricli/core` `wpkg` scaffold, and frozen v1–v4 hard refusal

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Define `zod` `.strict()` schemas and inferred TypeScript types for `spec.yaml` (JSON-compatible YAML subset only) and `manifest.json` (`schema: "workdir-pkg-manifest/v5"`, `pkg_id`, `identity`, `hashes.{inputs, spec, impl}`, `meta.{slug, created_at, created_host, origin_workdirs_root, origin_case, revised_from, git_branch, ingested_from, hermeticity}`, `outputs`, optional `self_check`, optional `extensions`).
- [x] Implement RFC 8785 (JCS) canonical JSON serialization, POSIX-sorted cross-OS tree hashing (ignoring `mtime`, permissions, and host paths), three-way sub-digests (`hashes.inputs`, `hashes.spec`, `hashes.impl`), `pkg_id` derivation, `short8` collision auto-extension (`12`/`16`), and unique-prefix `<pkg_ref>` resolution.
- [x] Implement copy-only `wpkg pkg ingest <slug> --from <path>` preserving relative directory structure (single-file ingest lands at `out/<filename>`), guaranteeing zero `--move` or deletion of source files, and deduplicating identical `pkg_id`s idempotently inside `<case>/store/`.
- [x] Materialize `Source` `out/` files through `<workdirs-root>/.wpkg-blobs/sha256/<aa>/<bb>/<full-64-hex>` marked read-only (`+R` / `0444`), using NTFS Hardlinks on the same volume (falling back cleanly across volumes) and committing Store directories atomically via `.staging-*` rename.
- [x] Verify via CLI subprocess tests against temporary roots: repeated ingests of identical bytes share one blob inode (`nlink > 1` / zero extra bytes), `+R` blocks accidental in-place file writes, YAML comments/key-order do not alter `pkg_id`, and original source paths remain untouched.

## Comments

Resolved on `feat/workdir-pkg-v5` (commit `131d49e`, merged). `bunx tsc --noEmit` exit 0; `bun test` 13 pass, 0 fail.
