import { parse as yamlParse } from 'yaml';
import { DagFileV4Schema, type DagFileV4 } from './schema.ts';
import { registeredStorageNamespacesV4 } from './storage.ts';
import { stepReference } from './step-reference.ts';

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function handoffKey(axisId: string, reference: string, output: string): string {
  const { axis, step } = stepReference(axisId, reference);
  return `${axis}/${step}:${output}`;
}

/** Old-writer refusal (upgrade instruction), used by parse.ts drift + tests. */
export const V4_OLD_WRITER_REFUSAL =
  'workdir-dag.yaml is format v4 (axis workflow) — this legacy tool reads and writes only v2/v3'
  + ' and must not touch it; upgrade to a v4-capable workdir CLI (legacy roots convert with: workdir convert)';

/** Cheap v4 detection without committing to a full parse: a yaml error or any
 *  non-object document is simply "not v4" — never a refusal on its own. */
export function peekIsV4(text: string): boolean {
  try {
    const raw: unknown = yamlParse(text);
    return isPlainObject(raw) && raw.version === 4;
  } catch {
    return false;
  }
}

export interface ParsedV4 {
  /** null when the file fails any strict rule — v4 has no salvage, no legacy fallback */
  dag: DagFileV4 | null;
  /** real problems: unparseable yaml, schema violations, semantic (uniqueness/path) violations */
  drift: string[];
}

/** Path shape rules shared by axis and step paths: relative, `/` separators,
 *  no `\`, no `..` segment, no empty segment. Axis paths additionally allow
 *  exactly `.` (the workdir root). Returns the problem description or null. */
function pathShapeProblem(path: string, allowDot: boolean): string | null {
  if (path.length === 0) return 'empty path';
  if (path === '.') return allowDot ? null : '"." is not a valid step path';
  if (path.includes('\\')) return `backslash separator (use '/')`;
  if (path.startsWith('/')) return 'absolute path';
  if (/^[a-zA-Z]:/.test(path)) return 'absolute path (drive prefix)';
  const segments = path.split('/');
  if (segments.some((seg) => seg.length === 0)) return 'empty path segment';
  if (segments.includes('..')) return "'..' segment";
  return null;
}

/**
 * Parse workdir-dag.yaml text as format v4. Strict, no salvage, no legacy
 * fallback: any schema or semantic violation yields dag null plus drift.
 * Semantic rules: unique axis ids, unique step ids within an axis, step paths
 * unique across the whole root, and the path shape rules on every axis/step path.
 */
export function parseDagV4(text: string): ParsedV4 {
  const drift: string[] = [];
  let raw: unknown;
  try {
    raw = yamlParse(text);
  } catch (e) {
    return { dag: null, drift: [`invalid yaml: ${(e as Error).message}`] };
  }
  if (!isPlainObject(raw)) return { dag: null, drift: ['unrecognized workdir-dag.yaml shape'] };
  if (raw.version !== 4) return { dag: null, drift: ['unsupported: v4 parser reads only version 4'] };
  const res = DagFileV4Schema.safeParse(raw);
  if (!res.success) {
    for (const issue of res.error.issues) drift.push(`${issue.path.join('.')}: ${issue.message}`);
    return { dag: null, drift };
  }
  const dag = res.data;
  const axisIds = new Set<string>();
  const stepPaths = new Set<string>();
  const revisionPaths = new Set<string>();
  const reviewPaths = new Set<string>();
  const storageOwners = new Map<string, string>();
  for (const axis of dag.axes) {
    if (axisIds.has(axis.id)) drift.push(`axis ${axis.id}: duplicate axis id`);
    axisIds.add(axis.id);
    for (const namespace of registeredStorageNamespacesV4(axis)) {
      const owner = storageOwners.get(namespace);
      if (owner !== undefined && owner !== axis.id) {
        drift.push(`storage namespace ${namespace}: owned by both axes ${owner} and ${axis.id}`);
      } else {
        storageOwners.set(namespace, axis.id);
      }
    }
    const axisPathProblem = pathShapeProblem(axis.path, true);
    if (axisPathProblem) drift.push(`axis ${axis.id}: invalid path '${axis.path}': ${axisPathProblem}`);
    const stepIds = new Set<string>();
    for (const step of axis.steps) {
      if (stepIds.has(step.id)) drift.push(`axis ${axis.id} step ${step.id}: duplicate step id`);
      stepIds.add(step.id);
      if (stepPaths.has(step.path)) drift.push(`step path ${step.path}: duplicate step path`);
      stepPaths.add(step.path);
      const stepPathProblem = pathShapeProblem(step.path, false);
      if (stepPathProblem) drift.push(`axis ${axis.id} step ${step.id}: invalid path '${step.path}': ${stepPathProblem}`);
      // ticket-04 uniqueness inside one step: declared output names and
      // typed-input {step, output} pairs must each be unique (hand-edited
      // duplicates are drift, never salvage)
      const declaredNames = new Set<string>();
      for (const d of step.declared_outputs ?? []) {
        if (declaredNames.has(d.name)) drift.push(`axis ${axis.id} step ${step.id}: duplicate declared output name ${d.name}`);
        declaredNames.add(d.name);
      }
      const typedPairs = new Set<string>();
      for (const t of step.typed_inputs ?? []) {
        const pair = handoffKey(axis.id, t.step, t.output);
        if (typedPairs.has(pair)) drift.push(`axis ${axis.id} step ${step.id}: duplicate typed input ${t.step}:${t.output}`);
        typedPairs.add(pair);
      }
      // ticket-08: intake-input names must be unique inside one step, and a
      // step can consume one intake only once (hand-edited duplicates are
      // drift, never salvage)
      const intakeNames = new Set<string>();
      for (const n of step.intake_inputs ?? []) {
        if (intakeNames.has(n)) drift.push(`axis ${axis.id} step ${step.id}: duplicate intake input ${n}`);
        intakeNames.add(n);
      }
      // ticket-10: one immutable integration per output revision per step;
      // repeated input bindings inside one integration are drift.
      const integrationOutputs = new Set<string>();
      for (const integ of step.integrations ?? []) {
        const key = `${integ.output.result}@${integ.output.revision}`;
        if (integrationOutputs.has(key)) {
          drift.push(`axis ${axis.id} step ${step.id}: duplicate integration for ${key}`);
        }
        integrationOutputs.add(key);
        const inputKeys = new Set<string>();
        for (const input of integ.inputs) {
          const inputKey = input.kind === 'intake'
            ? `intake:${input.intake}`
            : `handoff:${handoffKey(axis.id, input.step, input.output)}`;
          if (inputKeys.has(inputKey)) {
            drift.push(`axis ${axis.id} step ${step.id} integration ${key}: duplicate input binding ${inputKey}`);
          }
          inputKeys.add(inputKey);
        }
      }
    }
    // ticket-05 result registries (hand-edited duplicates are drift, never
    // salvage): unique result names per axis, unique revision ids per result,
    // unique revision storage paths across the whole root, path shape rules,
    // and produced_by pinned to the owning axis (publication is same-axis).
    // ticket-08: unique intake names per axis.
    const intakeNames = new Set<string>();
    for (const intake of axis.intakes ?? []) {
      if (intakeNames.has(intake.name)) drift.push(`axis ${axis.id} intake ${intake.name}: duplicate intake name`);
      intakeNames.add(intake.name);
    }
    const resultNames = new Set<string>();
    for (const result of axis.results ?? []) {
      if (resultNames.has(result.name)) drift.push(`axis ${axis.id} result ${result.name}: duplicate result name`);
      resultNames.add(result.name);
      const revisionIds = new Set<string>();
      for (const rev of result.revisions) {
        if (revisionIds.has(rev.revision)) drift.push(`axis ${axis.id} result ${result.name}: duplicate revision ${rev.revision}`);
        revisionIds.add(rev.revision);
        const revPathProblem = pathShapeProblem(rev.path, false);
        if (revPathProblem) drift.push(`axis ${axis.id} result ${result.name} revision ${rev.revision}: invalid path '${rev.path}': ${revPathProblem}`);
        if (revisionPaths.has(rev.path)) drift.push(`result revision path ${rev.path}: duplicate revision path`);
        revisionPaths.add(rev.path);
        if (rev.produced_by.axis !== axis.id) {
          drift.push(`axis ${axis.id} result ${result.name} revision ${rev.revision}: produced_by axis '${rev.produced_by.axis}' does not match the owning axis`);
        }
        // ticket-06 verification bindings (hand-edited duplicates are drift,
        // never salvage): one record per check id, valid storage paths.
        const verificationChecks = new Set<string>();
        for (const b of rev.verification ?? []) {
          if (verificationChecks.has(b.check)) {
            drift.push(`axis ${axis.id} result ${result.name} revision ${rev.revision}: duplicate verification record for check ${b.check}`);
          }
          verificationChecks.add(b.check);
          const vPathProblem = pathShapeProblem(b.path, false);
          if (vPathProblem) {
            drift.push(`axis ${axis.id} result ${result.name} revision ${rev.revision}: invalid verification path '${b.path}': ${vPathProblem}`);
          }
        }
      }
    }
    // ticket-07 review registries (hand-edited duplicates are drift, never
    // salvage): unique result registries per axis, unique review numbers per
    // result, unique intake numbers per review, unique review storage paths
    // across the whole root, and path shape rules on every review path.
    const reviewResults = new Set<string>();
    for (const registry of axis.reviews ?? []) {
      if (reviewResults.has(registry.result)) drift.push(`axis ${axis.id} review registry ${registry.result}: duplicate result`);
      reviewResults.add(registry.result);
      const reviewNumbers = new Set<string>();
      for (const review of registry.reviews) {
        if (reviewNumbers.has(String(review.review))) drift.push(`axis ${axis.id} result ${registry.result}: duplicate review number ${review.review}`);
        reviewNumbers.add(String(review.review));
        const reviewPathProblem = pathShapeProblem(review.path, false);
        if (reviewPathProblem) drift.push(`axis ${axis.id} result ${registry.result} review ${review.review}: invalid path '${review.path}': ${reviewPathProblem}`);
        if (reviewPaths.has(review.path)) drift.push(`review path ${review.path}: duplicate review path`);
        reviewPaths.add(review.path);
        const intakeNumbers = new Set<string>();
        for (const intake of review.intakes) {
          if (intakeNumbers.has(String(intake.intake))) drift.push(`axis ${axis.id} result ${registry.result} review ${review.review}: duplicate intake number ${intake.intake}`);
          intakeNumbers.add(String(intake.intake));
        }
      }
    }
  }
  // ticket-10 delivery targets (hand-edited duplicates are drift, never
  // salvage): unique target names per root.
  const targetNames = new Set<string>();
  for (const target of dag.delivery_targets ?? []) {
    if (targetNames.has(target.name)) drift.push(`delivery target ${target.name}: duplicate target name`);
    targetNames.add(target.name);
  }
  // ticket-10 delivery records: unique delivery numbers per target, unique
  // storage paths across the whole root, path shape rules.
  const deliveryPaths = new Set<string>();
  const deliveryNumbers = new Set<string>();
  for (const record of dag.deliveries ?? []) {
    const numKey = `${record.target}#${record.delivery}`;
    if (deliveryNumbers.has(numKey)) drift.push(`delivery ${record.target} #${record.delivery}: duplicate delivery number`);
    deliveryNumbers.add(numKey);
    const deliveryPathProblem = pathShapeProblem(record.path, false);
    if (deliveryPathProblem) drift.push(`delivery ${record.target} #${record.delivery}: invalid path '${record.path}': ${deliveryPathProblem}`);
    if (deliveryPaths.has(record.path)) drift.push(`delivery path ${record.path}: duplicate delivery path`);
    deliveryPaths.add(record.path);
  }
  if (drift.length > 0) return { dag: null, drift };
  return { dag, drift };
}
