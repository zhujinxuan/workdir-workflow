/**
 * Shared refusal helpers — one home per refusal text instead of verbatim
 * copies across v4/results/reviews/doctor/delivery/CLI (standards review:
 * duplicated-code findings). Pure lookups and message builders; no I/O.
 */
import { UsageRefusedError } from './contract.ts';
import type { AxisSpec, DagFileV4 } from './schema.ts';

/** v4 commands refuse legacy roots with the conversion instruction (exit 2). */
export class LegacyRootRefusedError extends UsageRefusedError {}

/** The canonical legacy-root refusal text (spec §7/§8, ADR-0008). */
export function legacyRootRefusalText(workdirDir: string): string {
  return `workdir-dag.yaml is a legacy (v1/v2/v3) root — v4 commands require conversion first: workdir convert --workdir ${workdirDir}`;
}

/** Throw the legacy-root refusal for one workdir. */
export function refuseLegacyRoot(workdirDir: string): never {
  throw new LegacyRootRefusedError(legacyRootRefusalText(workdirDir));
}

/** The one "no such axis" lookup guard: refuse with the registered axes. */
export function findAxisOrRefuse(dag: DagFileV4, axisId: string): AxisSpec {
  const axis = dag.axes.find((a) => a.id === axisId);
  if (!axis) {
    throw new UsageRefusedError(
      `no such axis: ${axisId} (axes: ${dag.axes.map((a) => a.id).join(', ') || 'none'})`,
    );
  }
  return axis;
}
