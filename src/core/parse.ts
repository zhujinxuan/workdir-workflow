import { parse as yamlParse } from 'yaml';
import {
  DagFileSchema,
  EnvironmentSchema,
  ImportedFromSchema,
  StepSpecSchema,
  type DagFile,
  type DagFormat,
  type ParsedDag,
  type StepSpec,
} from './schema.ts';
import { V4_OLD_WRITER_REFUSAL } from './parse-v4.ts';

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function detectFormat(raw: unknown): DagFormat {
  if (!isPlainObject(raw)) return 'unknown';
  if (raw.version === 2) return 'v2';
  if (raw.version === 3) return 'v3';
  // Decision ticket 03: an old parser must never classify a v4 file as legacy —
  // this check precedes the steps-shape fallbacks below.
  if (raw.version === 4) return 'v4';
  if (Array.isArray(raw.steps)) return 'v1-list';
  if (isPlainObject(raw.steps)) return 'v1-map';
  return 'unknown';
}

/** Lenient per-step salvage: valid fields kept, missing/invalid fields defaulted. */
function salvageStep(raw: unknown, defaultStatus: StepSpec['status'], drift: string[]): StepSpec | null {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || raw.id.length === 0) {
    drift.push(`step dropped: missing id`);
    return null;
  }
  const candidate = { status: defaultStatus, ...raw };
  const res = StepSpecSchema.safeParse(candidate);
  if (res.success) return res.data;
  const dropped: string[] = [];
  const keepEnv = EnvironmentSchema.safeParse(raw.environment).success;
  const keepImported = ImportedFromSchema.safeParse(raw.imported_from).success;
  if (raw.environment !== undefined && !keepEnv) dropped.push('environment');
  if (raw.imported_from !== undefined && !keepImported) dropped.push('imported_from');
  drift.push(
    `step ${raw.id}: ${res.error.issues[0]?.message ?? 'invalid'} — salvaged with defaults`
      + (dropped.length ? ` (${dropped.join('/')} dropped)` : ''),
  );
  return StepSpecSchema.parse({
    id: raw.id,
    status: defaultStatus,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    inputs: Array.isArray(raw.inputs) ? raw.inputs.filter((x) => typeof x === 'string') : [],
    outputs: Array.isArray(raw.outputs) ? raw.outputs.filter((x) => typeof x === 'string') : [],
    adhoc_outputs: Array.isArray(raw.adhoc_outputs) ? raw.adhoc_outputs.filter((x) => typeof x === 'string') : [],
    environment: keepEnv ? raw.environment : undefined,
    imported_from: keepImported ? raw.imported_from : undefined,
  });
}

/**
 * Parse workdir-dag.yaml text in any of the three known formats.
 * Legacy steps have no status — defaulted to 'done' (they are historical records),
 * with a drift note so the inference is visible.
 */
export function parseDag(text: string, dirName: string): ParsedDag {
  const drift: string[] = [];
  const notes: string[] = [];
  let raw: unknown;
  try {
    raw = yamlParse(text);
  } catch (e) {
    return { dag: null, format: 'unknown', drift: [`invalid yaml: ${(e as Error).message}`], notes };
  }
  const format = detectFormat(raw);
  if (format === 'unknown') {
    return { dag: null, format, drift: ['unrecognized workdir-dag.yaml shape'], notes };
  }
  if (format === 'v4') return { dag: null, format: 'v4', drift: [V4_OLD_WRITER_REFUSAL], notes: [] };
  if (!isPlainObject(raw)) return { dag: null, format: 'unknown', drift: ['empty workdir-dag.yaml'], notes };

  if (format === 'v2' || format === 'v3') {
    const res = DagFileSchema.safeParse(raw);
    if (res.success) return { dag: res.data, format, drift, notes };
    for (const issue of res.error.issues) drift.push(`${issue.path.join('.')}: ${issue.message}`);
    const steps = Array.isArray(raw.steps)
      ? raw.steps.map((s) => salvageStep(s, 'pending', drift)).filter((s): s is StepSpec => s !== null)
      : [];
    return {
      dag: {
        version: format === 'v3' ? 3 : 2,
        workdir: typeof raw.workdir === 'string' ? raw.workdir : dirName,
        tags: Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === 'string') : [],
        steps,
      },
      format,
      drift,
      notes,
    };
  }

  // legacy: v1-list (steps: [{id, ...}]) or v1-map (steps: {name: {...}})
  const rawSteps: unknown[] = format === 'v1-list'
    ? (raw.steps as unknown[])
    : Object.entries(raw.steps as Record<string, unknown>).map(([id, body]) =>
        isPlainObject(body) ? { id, ...body } : { id },
      );
  notes.push(`legacy ${format}: step statuses inferred 'done'`);
  const steps = rawSteps.map((s) => salvageStep(s, 'done', drift)).filter((s): s is StepSpec => s !== null);
  const dag: DagFile = {
    version: 2,
    workdir: typeof raw.workdir === 'string' ? raw.workdir : dirName,
    tags: [],
    steps,
  };
  return { dag, format, drift, notes };
}
