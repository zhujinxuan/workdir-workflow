import type { AxisSpec, DagFileV4, StepSpecV4 } from './schema.ts';

/** Bare step IDs are relative to the owning axis; migrated links can name AXIS/STEP. */
export function stepReference(axisId: string, reference: string): { axis: string; step: string } {
  const slash = reference.indexOf('/');
  return slash === -1
    ? { axis: axisId, step: reference }
    : { axis: reference.slice(0, slash), step: reference.slice(slash + 1) };
}

/** Reject empty parts and extra separators rather than resolving a partial selector. */
export function isValidStepReference(ref: { axis: string; step: string }): boolean {
  return ref.axis.length > 0 && ref.step.length > 0 && !ref.step.includes('/');
}

export function resolveStepReference(
  dag: DagFileV4,
  axisId: string,
  reference: string,
): { axis: AxisSpec; step: StepSpecV4 } | undefined {
  const ref = stepReference(axisId, reference);
  if (!isValidStepReference(ref)) return undefined;
  const axis = dag.axes.find((a) => a.id === ref.axis);
  const step = axis?.steps.find((s) => s.id === ref.step);
  return axis && step ? { axis, step } : undefined;
}
