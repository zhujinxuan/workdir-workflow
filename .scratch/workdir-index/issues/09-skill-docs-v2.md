# 09 — Skill docs v2: SKILL.md, commands, FORMAT-SPEC, migration guide

**What to build:** Rewrite the agent-facing surface around the CLI: SKILL.md (core concept now includes statuses/tasks/the index service; the MUST-NOT-hand-edit rule for dag.yaml/tasks.yaml), commands/workdir-*.md (new-step/revise-step/current-step/lint-step all route through the CLI), references/FORMAT-SPEC.md v2 (list-form steps blessed, statuses, superseded_by, tasks.yaml, publish/ convention, skill: tags), references/migration.md (write-scope rule first: only dag.yaml + step *.md may change; lazy migrate usage), and lint-step checklist additions (dag parses, valid statuses, skill: tag present warning, legacy non-padded names are notes not errors).

**Blocked by:** 02 — CLI mutations (docs describe the real CLI surface)

**Status:** resolved

## Answer

Rewrote SKILL.md (CLI table, hard rule, core concepts), all four commands (CLI-backed workflows), FORMAT-SPEC.md v2 (dag v2 + tasks.yaml + legacy read), new references/migration.md (write-scope rule first), extended step-lint.md with v2 machine-state checks. Gap found and fixed during docs: the CLI had no way to record inputs/outputs changes, so revise-step would have forced hand-edits — added `workdir io <step> [--inputs|--outputs|--adhoc|--rm a;b]` (updateIo in mutate.ts), smoke-tested, event kind `io-changed` added to spec.

- [ ] Every command an agent needs is documented with its exact CLI invocation
- [ ] FORMAT-SPEC v2 matches the implemented schema exactly (no drift between docs and code)
- [ ] migration.md leads with the write-scope hard rule
- [ ] SKILL.md states: agents never hand-edit dag.yaml/tasks.yaml; README.md is the only hand-edited file
