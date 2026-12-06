# 13: Final v5 docs cutover and Effort Glossary merge

**Type:** feature
**What to build:** Execute the v5 documentation cutover after implementation verification: draft the workspace instructions in-repo and update `SKILL.md`, `commands/`, and `CONTEXT.md`. Demote frozen v1–v4 terms to `references/v4-frozen-glossary.md`.

**Blocked by:** 12 — End-to-end PPU walkthrough smoke suite & Windows conformance

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Rewrite the workspace instructions for Case production, the four `wpkg` groups, the Source Blob Cache, `deliveries/`, Self-Check vs. Verify, and Permanent Freeze. The approved target is the [workspace instructions draft](../workdirs-AGENTS.v5.md); no live workspace or project was accessed.
- [x] Cut over [the skill](../../../SKILL.md), its command playbooks and scenario guidance to v5. Retain `workdir` as the trigger; document `<pkg_ref>` including `delivery:` and `current:`, `--detach`, Retitle, and lightweight read-only self-review formats.
- [x] Merge the effort glossary into [CONTEXT.md](../../../CONTEXT.md) and publish the [frozen glossary](../../../references/v4-frozen-glossary.md). Historical material is labeled as such; there is no migration or conversion path.
- [x] Qualify the cutover against the passing implementation suite and verify documentation links and CLI syntax. The final integrated full-suite rerun is owned by the integration agent.

## Evidence

- Pre-docs implementation: `bun test` passed 70 tests across 14 files with 1,391 assertions, including opt-in live RustFS conformance; no conformance-prefix leftovers. Strict typecheck passed at `cba3e66` ([PPU fixture type-only fix](../../workdir-pkg-v5-acceptance/issues/02-ppu-exit-type.md)).
- Docs worktree: repository-relative link check passed across the active documents and archival pointers; the four-group command tree, fenced examples and flags were checked against runtime `--help` without executing production commands. The only untracked files before commit were intended cutover documents.
- No real workspace, existing Cases, frozen trees, live skill installation, or skill benchmark was touched by this ticket.
