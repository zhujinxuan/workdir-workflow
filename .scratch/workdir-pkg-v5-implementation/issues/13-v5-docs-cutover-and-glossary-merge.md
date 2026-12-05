# 13: Final v5 docs cutover and Effort Glossary merge

**Type:** feature
**What to build:** Execute the final atomic documentation and workspace cutover once the entire `wpkg` CLI, `Viewer`, `tsc --noEmit`, and v5 test suites pass — rewriting `workdirs/AGENTS.md`, `workdir-workflow/SKILL.md`, `commands/`, and `CONTEXT.md` while demoting frozen v1–v4 terms into `references/v4-frozen-glossary.md`.

**Blocked by:** 12 — End-to-end PPU walkthrough smoke suite & Windows conformance

**Status:** ready-for-agent
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [ ] Rewrite `C:/Users/zhu_j/workspace/workdirs/AGENTS.md` in full for v5 (`Case` production, `wpkg` 4-group CLI, `Source Blob Cache`, `deliveries/`, `check.py` / `Verify`, Permanent Freeze rule for existing v1–v4 `workdir-dag.yaml` trees, and remove the retired `http://127.0.0.1:12721` UI reference), without modifying any project subdirectories under `workdirs/`.
- [ ] Rewrite `workdir-workflow/SKILL.md` and `workdir-workflow/commands/` in full for `wpkg` (`project`/`case`/`pkg`/`blob`), explicitly retaining `workdir` in `SKILL.md` description as the skill trigger keyword while unifying domain prose on `Case`, documenting `<pkg_ref>` (`delivery:`, `current:`), `--detach`, `wpkg project retitle`, and the authoring preference for lightweight read-only self-review formats (`CSV`/`Parquet`/`HTML`/`PNG`/`Markdown`/`PDF`) over `.xlsx`/`.docx`.
- [ ] Merge `.scratch/workdir-pkg-v5/glossary.md` into `workdir-workflow/CONTEXT.md` per its post-implementation merge & retirement plan, and publish frozen v1–v4 terms to `references/v4-frozen-glossary.md` (with zero `migrate`/`convert` restoration).
- [ ] Run final verification across the full test suite (`bun test`, strict `tsc --noEmit`, and opt-in `rustfs` conformance when mounted) and confirm zero stray untracked files or broken doc links.
