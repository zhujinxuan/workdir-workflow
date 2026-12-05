# 01: Governance baseline, clean-slate v4 removal, strict TS + `@stricli/core` `wpkg` scaffold, and frozen v1–v4 hard refusal

**Type:** feature
**What to build:** Tag the pre-v5 repository state as `v4-frozen`, codify the Permanent Freeze Invariant and v5 Store/Viewer architecture in ADRs (`0009` and `0010`) and repo governance docs, remove retired v4 runtime code and legacy tests for clean v5 TDD, enforce strict TypeScript + Zod `.strict()` validation, scaffold the 4-group `wpkg` CLI (`project`, `case`, `pkg`, `blob`) with `wpkg case new`, and enforce Exit-2 hard refusal on frozen v1–v4 directories.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [ ] Create lightweight/annotated git tag `v4-frozen` on the pre-v5 snapshot commit before deleting any v4 runtime files.
- [ ] Publish `ADR-0009` (Permanent Freeze Invariant, superseding `ADR-0008`), `ADR-0010` (v5 Immutable Store, `Source Blob Cache`, & Ephemeral Read-Only `Viewer`, evolving `ADR-0005`), and add `## Format Governance (Permanent Freeze Invariant)` to `workdir-workflow/AGENTS.md` (without touching `workdirs/AGENTS.md` or `SKILL.md` yet).
- [ ] Remove retired v4 write/convert/old-writer source modules and legacy v4 test suites so `bun test` and `tsc --noEmit` run exclusively against v5.
- [ ] Enable `strict: true`, `noUncheckedIndexedAccess: true`, and `exactOptionalPropertyTypes: true` in TypeScript configuration, banning `any` and unsafe `as` casts in production code.
- [ ] Wire `@stricli/core` + `zod` into the single `wpkg` CLI entrypoint exposing all four top-level command groups (`project`, `case`, `pkg`, `blob`), Zod `.strict()` config loading (`wpkg.config.json`), `--json` single-document output, and exit code mapping (`0` ok, `1` doctor/self-check, `2` usage/validation/v1–v4 refusal, `3` precondition/dirty-repo/mirror-offline, `4` IO/corrupt-state).
- [ ] Implement `wpkg case new <slug> --project <p>` creating `<defaultRoot>/<p>/<YYYY-MM-DD>-<slug>/{drafts/, store/}` over isolated temporary roots without ever touching real `workdirs/` project directories.
- [ ] Implement the frozen v1–v4 guard: any `wpkg` command executed inside or targeting a directory containing `workdir-dag.yaml` exits `2` with zero disk writes, zero v4 parsing, and clear re-ingest guidance.
- [ ] Add v5 CLI subprocess tests covering `case new`, `--json`/exit codes, invalid config rejection, and frozen v1–v4 hard refusal, passing `bun test` and `tsc --noEmit`.
