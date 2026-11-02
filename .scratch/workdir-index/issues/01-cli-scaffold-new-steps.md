# 01 — CLI scaffold: `workdir new` + `workdir new-step`

**What to build:** The package scaffold (package.json, tsconfig, workdir.config.json with the four settled roots, port 12721, activeDays 7) plus the `workdir` CLI's first two commands. `workdir new <case> --root <root> [--skill s]` creates a dated workdir with a v2 dag.yaml; `workdir new-step <name> [--inputs ...] [--skill s]` creates `step-NN-name/` with the next number allocated by atomic mkdir, scaffolds README/step-lint/tasks.yaml, and appends the step to dag.yaml (status `in-progress`, `updated` set). Core module exposes parse (v2 + legacy v1-map + v1-list read-only) and serialize with stable key order.

**Blocked by:** None — can start immediately

**Status:** resolved

## Answer

Implemented: package scaffold (Bun+TS, deps yaml+zod), `src/core/{schema,parse,serialize,mutate,fsutil,config,touch}.ts`, `src/cli/workdir.ts` with `new`/`new-step`/`status`. Three-format parse (v2/v1-list/v1-map) with drift notes; legacy statuses inferred `done`; NN allocated by exclusive mkdir over dirs AND dag ids; mutations rewrite dag.yaml as v2 atomically. 6/6 boundary tests green (`bun test`).

- [ ] `workdir new` then two `workdir new-step` calls in a temp root produce step-00/01/02 dirs and a valid v2 dag.yaml (verified by parsing it back)
- [ ] Parallel new-step invocations never allocate the same NN (atomic mkdir)
- [ ] `--skill greedy-turbine-select` unions `skill:greedy-turbine-select` into workdir tags (dedup on repeat)
- [ ] Legacy v1-map and v1-list fixture dag.yamls parse into the same in-memory shape (list-form, verbatim ids)
- [ ] `bun test` green for the above via CLI invocation against temp fixture roots
