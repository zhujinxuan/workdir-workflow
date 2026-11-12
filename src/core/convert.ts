import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as yamlParse } from 'yaml';
import { atomicWrite } from './fsutil.ts';
import { SourceDriftError, withWorkdirLock } from './lock.ts';
import { UsageRefusedError } from './contract.ts';
import { parseDag } from './parse.ts';
import { parseDagV4, peekIsV4 } from './parse-v4.ts';
import { serializeDagV4 } from './serialize-v4.ts';
import { AxisIdSchema, DAG_FILENAME, type DagFileV4, type DagFormat } from './schema.ts';

/** Conversion journal (spec §7): persisted evidence at the workdir root, retained
 *  forever — never auto-deleted, never a runtime compatibility file. */
export const JOURNAL_DIRNAME = 'workdir-convert-journal';
export const JOURNAL_MANIFEST = 'journal.json';
export const SOURCE_SNAPSHOT_FILE = 'source-snapshot.yaml';
export const CANDIDATE_FILE = 'candidate-v4.yaml';

export type ConvertAction = 'converted' | 'finalized' | 'already-converted';

export interface ConversionReport {
  source_format: DagFormat;
  axis: string;
  steps_on_axis: number;
  step_map: { id: string; path: string; axis: string }[];
  invariants: {
    every_step_once_on_axis: boolean;
    verbatim_fields: string[];
    invented_none: string[];
  };
  /** pre-existing parse drift, verbatim */
  findings: string[];
  /** parse notes (e.g. legacy status inference), verbatim */
  notes: string[];
}

/** Retained journals written before named-axis conversion remain valid evidence. */
interface LegacyConversionReport extends Omit<ConversionReport, 'axis' | 'steps_on_axis' | 'invariants'> {
  steps_on_main: number;
  invariants: Omit<ConversionReport['invariants'], 'every_step_once_on_axis'> & {
    every_step_once_on_main: boolean;
  };
}

export interface ConvertOptions {
  axis?: string;
  axisPurpose?: string;
}

export interface JournalManifest {
  operation: 'convert';
  operation_uuid: string;
  state: 'candidate' | 'committed';
  created_at: string;
  committed_at?: string;
  finalized_after_interruption?: boolean;
  source: { file: 'workdir-dag.yaml'; sha256: string; format: DagFormat };
  candidate: { file: 'candidate-v4.yaml'; sha256: string };
  report: ConversionReport | LegacyConversionReport;
}

export interface ConvertOutcome {
  ok: true;
  action: ConvertAction;
  workdir: string;
  axis: string;
  source_sha256: string;
  output_sha256: string;
  steps: number;
  journal: string;
  report: ConversionReport;
  /** The conversion operation UUID (journal-owned) — reported only after the
   *  commit/finalize observation, per the mutation-output contract (spec §8). */
  operation: string;
}

/** Validation refusal (spec exit 2): nothing written, the root is left as-is. */
export class ConvertRefusedError extends Error {}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// Test instrumentation (sibling of WORKDIR_LOCK_HOLD_MS): WORKDIR_CONVERT_CRASH
// set to 'before-commit' or 'after-commit' exits(90) at that point of the locked
// commit, simulating a crash. A crash deliberately leaves workdir.lock behind —
// the dead pid makes the next run auto-quarantine it.
function crashPoint(point: 'before-commit' | 'after-commit'): void {
  if (process.env.WORKDIR_CONVERT_CRASH === point) process.exit(90);
}

/** Fields whose values pass through the conversion untouched (invariant report). */
const VERBATIM_FIELDS = [
  'workdir',
  'project',
  'title',
  'tags',
  'created',
  'archived',
  'step id',
  'step path',
  'description',
  'status',
  'updated',
  'superseded_by',
  'environment',
  'imported_from',
  'inputs',
  'outputs',
  'adhoc_outputs',
] as const;

/** Structures conversion refuses to invent (invariant report). */
const INVENTED_NONE = ['branches', 'imports', 'publications', 'verification', 'freshness', 'delivery_targets'] as const;

function validateOptions(options: ConvertOptions): void {
  if (options.axis === undefined && options.axisPurpose !== undefined) {
    throw new ConvertRefusedError('convert --axis-purpose requires --axis <id>');
  }
  if (options.axis !== undefined && !AxisIdSchema.safeParse(options.axis).success) {
    throw new ConvertRefusedError(
      `invalid axis id: '${options.axis}' — use lowercase ASCII slugs (a-z, 0-9, hyphens; starts with a letter or digit)`,
    );
  }
  if ((options.axis !== undefined && options.axis !== 'main') || options.axisPurpose !== undefined) {
    if (typeof options.axisPurpose !== 'string' || !options.axisPurpose.trim()) {
      throw new ConvertRefusedError('convert to a named axis requires --axis-purpose <text> (a nonblank purpose)');
    }
  }
}

function readManifest(manifestPath: string): JournalManifest {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as JournalManifest;
    if (manifest.operation !== 'convert'
      || (manifest.state !== 'candidate' && manifest.state !== 'committed')
      || typeof manifest.operation_uuid !== 'string'
      || typeof manifest.source?.sha256 !== 'string'
      || typeof manifest.candidate?.sha256 !== 'string'
      || !isPlainObject(manifest.report)) {
      throw new Error('invalid manifest');
    }
    return manifest;
  } catch {
    throw new ConvertRefusedError('convert refused: conversion journal is unreadable — resolve workdir-convert-journal by hand');
  }
}

/** Normalize old main-only reports for output, never rewriting their saved evidence. */
function reportForCandidate(
  manifest: JournalManifest,
  candidateText: string,
  options: ConvertOptions,
): ConversionReport {
  const saved = manifest.report;
  const report: ConversionReport = 'axis' in saved ? saved : {
    source_format: saved.source_format,
    axis: 'main',
    steps_on_axis: saved.steps_on_main,
    step_map: saved.step_map,
    invariants: {
      every_step_once_on_axis: saved.invariants.every_step_once_on_main,
      verbatim_fields: saved.invariants.verbatim_fields,
      invented_none: saved.invariants.invented_none,
    },
    findings: saved.findings,
    notes: saved.notes,
  };
  const parsed = parseDagV4(candidateText);
  const owner = parsed.dag?.axes.find((axis) => axis.id === report.axis);
  if (!owner || owner.steps.length !== report.steps_on_axis
    || parsed.dag!.axes.some((axis) => axis.id !== report.axis && axis.steps.length > 0)
    || !Array.isArray(report.step_map)
    || report.step_map.length !== owner.steps.length
    || owner.steps.some((step, i) => {
      const mapped = report.step_map[i];
      return !mapped || mapped.axis !== owner.id || mapped.id !== step.id || mapped.path !== step.path;
    })) {
    throw new ConvertRefusedError('convert refused: conversion journal ownership does not match its v4 candidate — journal retained');
  }
  if ((options.axis !== undefined && options.axis !== owner.id)
    || (options.axisPurpose !== undefined && options.axisPurpose !== owner.purpose)) {
    throw new ConvertRefusedError(
      `convert refused: requested axis or purpose conflicts with the conversion journal target '${owner.id}' — journal retained`,
    );
  }
  return report;
}

/** A pre-commit interruption resumes the exact saved operation, not a new conversion. */
function resumeLegacyJournal(
  workdirDir: string,
  dirName: string,
  dagPath: string,
  manifestPath: string,
  sourceHash: string,
  options: ConvertOptions,
): ConvertOutcome {
  return withWorkdirLock(workdirDir, 'convert', () => {
    const manifest = readManifest(manifestPath);
    const currentHash = sha256(readFileSync(dagPath, 'utf8'));
    if (currentHash !== sourceHash || currentHash !== manifest.source.sha256) {
      throw new SourceDriftError('convert aborted: legacy root differs from the interrupted conversion source — journal retained');
    }
    if (manifest.state !== 'candidate') {
      throw new ConvertRefusedError('convert refused: committed conversion journal accompanies a legacy root — journal retained');
    }
    const journalDir = join(workdirDir, JOURNAL_DIRNAME);
    const snapshotText = readFileSync(join(journalDir, SOURCE_SNAPSHOT_FILE), 'utf8');
    const candidateText = readFileSync(join(journalDir, CANDIDATE_FILE), 'utf8');
    if (sha256(snapshotText) !== manifest.source.sha256 || sha256(candidateText) !== manifest.candidate.sha256) {
      throw new ConvertRefusedError('convert refused: interrupted conversion evidence hashes do not match — journal retained');
    }
    const report = reportForCandidate(manifest, candidateText, options);
    crashPoint('before-commit');
    atomicWrite(dagPath, candidateText);
    crashPoint('after-commit');
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, state: 'committed', committed_at: new Date().toISOString() }, null, 2),
      'utf8',
    );
    return {
      ok: true,
      action: 'converted',
      workdir: dirName,
      axis: report.axis,
      source_sha256: manifest.source.sha256,
      output_sha256: manifest.candidate.sha256,
      steps: report.steps_on_axis,
      journal: JOURNAL_DIRNAME,
      report,
      operation: manifest.operation_uuid,
    };
  });
}

/**
 * One-time journaled conversion of a legacy/v1/v2/v3 root to deterministic v4
 * (spec §7). Candidate generation happens outside the lock; the locked commit
 * re-reads the legacy source and aborts on hash drift, then atomically replaces
 * the authoritative root. A v4 root never reconverts — an interrupted conversion
 * may only validate/finalize its journal.
 */
export function convertWorkdir(workdirDir: string, options: ConvertOptions = {}): ConvertOutcome {
  validateOptions(options);
  const axis = options.axis ?? 'main';
  const purpose = options.axisPurpose ?? '';
  const dirName = workdirDir.split(/[\\/]/).pop()!;
  const dagPath = join(workdirDir, DAG_FILENAME);
  const journalDir = join(workdirDir, JOURNAL_DIRNAME);
  const manifestPath = join(journalDir, JOURNAL_MANIFEST);

  if (!existsSync(dagPath)) throw new UsageRefusedError(`no workdir-dag.yaml found in ${workdirDir}`);
  const sourceText = readFileSync(dagPath, 'utf8');
  const sourceHash = sha256(sourceText);

  if (peekIsV4(sourceText)) return finalizeOrRejectV4(workdirDir, dirName, dagPath, manifestPath, options);
  if (existsSync(manifestPath)) {
    return resumeLegacyJournal(workdirDir, dirName, dagPath, manifestPath, sourceHash, options);
  }
  if (existsSync(journalDir)) {
    throw new ConvertRefusedError('convert refused: conversion journal has no manifest — journal retained; resolve it by hand');
  }

  // --- Candidate generation (outside the lock; the legacy root stays authoritative) ---

  let raw: unknown;
  let rawParsed = false;
  try {
    raw = yamlParse(sourceText);
    rawParsed = true;
  } catch {
    raw = undefined; // parseDag re-parses and reports the yaml error verbatim
  }
  if (rawParsed && !isPlainObject(raw)) {
    throw new ConvertRefusedError('convert refused: unrecognized workdir-dag.yaml shape');
  }
  const parsed = parseDag(sourceText, dirName);
  if (!parsed.dag) {
    throw new ConvertRefusedError(
      'convert refused: legacy workdir-dag.yaml cannot be parsed — fix by hand first: ' + parsed.drift.join('; '),
    );
  }
  const findings = [...parsed.drift];

  const seenIds = new Set<string>();
  for (const step of parsed.dag.steps) {
    if (seenIds.has(step.id)) {
      throw new ConvertRefusedError(
        `convert refused: duplicate legacy step id '${step.id}' — resolve the legacy workdir-dag.yaml by hand first`,
      );
    }
    seenIds.add(step.id);
  }
  // Every recorded step lands exactly once on the selected axis, verbatim; path = the legacy
  // id (the existing directory name). Bare, absolute, `(copied)`, cross-workdir
  // and `*` glob strings are never normalized.
  const steps = parsed.dag.steps.map((s) => ({ ...s, path: s.id }));

  // Root fields come from the RAW yaml object with type guards — parseDag's
  // legacy branch drops title/created/archived/tags/project, so raw is the
  // losslessness source. Anything ill-typed is reported, not invented.
  const rawObj = raw as Record<string, unknown>;
  const stringField = (key: 'project' | 'title' | 'created'): string | undefined => {
    const v = rawObj[key];
    if (v === undefined) return undefined;
    if (typeof v === 'string') return v;
    findings.push(`root ${key}: not a string — dropped from conversion`);
    return undefined;
  };
  const project = stringField('project');
  const title = stringField('title');
  const created = stringField('created');
  let tags: string[] = [];
  if (rawObj.tags !== undefined) {
    if (Array.isArray(rawObj.tags)) {
      tags = rawObj.tags.filter((t): t is string => {
        if (typeof t === 'string') return true;
        findings.push('root tags: non-string entry dropped');
        return false;
      });
    } else {
      findings.push('root tags: non-string entry dropped');
    }
  }
  let archived: boolean | undefined;
  if (rawObj.archived !== undefined) {
    if (typeof rawObj.archived === 'boolean') archived = rawObj.archived;
    else findings.push('root archived: not a boolean — dropped from conversion');
  }

  const candidate: DagFileV4 = {
    version: 4,
    workdir: parsed.dag.workdir,
    ...(project !== undefined ? { project } : {}),
    ...(title !== undefined ? { title } : {}),
    tags,
    ...(created !== undefined ? { created } : {}),
    ...(archived !== undefined ? { archived } : {}),
    axes: axis === 'main'
      ? [{ id: 'main', purpose, path: '.', steps }]
      : [
        { id: 'main', purpose: '', path: '.', steps: [] },
        { id: axis, purpose, path: '.', steps },
      ],
  };
  const candidateText = serializeDagV4(candidate);
  // The committed root must parse as v4 (spec §7) — validate the candidate
  // with the strict v4 parser BEFORE the journal/commit point (ticket 14).
  // A legacy id like `../x` or `a\b` becomes an invalid v4 step path; without
  // this check conversion reported success and every later v4 command
  // rejected the root as corrupt. Such an archive is refused untouched.
  const validation = parseDagV4(candidateText);
  if (!validation.dag) {
    throw new ConvertRefusedError(
      'convert refused: the generated v4 candidate does not parse — a committed root must always'
        + ' parse as v4, and this legacy root carries values that cannot survive verbatim'
        + ` (${validation.drift.join('; ')}) — fix the legacy workdir-dag.yaml and directories by hand first`,
    );
  }
  const outputHash = sha256(candidateText);

  const report: ConversionReport = {
    source_format: parsed.format,
    axis,
    steps_on_axis: steps.length,
    step_map: steps.map((s) => ({ id: s.id, path: s.path, axis })),
    invariants: {
      every_step_once_on_axis: true,
      verbatim_fields: [...VERBATIM_FIELDS],
      invented_none: [...INVENTED_NONE],
    },
    findings,
    notes: parsed.notes,
  };

  // --- Locked commit: revalidate the source, journal, then replace atomically ---

  const manifest: JournalManifest = {
    operation: 'convert',
    operation_uuid: randomUUID(),
    state: 'candidate',
    created_at: new Date().toISOString(),
    source: { file: 'workdir-dag.yaml', sha256: sourceHash, format: parsed.format },
    candidate: { file: 'candidate-v4.yaml', sha256: outputHash },
    report,
  };

  withWorkdirLock(workdirDir, 'convert', () => {
    const current = sha256(readFileSync(dagPath, 'utf8'));
    if (current !== sourceHash) {
      throw new SourceDriftError(
        `convert aborted: workdir-dag.yaml changed while converting ${dirName} — legacy root untouched; rerun workdir convert`,
      );
    }
    // Another converter may have saved evidence while this invocation waited.
    // Never replace an existing operation's journal with a newly generated one.
    if (existsSync(journalDir)) {
      throw new SourceDriftError('convert aborted: a conversion journal appeared while waiting — rerun workdir convert to resume it');
    }
    // Journal evidence is written inside the lock before the root replacement.
    mkdirSync(journalDir, { recursive: true });
    writeFileSync(join(journalDir, SOURCE_SNAPSHOT_FILE), sourceText, 'utf8');
    writeFileSync(join(journalDir, CANDIDATE_FILE), candidateText, 'utf8');
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    crashPoint('before-commit');
    atomicWrite(dagPath, candidateText);
    crashPoint('after-commit');
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...manifest, state: 'committed', committed_at: new Date().toISOString() }, null, 2),
      'utf8',
    );
  });

  return {
    ok: true,
    action: 'converted',
    workdir: dirName,
    axis,
    source_sha256: sourceHash,
    output_sha256: outputHash,
    steps: steps.length,
    journal: JOURNAL_DIRNAME,
    report,
    operation: manifest.operation_uuid,
  };
}

/** v4-root path (spec §7): a v4 root never reconverts. The journal is only
 *  validated/finalized — under the lock, with the root hash revalidated inside. */
function finalizeOrRejectV4(
  workdirDir: string,
  dirName: string,
  dagPath: string,
  manifestPath: string,
  options: ConvertOptions,
): ConvertOutcome {
  if (!existsSync(manifestPath)) {
    throw new ConvertRefusedError(
      'workdir is already format v4 and has no conversion journal — nothing to convert (a v4 root never reconverts)',
    );
  }

  return withWorkdirLock(workdirDir, 'convert', () => {
    // Re-read the manifest under the lock: a concurrent invocation may have
    // finalized it between our existence check and acquisition.
    const manifest = readManifest(manifestPath);
    const currentHash = sha256(readFileSync(dagPath, 'utf8'));
    if (manifest.state === 'committed') {
      if (currentHash !== manifest.candidate.sha256) {
        throw new ConvertRefusedError(
          'v4 root differs from the committed conversion journal — journal retained as historical evidence; nothing to do',
        );
      }
      const report = reportForCandidate(manifest, readFileSync(dagPath, 'utf8'), options);
      return {
        ok: true,
        action: 'already-converted',
        workdir: dirName,
        axis: report.axis,
        source_sha256: manifest.source.sha256,
        output_sha256: manifest.candidate.sha256,
        steps: report.steps_on_axis,
        journal: JOURNAL_DIRNAME,
        report,
        operation: manifest.operation_uuid,
      };
    }
    // state 'candidate': the process died between the root replacement and the
    // journal state update. Matching hash → finalize exactly once.
    if (currentHash !== manifest.candidate.sha256) {
      throw new ConvertRefusedError(
        'interrupted conversion journal does not match the current v4 root — journal retained; nothing to do',
      );
    }
    const report = reportForCandidate(manifest, readFileSync(dagPath, 'utf8'), options);
    writeFileSync(
      manifestPath,
      JSON.stringify(
        { ...manifest, state: 'committed', committed_at: new Date().toISOString(), finalized_after_interruption: true },
        null,
        2,
      ),
      'utf8',
    );
    return {
      ok: true,
      action: 'finalized',
      workdir: dirName,
      axis: report.axis,
      source_sha256: manifest.source.sha256,
      output_sha256: manifest.candidate.sha256,
      steps: report.steps_on_axis,
      journal: JOURNAL_DIRNAME,
      report,
      operation: manifest.operation_uuid,
    };
  });
}
