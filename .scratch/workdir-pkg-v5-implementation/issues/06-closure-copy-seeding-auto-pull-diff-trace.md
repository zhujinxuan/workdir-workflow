# 06: Cross-Case `Closure Copy`, `--from`/`--detach` seeding, transparent auto-pull, depth advisories, `diff`, and `trace`

**Type:** feature
**What to build:** Enable safe cross-Case reuse (`Closure Copy` and `--from`/`--detach` Draft seeding), transparent `Source` auto-hydration when online mirrors are available, shallow compute-depth advisories (`> 4`), and CLI `diff` / `trace` inspection tools.

**Blocked by:** 03 — `Source Blob Cache` mirrors and `wpkg blob` CLI; 05 — `Run Witness`, `Purity Assumption`, and `Self-Check`

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Implement strict verbatim `wpkg case copy <pkg_ref>` copying target `Package` and its transitive `inputs` closure into the consuming Case's `store/` with identical `pkg_id`s, excluding `revised_from` trial siblings, pulling attached `Verify` only when explicitly targeted, re-hardlinking `Source` files via `.wpkg-blobs/`, and prohibiting fake-`Source` flattening.
- [x] Extend `wpkg pkg draft new --from <pkg_ref> [--detach]` to seed `spec.yaml`, `config/`, `scripts/`, and `check.py` (strictly excluding `README.md`), invoke `Closure Copy` automatically for missing cross-Case upstream inputs, and record `revised_from` by default unless `--detach` is passed.
- [x] Wire transparent online auto-pull whenever `draft run`, `seal`, or `case copy` encounters a `Dehydrated Source` while at least one mirror is online (failing with Exit 3 and clear mount guidance when all mirrors are offline).
- [x] Compute exact `Shallow Lineage` depth (`Source = 0`, `Build = 1 + max(input depths)`, `Verify` adds `0` hops) and emit a non-blocking advisory at `seal` whenever `depth(Build) > 4`.
- [x] Implement `wpkg pkg diff <pkgA> <pkgB>` (close-relative 3-way `manifest.json` comparison inspecting `hashes.{inputs, spec, impl}` first and expanding only changed `identity.*` sub-trees) and `wpkg pkg trace <pkg_ref>` (upstream lineage traversal with depth and `hermeticity`).
- [x] Verify via CLI tests: cross-Case `Closure Copy` preserves `pkg_id` and deduplicates `Source` hardlinks; `--detach` omits `revised_from`; dehydrated `Source` auto-pulls cleanly online and exits `3` offline; `depth = 5` warns without blocking; 3-way `diff` isolates changed section(s).

**Evidence (Windows):** `bun test tests/06-closure-copy-seeding-diff-trace.test.ts` — 4 passed, 0 failed (101 assertions); `bunx --no-install tsc --noEmit` — exit 0. Temporary-workdir CLI cases additionally cover both `delivery:` and `current:` references for copy, seeding, diff, trace, and blob pull. Integration `af86da2` was reconciled in `6e82b78`.
