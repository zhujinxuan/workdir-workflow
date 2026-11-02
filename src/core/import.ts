import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveDefaultRoot, resolveRoot, type WorkdirConfig } from './config.ts';
import { readDagOrThrow, recordImported } from './mutate.ts';
import { DAG_FILENAME, type ImportedFromEdge } from './schema.ts';
import { touch } from './touch.ts';

const toPosix = (p: string) => p.split(/[\\/]/).join('/');

/**
 * Resolve a source-workdir argument for import: an existing filesystem path wins
 * directly; otherwise the argument is a dirname searched across every configured
 * root (plus the resolved default root) at depth 1 and 2 — root/<name> and
 * root/<project>/<name>, covering both flat legacy trees and the project layout.
 * Candidates must be workdirs (workdir-dag.yaml present). Zero matches or
 * ambiguity → hard error listing what was searched.
 */
export function resolveSourceWorkdir(cfg: WorkdirConfig, srcArg: string): string {
  const direct = resolve(srcArg);
  if (existsSync(direct)) return direct;

  const roots = [...Object.values(cfg.roots)];
  const def = resolveDefaultRoot(cfg);
  if (def !== undefined && !roots.includes(def)) roots.push(def);

  const seen = new Set<string>();
  const candidates: string[] = [];
  const consider = (p: string) => {
    const r = resolve(p);
    if (seen.has(r) || !existsSync(join(r, DAG_FILENAME))) return;
    seen.add(r);
    candidates.push(r);
  };
  for (const root of roots) {
    if (!existsSync(root)) continue;
    consider(join(root, srcArg));
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) consider(join(root, entry.name, srcArg));
    }
  }
  if (candidates.length === 0) {
    throw new Error(`import: source workdir not found: ${srcArg} (searched roots: ${roots.join(', ')})`);
  }
  if (candidates.length > 1) {
    throw new Error(
      `import: source workdir is ambiguous: ${srcArg} matches ${candidates.length} workdirs:\n  ${candidates.join('\n  ')}`,
    );
  }
  return candidates[0];
}

/** Enumerate every file under a copy unit as a source-step-relative posix path. */
function enumerateFiles(abs: string, rel: string, out: string[]): void {
  if (statSync(abs).isFile()) {
    out.push(toPosix(rel));
    return;
  }
  const entries = readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of entries) enumerateFiles(join(abs, e.name), `${rel}/${e.name}`, out);
}

export interface ImportResult {
  /** Source workdir dirname (namespaces the destination). */
  source: string;
  sourceStep: string;
  /** Target step the data landed in. */
  step: string;
  /** Source-step-relative paths of every file copied. */
  files: string[];
  destBase: string;
}

/**
 * The sanctioned cross-workdir move: hard copy + provenance write + touch, one
 * act (ADR-0004 — never a link). Copies --paths (source-step-relative) else the
 * source step's whole outputs/ dir into <target>/<step>/imported/<src-workdir>/<src-step>/,
 * preserving relative structure. Target step default: explicit --into >
 * step-00-raw* > the single step > hard error. All source paths are validated
 * before anything is copied; one imported_from edge is appended per copied file;
 * step inputs are NOT modified (the io command owns them).
 */
export async function runImport(
  cfg: WorkdirConfig,
  srcArg: string,
  srcStep: string,
  targetWorkdir: string,
  opts: { into?: string; paths?: string[]; note?: string } = {},
): Promise<ImportResult> {
  const srcDir = resolveSourceWorkdir(cfg, srcArg);
  const srcDirname = basename(srcDir);
  const stepDir = join(srcDir, srcStep);

  const units = opts.paths ?? ['outputs'];
  const missing = units.filter((u) => !existsSync(join(stepDir, u))).map((u) => toPosix(join(srcStep, u)));
  if (missing.length > 0) {
    throw new Error(`import: source path(s) missing under ${stepDir}, nothing copied:\n  ${missing.join('\n  ')}`);
  }

  const dag = readDagOrThrow(targetWorkdir);
  const stepId =
    opts.into
    ?? dag.steps.find((s) => /^step-00-raw(-|$)/i.test(s.id))?.id
    ?? (dag.steps.length === 1 ? dag.steps[0].id : undefined);
  if (!stepId) {
    throw new Error(
      `import: no --into and no unambiguous target step (want step-00-raw or exactly one step);`
      + ` target steps: ${dag.steps.map((s) => s.id).join(', ') || '(none)'}`,
    );
  }
  if (!dag.steps.some((s) => s.id === stepId)) {
    throw new Error(`import: no such step in target workdir: ${stepId}`);
  }
  if (!existsSync(join(targetWorkdir, stepId))) {
    throw new Error(`import: target step directory missing: ${join(targetWorkdir, stepId)}`);
  }

  const destBase = join(targetWorkdir, stepId, 'imported', srcDirname, srcStep);
  const files: string[] = [];
  for (const unit of units) {
    const src = join(stepDir, unit);
    const rel = toPosix(unit);
    enumerateFiles(src, rel, files);
    const dest = join(destBase, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true, dereference: true }); // hard copy — never a link
  }

  const copiedAt = new Date().toISOString();
  const edges: ImportedFromEdge[] = files.map((path) => ({
    workdir: srcDirname,
    step: srcStep,
    path,
    copied_at: copiedAt,
    ...(opts.note !== undefined ? { note: opts.note } : {}),
  }));
  recordImported(targetWorkdir, stepId, edges);
  await touch(cfg.port, basename(targetWorkdir), 'imported', { step: stepId });
  return { source: srcDirname, sourceStep: srcStep, step: stepId, files, destBase };
}
