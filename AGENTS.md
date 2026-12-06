# workdir-workflow — agent config

## Agent skills

### Issue tracker

Issues and specs live as local markdown under `.scratch/` (no git remote). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` at the repo root + `docs/adr/`. See `docs/agents/domain.md`.

### Tracker routing rules (apply every session, no prompt needed)

- **User reports a bug or asks for a change** → create a ticket FIRST under `.scratch/<feature>/issues/NN-<slug>.md` (`Type:` + `Status:` lines), then fix, then set `Status: resolved`. One file per issue — never one combined file.
- **A feature idea is settled** → publish its spec to `.scratch/<feature>/spec.md` before implementation; split work into numbered tickets with `Blocked by:` edges.
- **Commits reference tickets** — message includes the ticket numbers (e.g. `tickets 05-07`). Applies once this folder is under git.
- **Hard-won decisions** (hard-to-reverse, cross-session) → ADR in `docs/adr/`; routine bugfixes stay in tickets only.
- **New domain terms get resolved** → update `CONTEXT.md` glossary.

## Format Governance (Permanent Freeze Invariant)

Every major `workdir-workflow` format version permanently freezes all prior-version directories read-only. Agents MUST NEVER design, propose, or implement `migrate`, `convert`, or backward-compatible writes to frozen v1–v4 `workdir-dag.yaml` trees (see `ADR-0009`).

The active runtime is v5 `wpkg`: read [SKILL.md](SKILL.md) for workflows and [CONTEXT.md](CONTEXT.md) for terms. Prior-format specifications and ADRs are historical where superseded. Keep tests on isolated roots/config; never exercise CLI changes against production Cases or frozen trees.
