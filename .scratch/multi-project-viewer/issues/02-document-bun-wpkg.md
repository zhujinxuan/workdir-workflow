# 02 — Document both wpkg invocations

Type: task
Status: resolved

Update the workdir workflow skill and related current v5 user-facing usages to prefer the installed `bun-wpkg` command or use `bun` with an absolute path to `src/cli/wpkg.ts`. Do not change command semantics or rewrite historical records.

Both `bun-wpkg --help` and `bun` with the absolute entrypoint path returned CLI help; the latter was run outside the skill directory.
