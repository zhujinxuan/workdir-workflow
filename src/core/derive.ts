import { isAbsolute, join, resolve } from 'node:path';
import type { ParsedDag, StepSpec } from './schema.ts';

export type DeliverableKind = 'data' | 'visual' | 'report' | 'other';
export type WorkdirStatus = 'active' | 'dormant' | 'archived';

export interface DerivedInput {
  /** verbatim input string from workdir-dag.yaml, including any ` (copied)` annotation */
  raw: string;
  /** raw minus ` (copied)`, `\` normalized to `/` */
  resolved: string;
  cut: boolean;
  /** true when the input resolves outside this workdir (absolute or `..`-escaping) */
  crossWorkdir: boolean;
}

export interface DerivedOutput {
  path: string;
  kind: DeliverableKind;
  terminal: boolean;
  consumedBy: string[];
}

export interface DerivedStep {
  id: string;
  description: string;
  status: StepSpec['status'];
  updated: string | null;
  superseded_by: string | null;
  inputs: DerivedInput[];
  outputs: DerivedOutput[];
}

export interface DerivedEdge {
  from: string;
  to: string;
  cut: boolean;
}

export interface DerivedWorkdir {
  id: string;
  title: string;
  tags: string[];
  status: WorkdirStatus;
  /** dag format on disk: v2 | v1-list | v1-map | unknown */
  format: string;
  drift: string[];
  /** informational notes (legacy inference etc.) — not drift */
  notes: string[];
  lastActivity: string | null;
  steps: DerivedStep[];
  edges: DerivedEdge[];
}

export interface DeriveOptions {
  /** absolute path to the workdir directory */
  workdirRoot: string;
  activeDays: number;
  now?: Date;
}

const COPIED = ' (copied)';
const DAY_MS = 86_400_000;

const toFwd = (p: string): string => p.replace(/\\/g, '/');

function splitSegments(p: string): string[] {
  return toFwd(p).split('/').filter((s) => s.length > 0 && s !== '.');
}

function basename(p: string): string {
  const segs = splitSegments(p);
  return segs.length ? segs[segs.length - 1] : toFwd(p);
}

function isInside(dir: string, absPath: string): boolean {
  const d = toFwd(resolve(dir)).replace(/\/+$/, '');
  const a = toFwd(absPath);
  return a === d || a.startsWith(d + '/');
}

/** Classify a deliverable by its first path segment (the directory prefix). */
export function classifyOutput(path: string): DeliverableKind {
  const first = splitSegments(path)[0] ?? '';
  if (first === 'outputs') return 'data';
  if (first === 'plots') return 'visual';
  if (first === 'publish') return 'report';
  return 'other';
}

function parseDate(s: string): number {
  const t = new Date(s).getTime();
  return Number.isNaN(t) ? 0 : t;
}

function findProducer(resolved: string, stepIds: Set<string>): string | null {
  for (const seg of splitSegments(resolved)) {
    if (stepIds.has(seg)) return seg;
  }
  return null;
}

function fileWithinStep(resolved: string, producer: string): string {
  const segs = splitSegments(resolved);
  const idx = segs.indexOf(producer);
  if (idx === -1) return resolved;
  return segs.slice(idx + 1).join('/');
}

function matchesOutput(fileWithin: string, outputPath: string): boolean {
  const fw = toFwd(fileWithin);
  const out = toFwd(outputPath);
  if (fw === out) return true;
  if (basename(fw) === basename(out)) return true;
  return false;
}

function addEdge(edges: DerivedEdge[], edge: DerivedEdge): void {
  const existing = edges.find((e) => e.from === edge.from && e.to === edge.to);
  if (existing) {
    existing.cut = existing.cut || edge.cut;
    return;
  }
  edges.push(edge);
}

/**
 * Pure per-workdir derivation. No I/O: everything needed is passed in.
 * consumedBy / terminal are computed from same-workdir input edges only;
 * cross-workdir consumption stays visible as a flagged input, not an edge.
 * Retained seam for the retired frontend's derived views (ticket 12) — no
 * service, no events: activity derives from recorded step dates alone.
 */
export function deriveWorkdir(id: string, parsed: ParsedDag, opts: DeriveOptions): DerivedWorkdir {
  const dag = parsed.dag;
  const now = opts.now ?? new Date();
  const drift = [...parsed.drift];
  const stepsSpec: StepSpec[] = dag ? dag.steps : [];

  const stepIds = new Set(stepsSpec.map((s) => s.id));
  const stepsById = new Map(stepsSpec.map((s) => [s.id, s]));

  const derivedSteps: DerivedStep[] = stepsSpec.map((s) => ({
    id: s.id,
    description: s.description ?? '',
    status: s.status,
    updated: s.updated ?? null,
    superseded_by: s.superseded_by ?? null,
    inputs: [],
    outputs: [],
  }));

  const edges: DerivedEdge[] = [];
  const consumedBy = new Map<string, string[]>();

  for (const step of derivedSteps) {
    const spec = stepsById.get(step.id)!;
    step.inputs = spec.inputs.map((raw) => {
      const cut = raw.endsWith(COPIED);
      const path = cut ? raw.slice(0, raw.length - COPIED.length) : raw;
      let crossWorkdir: boolean;
      if (isAbsolute(path)) {
        crossWorkdir = !isInside(opts.workdirRoot, path);
      } else {
        crossWorkdir = !isInside(opts.workdirRoot, resolve(join(opts.workdirRoot, spec.id), path));
      }
      return { raw, resolved: toFwd(path), cut, crossWorkdir };
    });

    for (const input of step.inputs) {
      if (input.crossWorkdir) continue;
      const producer = findProducer(input.resolved, stepIds);
      if (!producer) continue;
      addEdge(edges, { from: producer, to: step.id, cut: input.cut });

      const producerSpec = stepsById.get(producer)!;
      const fileWithin = fileWithinStep(input.resolved, producer);
      for (const out of [...producerSpec.outputs, ...producerSpec.adhoc_outputs]) {
        if (matchesOutput(fileWithin, out)) {
          const key = `${producer}::${toFwd(out)}`;
          const list = consumedBy.get(key) ?? [];
          if (!list.includes(step.id)) list.push(step.id);
          consumedBy.set(key, list);
        }
      }
    }
  }

  for (const step of derivedSteps) {
    const spec = stepsById.get(step.id)!;
    step.outputs = [...spec.outputs, ...spec.adhoc_outputs].map((out) => {
      const path = toFwd(out);
      const consumers = consumedBy.get(`${step.id}::${path}`) ?? [];
      return { path, kind: classifyOutput(path), terminal: consumers.length === 0, consumedBy: consumers };
    });
  }

  let lastMs = 0;
  for (const s of stepsSpec) {
    if (s.updated) lastMs = Math.max(lastMs, parseDate(s.updated));
  }
  const lastActivity = lastMs > 0 ? new Date(lastMs).toISOString() : null;

  const inProgress = stepsSpec.some((s) => s.status === 'in-progress');
  let status: WorkdirStatus;
  if (dag?.archived) status = 'archived';
  else if (inProgress) status = 'active';
  else if (lastActivity !== null && now.getTime() - lastMs <= opts.activeDays * DAY_MS) status = 'active';
  else status = 'dormant';

  return {
    id,
    title: dag?.title ?? '',
    tags: dag?.tags ?? [],
    status,
    format: parsed.format,
    drift,
    notes: parsed.notes,
    lastActivity,
    steps: derivedSteps,
    edges,
  };
}

// ---- mtime batch clustering (retained derivation seam, ticket 12) ----
// Moved out of the retired server's deliverables feed: pure function over
// stated entries, reusable by a future generated-HTML overview.

/** consecutive deliverable mtimes further apart than this start a new batch (2h) */
export const BATCH_GAP_MS = 7_200_000;

export interface BatchedEntry {
  step: string;
  path: string;
  kind: DeliverableKind;
  mtime: string | null;
  batch: number;
}

/**
 * Pure clustering: entries with a real mtime are sorted newest-first and split
 * into batches whenever the gap to the previous entry exceeds BATCH_GAP_MS
 * (batch 0 = newest cluster). Entries whose file is missing (mtime null) get
 * batch -1 and sort last.
 */
export function assignBatches(entries: Array<Omit<BatchedEntry, 'batch'>>): BatchedEntry[] {
  const stamped = entries
    .filter((e): e is Omit<BatchedEntry, 'batch'> & { mtime: string } => e.mtime !== null)
    .sort((a, b) => Date.parse(b.mtime) - Date.parse(a.mtime));
  const out: BatchedEntry[] = [];
  let batch = 0;
  let prevMs = Number.NaN;
  for (const e of stamped) {
    const ms = Date.parse(e.mtime);
    if (!Number.isNaN(prevMs) && prevMs - ms > BATCH_GAP_MS) batch++;
    out.push({ ...e, batch });
    prevMs = ms;
  }
  for (const e of entries) {
    if (e.mtime === null) out.push({ ...e, batch: -1 });
  }
  return out;
}
