import { z } from 'zod';

/** The workdir marker file. A directory containing this file IS a workdir — the
 *  dedicated name makes workdirs self-identifying and impossible to confuse with
 *  other systems' dag.yaml files (e.g. the experiments pipeline). */
export const DAG_FILENAME = 'workdir-dag.yaml';

export const STEP_STATUSES = ['pending', 'in-progress', 'done', 'failed', 'abandoned'] as const;
export const StepStatusSchema = z.enum(STEP_STATUSES);
export type StepStatus = z.infer<typeof StepStatusSchema>;

/** v3 per-step environment block. `source` is required when the block is present;
 *  every other field is optional so `{ source: unknown }` is a valid minimal record. */
export const EnvironmentSchema = z.object({
  repo: z.string().optional(),
  branch: z.string().optional(),
  commit: z.string().optional(),
  dirty: z.boolean().optional(),
  uv_lock_sha: z.string().optional(),
  tools: z.array(z.string()).default([]),
  captured_at: z.string().optional(),
  source: z.enum(['captured', 'assumed', 'unknown']),
});
export type StepEnvironment = z.infer<typeof EnvironmentSchema>;

/** v3 per-step provenance: one edge per file imported from another workdir. */
export const ImportedFromSchema = z.array(z.object({
  workdir: z.string().min(1),
  step: z.string().min(1),
  path: z.string().min(1),
  copied_at: z.string(),
  note: z.string().optional(),
}));
export type ImportedFromEdge = z.infer<typeof ImportedFromSchema>[number];

export const StepSpecSchema = z.object({
  id: z.string().min(1),
  description: z.string().optional(),
  status: StepStatusSchema,
  updated: z.string().optional(),
  superseded_by: z.string().nullish(),
  /** v3: environment the step ran in. Absent on legacy steps — never drift. */
  environment: EnvironmentSchema.optional(),
  /** v3: provenance edges for files imported from other workdirs. Absent — never drift. */
  imported_from: ImportedFromSchema.optional(),
  inputs: z.array(z.string()).default([]),
  outputs: z.array(z.string()).default([]),
  adhoc_outputs: z.array(z.string()).default([]),
});
export type StepSpec = z.infer<typeof StepSpecSchema>;

export const DagFileSchema = z.object({
  version: z.union([z.literal(2), z.literal(3)]),
  workdir: z.string().min(1),
  /** v3: project slug for branch-independent roots. Absent — never drift. */
  project: z.string().optional(),
  title: z.string().optional(),
  tags: z.array(z.string()).default([]),
  created: z.string().optional(),
  archived: z.boolean().optional(),
  steps: z.array(StepSpecSchema).default([]),
});
export type DagFile = z.infer<typeof DagFileSchema>;

export type DagFormat = 'v3' | 'v2' | 'v1-list' | 'v1-map' | 'unknown';

export interface ParsedDag {
  /** null when the file is unparseable — callers render a drift card, never crash */
  dag: DagFile | null;
  format: DagFormat;
  /** real problems: unparseable yaml, schema violations, salvaged steps */
  drift: string[];
  /** informational: legacy format in use, inferred fields — NOT drift */
  notes: string[];
}

export const ConfigSchema = z.object({
  port: z.number().int().default(12721),
  activeDays: z.number().int().default(7),
  roots: z.record(z.string(), z.string()).default({}),
  /** Names a roots entry used by `workdir new` when --root is omitted. */
  defaultRoot: z.string().optional(),
  /** Root names (or paths) holding read-only archived trees — mutating a workdir
   *  under one requires --branch-coupled. */
  archiveRoots: z.array(z.string()).default([]),
});
export type WorkdirConfig = z.infer<typeof ConfigSchema>;
