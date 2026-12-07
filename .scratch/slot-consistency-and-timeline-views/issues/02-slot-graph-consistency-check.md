Type: task
Status: resolved

# 02: Intra-slot and cross-slot graph consistency check

Spec: [../spec.md](../spec.md#2-graph-consistency-check-intra-slot--cross-slot-ticket-02)

## Scope

1. **Core Consistency Analyzer** (`src/core/slot-consistency.ts`):
   - Read-only analyzer over a Project's Store Packages (`manifest.json`).
   - Accepts a set of named roots (e.g. candidate bundle members, or candidate Slot target + all other active Current Slots).
   - Walks transitive `identity.inputs` closures for each root.
   - Detects divergence between distinct `pkg_id`s across roots:
     - `revised_from_chain`: two distinct `pkg_id`s share the same `revised_from` ancestry chain.
     - `origin_case_slug`: two distinct `pkg_id`s share the same `meta.origin_case` and `meta.slug`.
   - For each finding, compares `manifest.outputs` of both Packages and computes:
     - `outputsEqual: boolean` (exact match on relative path + sha256)
     - `diffSummary`: `{ onlyInLeft, onlyInRight, modified }` (relative paths) so the user/agent can immediately see whether the divergence is cosmetic/wrapper-only or content-changing.

2. **Schema & `slot set` Integration** (`src/schemas/delivery.ts`, `src/core/delivery.ts`, `src/cli/wpkg.ts`):
   - Add optional `divergence_override: { acknowledged_at, reason, finding_count }` to `SlotYamlSchema` (backward-compatible).
   - Integrate consistency check into `setCurrentSlot`:
     - Checks both the target Package's internal input closure and cross-slot consistency against all other active Current Slots.
     - On findings without `--allow-divergence`: fails with `EXIT_PRECONDITION` and prints structured diagnostics (including `outputsEqual` and diff paths).
     - With `--allow-divergence --reason <text>`: proceeds and records `divergence_override` in `slot.yaml` (requires non-empty `--reason`).
   - Add read-only CLI command `wpkg project slot check [--slot <name>] [<pkg_ref...>] [--project <name>] [--json]` for dry-run inspection.

3. **Tests**:
   - Divergence on `revised_from` chain (both identical outputs and differing outputs).
   - Divergence on `origin_case + slug` without `revised_from`.
   - Default block + `--allow-divergence --reason` pass-through and persistence in `slot.yaml`.
   - Clean pass when members/slots share exact upstream `pkg_id`s.

## Acceptance Criteria

- `wpkg project slot set` blocks on intra-slot or cross-slot divergence by default with clear output-parity diagnostics.
- `--allow-divergence --reason "..."` explicitly overrides and records the acknowledgement in `slot.yaml`.
- `wpkg project slot check` runs read-only and returns structured findings in `--json` mode.
- All tests pass.
