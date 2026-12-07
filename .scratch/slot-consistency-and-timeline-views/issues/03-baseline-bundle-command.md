Type: task
Status: resolved
Blocked by: 02

# 03: Baseline bundle Build helper (`wpkg project slot bundle`)

Spec: [../spec.md](../spec.md#3-baseline-bundle-package-helper-ticket-03)

## Scope

1. **Bundle Manifest Schema** (`src/schemas/delivery.ts` or `src/schemas/bundle.ts`):
   - Define `workdir-baseline-bundle/v5` (`out/bundle.yaml`) schema listing:
     - `schema: "workdir-baseline-bundle/v5"`
     - `created_at`
     - `mode: "manifest" | "copy"`
     - `members`: array of `{ name, pkg_id, role, title, origin_case, slug, outputs: [{ path, size, sha256 }] }`

2. **Core & CLI** (`src/core/slot-bundle.ts`, `src/cli/wpkg.ts`):
   - Command: `wpkg project slot bundle --case <case> --slug <slug> --member <name>=<pkg_ref>... [--title <title>] [--copy] [--slot <slot> --note <rationale>] [--allow-divergence --reason <text>] [--project <name>] [--json]`.
   - Requires explicit `--case` or infers from `cwd` when inside a Case; refuses if no Case can be resolved (never silently creates a Case).
   - Validates all member refs are sealed `build` or `source` (rejects `verify`). Does NOT require members to have been dispatched.
   - Runs Ticket 02 consistency check across members (and cross-slot if `--slot` is passed) before sealing.
   - Performs Closure Copy for any cross-Case member Packages into the target Case's `store/` to keep the Case self-contained.
   - Authors and seals a standard immutable `Build` Package in the target Case whose `spec.yaml` declares all members under `inputs` and whose `out/bundle.yaml` records the manifest (plus materialized files under `out/<member>/` when `--copy` is set).
   - If `--slot <slot>` is provided, updates that Current Slot atomically via `setCurrentSlot`.

3. **Tests**:
   - Thin manifest bundle across multiple Cases (verifying Closure Copy, Self-contained Case `doctor`, `out/bundle.yaml` contents, and standard `Build` identity).
   - `--copy` materialization mode.
   - Consistency block and `--allow-divergence --reason` override.
   - Rejecting `verify` members and refusing when no `--case` / Case cwd is given.

## Acceptance Criteria

- Produces a 100% standard v5 `Build` Package that passes `wpkg case doctor` and `wpkg project doctor`.
- Default mode writes only `out/bundle.yaml` without duplicating large member bytes (e.g. GPKGs).
- Optional `--copy` materializes member files under `out/<member>/`.
- All tests pass.
