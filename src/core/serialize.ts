import { stringify } from 'yaml';
import type { DagFile, ImportedFromEdge, StepEnvironment, StepSpec } from './schema.ts';

/** v3 environment block → canonical key order. Shared with the v4 serializer. */
export function serializeEnvironment(env: StepEnvironment): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (env.repo !== undefined) out.repo = env.repo;
  if (env.branch !== undefined) out.branch = env.branch;
  if (env.commit !== undefined) out.commit = env.commit;
  if (env.dirty !== undefined) out.dirty = env.dirty;
  if (env.uv_lock_sha !== undefined) out.uv_lock_sha = env.uv_lock_sha;
  out.tools = env.tools;
  if (env.captured_at !== undefined) out.captured_at = env.captured_at;
  out.source = env.source;
  return out;
}

/** v3 provenance edges → canonical key order. Shared with the v4 serializer. */
export function serializeImportedFrom(edges: ImportedFromEdge[]): Record<string, unknown>[] {
  return edges.map((e) => {
    const out: Record<string, unknown> = {
      workdir: e.workdir,
      step: e.step,
      path: e.path,
      copied_at: e.copied_at,
    };
    if (e.note !== undefined) out.note = e.note;
    return out;
  });
}

function serializeStep(s: StepSpec): Record<string, unknown> {
  const step: Record<string, unknown> = { id: s.id };
  if (s.description !== undefined) step.description = s.description;
  step.status = s.status;
  if (s.updated !== undefined) step.updated = s.updated;
  if (s.superseded_by) step.superseded_by = s.superseded_by;
  if (s.environment !== undefined) step.environment = serializeEnvironment(s.environment);
  if (s.imported_from !== undefined) step.imported_from = serializeImportedFrom(s.imported_from);
  step.inputs = s.inputs;
  step.outputs = s.outputs;
  step.adhoc_outputs = s.adhoc_outputs;
  return step;
}

/** Canonical v3 serialization: stable key order, optionals omitted when absent.
 *  Any mutation of a v2/v1 dag rewrites it as v3 (the v1→v2 rewrite-on-mutation
 *  path, one version up); v3 fields (project/environment/imported_from) pass
 *  through unchanged. */
export function serializeDag(dag: DagFile): string {
  const out: Record<string, unknown> = {
    version: 3,
    workdir: dag.workdir,
  };
  if (dag.project !== undefined) out.project = dag.project;
  if (dag.title !== undefined) out.title = dag.title;
  out.tags = dag.tags;
  if (dag.created !== undefined) out.created = dag.created;
  if (dag.archived !== undefined) out.archived = dag.archived;
  out.steps = dag.steps.map(serializeStep);
  return stringify(out);
}
