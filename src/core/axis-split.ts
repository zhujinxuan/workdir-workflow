import { UsageRefusedError } from './contract.ts';
import { assertAcyclicStepDag } from './handoffs.ts';
import { parseDagV4 } from './parse-v4.ts';
import { findAxisOrRefuse } from './refusals.ts';
import type { DagFileV4, IntegrationInput, StepSpecV4 } from './schema.ts';
import { serializeDagV4 } from './serialize-v4.ts';
import { resolveStepReference, stepReference } from './step-reference.ts';
import { commitUnderLockV4, readDagV4OrThrow } from './v4.ts';

interface AxisSplitReport {
  source_axis: string;
  target_axis: string;
  moved: string[];
  source_steps: number;
  target_steps: number;
  cross_axis_handoffs: number;
  cross_axis_supersessions: number;
  operation?: string;
}

/** Only a previously resolved edge may be remapped; an existing dangling
 * destination reference may not silently start resolving to migrated work. */
function planAxisSplit(dag: DagFileV4, sourceId: string, targetId: string, steps: readonly string[]) {
  if (sourceId === targetId) throw new UsageRefusedError('axis split requires different source and destination axes');
  const source = findAxisOrRefuse(dag, sourceId);
  const target = findAxisOrRefuse(dag, targetId);
  if (target.steps.length > 0 || target.path === '.' || target.branch_origin || target.continues_from) {
    throw new UsageRefusedError(`split destination '${targetId}' must be an empty ordinary axis`);
  }
  if (target.results?.length || target.reviews?.length || target.intakes?.length
      || dag.delivery_targets?.some((record) => record.axis === targetId)
      || dag.deliveries?.some((record) => record.axis === targetId)) {
    throw new UsageRefusedError(`split destination '${targetId}' already has result, review, intake, or delivery registrations`);
  }
  if (steps.length === 0) throw new UsageRefusedError('axis split requires at least one source step in --steps');
  const selected = new Set<string>();
  for (const step of steps) {
    if (selected.has(step)) throw new UsageRefusedError(`duplicate split step '${step}' in --steps`);
    if (step.includes('/') || !source.steps.some((s) => s.id === step)) {
      throw new UsageRefusedError(`no such bare step id in axis '${sourceId}': '${step}'`);
    }
    selected.add(step);
  }

  const isSelected = (axis: string, step: string) => axis === sourceId && selected.has(step);
  const wouldResolve = (axis: string, step: string) => axis === targetId && selected.has(step);
  const touchesSplit = (axis: string, step: string) => isSelected(axis, step) || wouldResolve(axis, step);
  function assertHistoricalStep(owner: string, reference: string, subject: string): void {
    const ref = stepReference(owner, reference);
    if (touchesSplit(ref.axis, ref.step)) {
      throw new UsageRefusedError(`${subject} binds '${ref.axis}/${ref.step}'; axis split cannot change immutable evidence`);
    }
  }
  function assertHistoricalInputs(owner: string, inputs: readonly IntegrationInput[], subject: string): void {
    for (const input of inputs) {
      if (input.kind === 'handoff') assertHistoricalStep(owner, input.step, subject);
    }
  }

  for (const axis of dag.axes) {
    const origin = axis.branch_origin;
    if (origin && touchesSplit(origin.axis, origin.anchor)) {
      throw new UsageRefusedError(`branch '${axis.id}' anchors at '${origin.axis}/${origin.anchor}'; axis split cannot change branch anchors`);
    }
    for (const result of axis.results ?? []) {
      for (const revision of result.revisions) {
        const producer = revision.produced_by;
        if (touchesSplit(producer.axis, producer.step)) {
          throw new UsageRefusedError(
            `published revision '${axis.id}/${result.name}@${revision.revision}' binds '${producer.axis}/${producer.step}'; axis split cannot change immutable evidence`,
          );
        }
      }
    }
    for (const step of axis.steps) {
      if (isSelected(axis.id, step.id) && step.intake_inputs?.length) {
        throw new UsageRefusedError(`step '${axis.id}/${step.id}' consumes axis-local intakes; axis split cannot move it`);
      }
      for (const integration of step.integrations ?? []) {
        const subject = `integration '${axis.id}/${step.id}' for '${integration.output.result}@${integration.output.revision}'`;
        if (isSelected(axis.id, step.id)) {
          throw new UsageRefusedError(`${subject} belongs to a moved step; axis split cannot change immutable evidence`);
        }
        assertHistoricalInputs(axis.id, integration.inputs, subject);
      }
    }
  }
  for (const delivery of dag.deliveries ?? []) {
    const subject = `delivery '${delivery.target} #${delivery.delivery}'`;
    assertHistoricalStep(delivery.axis, delivery.integration.step, subject);
    assertHistoricalInputs(delivery.axis, delivery.integration.inputs, subject);
  }

  const checks: { owner: string; ref: string; producerPath: string; output?: string }[] = [];
  let crossAxisHandoffs = 0;
  let crossAxisSupersessions = 0;
  function remap(owner: string, nextOwner: string, consumer: string, reference: string, output?: string): string {
    const ref = stepReference(owner, reference);
    const producerMoved = isSelected(ref.axis, ref.step);
    const kind = output === undefined ? 'supersession' : 'handoff';
    const suffix = output === undefined ? '' : `:${output}`;
    if (wouldResolve(ref.axis, ref.step)) {
      throw new UsageRefusedError(
        `${kind} on '${owner}/${consumer}' would silently bind an existing unresolved reference '${reference}${suffix}' to migrated work`,
      );
    }
    if (!producerMoved && nextOwner === owner) return reference;
    const producer = resolveStepReference(dag, owner, reference);
    if (!producer || (output !== undefined && !producer.step.declared_outputs?.some((d) => d.name === output))) {
      throw new UsageRefusedError(
        `${kind} on '${owner}/${consumer}' names an unresolved step or output '${reference}${suffix}'; resolve it before splitting`,
      );
    }
    const producerAxis = producerMoved ? targetId : producer.axis.id;
    const crossAxis = producerAxis !== nextOwner;
    if (crossAxis) {
      if (output === undefined) crossAxisSupersessions++;
      else crossAxisHandoffs++;
    }
    const nextRef = crossAxis ? `${producerAxis}/${producer.step.id}` : producer.step.id;
    checks.push({ owner: nextOwner, ref: nextRef, producerPath: producer.step.path, output });
    return nextRef;
  }

  function remapStep(owner: string, nextOwner: string, step: StepSpecV4): StepSpecV4 {
    let typedInputs: StepSpecV4['typed_inputs'];
    const inputs = step.typed_inputs ?? [];
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i];
      const ref = remap(owner, nextOwner, step.id, input.step, input.output);
      if (ref !== input.step) {
        typedInputs ??= inputs.slice();
        typedInputs[i] = { ...input, step: ref };
      }
    }
    const supersededBy = step.superseded_by
      ? remap(owner, nextOwner, step.id, step.superseded_by)
      : step.superseded_by;
    if (typedInputs === undefined && supersededBy === step.superseded_by) return step;
    return {
      ...step,
      ...(typedInputs !== undefined ? { typed_inputs: typedInputs } : {}),
      ...(supersededBy !== step.superseded_by ? { superseded_by: supersededBy } : {}),
    };
  }

  const retained: StepSpecV4[] = [];
  const moved: StepSpecV4[] = [];
  const proposed: DagFileV4 = {
    ...dag,
    axes: dag.axes.map((axis) => {
      if (axis === target) return { ...axis, steps: moved };
      if (axis === source) {
        for (const step of axis.steps) {
          if (selected.has(step.id)) moved.push(remapStep(sourceId, targetId, step));
          else retained.push(remapStep(sourceId, sourceId, step));
        }
        return { ...axis, steps: retained };
      }
      let nextSteps: StepSpecV4[] | undefined;
      for (let i = 0; i < axis.steps.length; i++) {
        const step = axis.steps[i];
        const next = remapStep(axis.id, axis.id, step);
        if (next !== step) {
          nextSteps ??= axis.steps.slice();
          nextSteps[i] = next;
        }
      }
      return nextSteps ? { ...axis, steps: nextSteps } : axis;
    }),
  };
  const roundTrip = parseDagV4(serializeDagV4(proposed));
  if (!roundTrip.dag) {
    throw new UsageRefusedError(`axis split would produce an invalid format-v4 registry: ${roundTrip.drift.join('; ')}`);
  }
  for (const check of checks) {
    const producer = resolveStepReference(roundTrip.dag, check.owner, check.ref);
    if (!producer || producer.step.path !== check.producerPath
        || (check.output !== undefined && !producer.step.declared_outputs?.some((d) => d.name === check.output))) {
      throw new UsageRefusedError(`axis split would change the producer of '${check.ref}' referenced from axis '${check.owner}'`);
    }
  }
  assertAcyclicStepDag(roundTrip.dag, `splitting axis '${sourceId}' into '${targetId}'`);
  const report: AxisSplitReport = {
    source_axis: sourceId,
    target_axis: targetId,
    moved: moved.map((step) => step.id),
    source_steps: retained.length,
    target_steps: moved.length,
    cross_axis_handoffs: crossAxisHandoffs,
    cross_axis_supersessions: crossAxisSupersessions,
  };
  return { axes: proposed.axes, report };
}

/** Reassign step ownership without touching directories, inputs, or evidence. */
export function splitAxisV4(
  workdirDir: string,
  sourceId: string,
  targetId: string,
  opts: { steps: readonly string[]; dryRun: boolean },
): AxisSplitReport {
  if (opts.dryRun) return planAxisSplit(readDagV4OrThrow(workdirDir), sourceId, targetId, opts.steps).report;
  return commitUnderLockV4(workdirDir, 'axis-split', (dag, lock) => {
    const { axes, report } = planAxisSplit(dag, sourceId, targetId, opts.steps);
    dag.axes = axes;
    return { ...report, operation: lock.operation_uuid };
  });
}
