# 03 — `workdir migrate` (lazy, write-scope limited)

**What to build:** `workdir migrate [--all]` rewriting legacy dag.yamls (v1-map and v1-list) to v2. **Write-scope hard rule:** only the workdir-root dag.yaml may change; step folder names/paths and every non-md file stay untouched (QGIS and other apps reference those paths). Step ids carry over verbatim, including non-padded legacy names like `step-0-raw-data`. All input/output paths carry over verbatim (absolute, cross-workdir, `(copied)` annotations preserved).

**Blocked by:** 01 — CLI scaffold

**Status:** resolved

- [x] Migrating a v1-map fixture and a v1-list fixture yields valid v2 dag.yamls with identical step ids and paths
- [x] Safety test: after migrate, every non-md file byte-identical, every folder name identical, only dag.yaml differs
- [x] `migrate --all` over a fixture root migrates each legacy workdir and skips already-v2 ones
- [x] `bun test` green

## Answer

Added `src/core/migrate.ts` (`migrateWorkdir`) and the `workdir migrate [--workdir path] | migrate --all [--root name|path]` CLI in `src/cli/workdir.ts`. `migrateWorkdir` parses with the existing `parseDag` (which already defaults legacy statuses to `done` and preserves step ids/paths verbatim), then re-serializes canonical v2 — writing **only** `dag.yaml`. `--all` scans a root's immediate subdirectories (default: every configured root), migrates each legacy workdir, and skips v2. `tests/migrate.test.ts` covers v1-map and v1-list verbatim-ids/paths (including absolute + `(copied)`), v2 no-op, `--all` over a fixture root, and the mandatory safety test (non-md files byte-identical, folder names identical, only `dag.yaml` differs).
