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
import { DAG_FILENAME, type DagFileV4, type DagFormat } from './schema.ts';

/** Conversion journal (spec §7): persisted evidence at the workdir root, retained
 *  forever — never auto-deleted, never a runtime compatibility file. */
export const JOURNAL_DIRNAME = 'workdir-convert-journal';
export const JOURNAL_MANIFEST = 'journal.json';
export const SOURCE_SNAPSHOT_FILE = 'source-snapshot.yaml';
export const CANDIDATE_FILE = 'candidate-v4.yaml';

export type ConvertAction = 'converted' | 'finalized' | 'already-converted';

export interface ConversionReport {
  source_format: DagFormat;
  steps_on_main: number;
  step_map: { id: string; path: string; axis: string }[];
  invariants: {
    every_step_once_on_main: boolean;
    verbatim_fields: string[];
    invented_none: string[];
  };
  /** pre-existing parse drift, verbatim */
  findings: string[];
  /** parse notes (e.g. legacy status inference), verbatim */
  notes: string[];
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
  report: ConversionReport;
}

export interface ConvertOutcome {
  ok: true;
  action: ConvertAction;
  workdir: string;
  axis: 'main';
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

/**
 * One-time journaled conversion of a legacy/v1/v2/v3 root to deterministic v4
 * (spec §7). Candidate generation happens outside the lock; the locked commit
 * re-reads the legacy source and aborts on hash drift, then atomically replaces
 * the authoritative root. A v4 root never reconverts — an interrupted conversion
 * may only validate/finalize its journal.
 */
export function convertWorkdir(workdirDir: string): ConvertOutcome {
  const dirName = workdirDir.split(/[\\/]/).pop()!;
  const dagPath = join(workdirDir, DAG_FILENAME);
  const journalDir = join(workdirDir, JOURNAL_DIRNAME);
  const manifestPath = join(journalDir, JOURNAL_MANIFEST);

  if (!existsSync(dagPath)) throw new UsageRefusedError(`no workdir-dag.yaml found in ${workdirDir}`);
  const sourceText = readFileSync(dagPath, 'utf8');
  const sourceHash = sha256(sourceText);

  if (peekIsV4(sourceText)) return finalizeOrRejectV4(workdirDir, dirName, dagPath, manifestPath);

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
  // Every recorded step lands exactly once on main, verbatim; path = the legacy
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
    axes: [{ id: 'main', purpose: '', path: '.', steps }],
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
    steps_on_main: steps.length,
    step_map: steps.map((s) => ({ id: s.id, path: s.path, axis: 'main' })),
    invariants: {
      every_step_once_on_main: true,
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
    // Journal evidence is written inside the lock, before the replacement: a
    // crash after this point leaves a resumable record; before it, the legacy
    // root is untouched and the next run rewrites the journal from scratch.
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
    axis: 'main',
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
): ConvertOutcome {
  if (!existsSync(manifestPath)) {
    throw new ConvertRefusedError(
      'workdir is already format v4 and has no conversion journal — nothing to convert (a v4 root never reconverts)',
    );
  }

  return withWorkdirLock(workdirDir, 'convert', () => {
    // Re-read the manifest under the lock: a concurrent invocation may have
    // finalized it between our existence check and acquisition.
    let manifest: JournalManifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as JournalManifest;
    } catch {
      throw new ConvertRefusedError('convert refused: conversion journal is unreadable — resolve workdir-convert-journal by hand');
    }
    const currentHash = sha256(readFileSync(dagPath, 'utf8'));
    if (manifest.state === 'committed') {
      if (currentHash !== manifest.candidate.sha256) {
        throw new ConvertRefusedError(
          'v4 root differs from the committed conversion journal — journal retained as historical evidence; nothing to do',
        );
      }
      return {
        ok: true,
        action: 'already-converted',
        workdir: dirName,
        axis: 'main',
        source_sha256: manifest.source.sha256,
        output_sha256: manifest.candidate.sha256,
        steps: manifest.report.steps_on_main,
        journal: JOURNAL_DIRNAME,
        report: manifest.report,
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
      axis: 'main',
      source_sha256: manifest.source.sha256,
      output_sha256: manifest.candidate.sha256,
      steps: manifest.report.steps_on_main,
      journal: JOURNAL_DIRNAME,
      report: manifest.report,
      operation: manifest.operation_uuid,
    };
  });
}
