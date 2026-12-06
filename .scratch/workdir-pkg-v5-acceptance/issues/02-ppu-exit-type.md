# 02 — PPU walkthrough fixture uses a widened exit type

Type: Bug
Status: resolved

The integration pre-docs typecheck reports TS2769 in `tests/12-ppu-walkthrough.test.ts`: the expected exit code is typed as `number`, but the parsed CLI envelope exposes only `WpkgExitCode`. The full runtime suite already passed.

- [x] Use the exported CLI exit-code type in the walkthrough fixture, without a cast.
- [x] Verify with `bunx tsc --noEmit` in the isolated worktree.

The fixture now accepts `WpkgExitCode` in its command options. `bunx tsc --noEmit` exited 0 after a frozen dependency install; no runtime tests were rerun for the type-only fix.
