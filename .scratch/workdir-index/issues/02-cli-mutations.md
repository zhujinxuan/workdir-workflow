# 02 — CLI mutations: status, supersede, tasks, meta

**What to build:** The remaining CLI mutation commands: `step-status <step> <status>`, `supersede <old> <new>`, `task add|move <step> ...`, `tag add|rm <tag>`, `title <text>`, `archive [--off]`. Every mutation writes atomically (tmp+rename), then fire-and-forget POSTs `/api/workdirs/{id}/touch` (~300ms timeout, never throws — service down loses liveness, never state). Tasks live in per-step tasks.yaml with ids unique within the step.

**Blocked by:** 01 — CLI scaffold

**Status:** resolved

- [x] Each command round-trips through the CLI against a temp fixture root: yaml on disk reflects the mutation, `updated` stamps set
- [x] `supersede step-02 step-05` sets `superseded_by: step-05` on the old step
- [x] task add then move doing→done leaves tasks.yaml with correct status order-preserving
- [x] Touch POST is attempted after each mutation; with no server listening, the command still exits 0 and state is correct
- [x] `bun test` green

## Answer

Added `setStepStatus`, `supersede`, `taskAdd`, `taskSetStatus`, `addTag`, `rmTag`, `setTitle`, `setArchived` to `src/core/mutate.ts` — all atomic-write + `updated` stamps and drift-refusal (a drifted dag.yaml never mutates). Tasks use per-step `tasks.yaml` with ids `t1`, `t2`, … (max numeric suffix + 1). Wired each as a CLI subcommand in `src/cli/workdir.ts` with the right touch event kind (`step-status`, `superseded`, `task-add`, `task-move`, `tags-changed`, `title-changed`, `archived-changed`). `tests/mutate.test.ts` covers round-trips, supersede, task order-preservation, dedupe/rm, title/archive toggles, invalid-status rejection, and a touch-tolerance run (no server → exit 0 + correct state).
