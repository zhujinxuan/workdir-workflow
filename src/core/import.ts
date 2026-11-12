import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { resolveDefaultRoot, resolveRoot } from './config.ts';
import type { WorkdirConfig } from './schema.ts';
import { UsageRefusedError } from './contract.ts';
import { todayStamp } from './mutate.ts';
import { readDagV4OrThrow } from './v4.ts';
import { parseDagV4, peekIsV4 } from './parse-v4.ts';
import { atomicWrite } from './fsutil.ts';
import { StalePreconditionError, withWorkdirLock } from './lock.ts';
import { serializeDagV4 } from './serialize-v4.ts';
import { DAG_FILENAME, type DagFileV4, type ImportedFromEdge } from './schema.ts';
import type { ImportStagingManifest } from './recover.ts';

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

/**
 * Resolve the source step directory for an import. The direct
 * workdir-root-relative path wins — legacy/flat layouts and explicit paths
 * (including a v4 axis path like `axis-1-main/step-00-raw`) are taken exactly
 * as given. Otherwise a bare step id resolves through the source root's v4
 * registry (read-only peek, no lock, never a write): steady-state v4 sources
 * keep their steps at registered paths, never at the workdir root. An
 * ambiguous bare id on a v4 source refuses — no silent axis choice.
 */
function resolveSourceStepDir(srcDir: string, srcStep: string): string {
  const direct = join(srcDir, srcStep);
  if (existsSync(direct) || srcStep.includes('/')) return direct;
  const dagPath = join(srcDir, DAG_FILENAME);
  const text = existsSync(dagPath) ? readFileSync(dagPath, 'utf8') : undefined;
  if (text === undefined || !peekIsV4(text)) return direct;
  const parsed = parseDagV4(text);
  if (!parsed.dag) return direct; // corrupt v4 source: never guessed — the caller reports the missing path
  const hits = parsed.dag.axes
    .flatMap((a) => a.steps.map((s) => ({ axis: a.id, step: s })))
    .filter((m) => m.step.id === srcStep);
  if (hits.length > 1) {
    throw new UsageRefusedError(
      `import: ambiguous source step id '${srcStep}' exists in ${hits.length} axes`
        + ` (${hits.map((h) => `${h.axis}/${h.step.id}`).join(', ')}) — pass the source-root-relative step path`,
    );
  }
  return hits.length === 1 ? join(srcDir, hits[0].step.path) : direct;
}

export interface ImportResult {
  /** Source workdir dirname (namespaces the destination). */
  source: string;
  sourceStep: string;
  /** Target step the data landed in. */
  step: string;
  /** The axis owning the step and its registered root-relative path. */
  axis: string;
  path: string;
  /** The locked operation UUID (reported after commit). */
  operation: string;
  /** Source-step-relative paths of every file copied. */
  files: string[];
  destBase: string;
}

/**
 * Resolve the import target step: `--into` takes a canonical `AXIS/STEP`
 * selector or a globally unique bare id; the default prefers the unambiguous
 * `step-00-raw*` across axes, then the single registered step. Ambiguity
 * refuses — no silent axis choice. Returns the step's registered path (the
 * physical install location) alongside its identity.
 */
function resolveV4ImportTarget(
  dag: DagFileV4,
  into: string | undefined,
): { axisId: string; stepId: string; path: string } {
  const everywhere = dag.axes.flatMap((a) => a.steps.map((s) => ({ axisId: a.id, step: s })));
  if (into) {
    if (into.includes('/')) {
      const [axisId, stepId] = into.split('/') as [string, string];
      const hit = everywhere.find((m) => m.axisId === axisId && m.step.id === stepId);
      if (!hit) throw new UsageRefusedError(`import: no such step: ${axisId}/${stepId}`);
      return { axisId, stepId, path: hit.step.path };
    }
    const hits = everywhere.filter((m) => m.step.id === into);
    if (hits.length === 0) throw new UsageRefusedError(`import: no such step: ${into}`);
    if (hits.length > 1) {
      throw new UsageRefusedError(
        `import: ambiguous step id: ${into} exists in ${hits.length} axes (${hits.map((h) => `${h.axisId}/${h.step.id}`).join(', ')}) — pass --into AXIS/STEP`,
      );
    }
    return { axisId: hits[0].axisId, stepId: hits[0].step.id, path: hits[0].step.path };
  }
  const raws = everywhere.filter((m) => /^step-00-raw(-|$)/i.test(m.step.id));
  if (raws.length > 1) {
    throw new UsageRefusedError(
      `import: no --into and step-00-raw is ambiguous across axes (${raws.map((h) => `${h.axisId}/${h.step.id}`).join(', ')}) — pass --into AXIS/STEP`,
    );
  }
  if (raws.length === 1) return { axisId: raws[0].axisId, stepId: raws[0].step.id, path: raws[0].step.path };
  if (everywhere.length === 1) {
    return { axisId: everywhere[0].axisId, stepId: everywhere[0].step.id, path: everywhere[0].step.path };
  }
  throw new UsageRefusedError(
    `import: no --into and no unambiguous target step (want step-00-raw or exactly one step);`
      + ` target steps: ${everywhere.map((m) => `${m.axisId}/${m.step.id}`).join(', ') || '(none)'}`,
  );
}

/**
 * The sanctioned cross-workdir move: hard copy + provenance write, one
 * act (ADR-0004 — never a link). Copies --paths (source-step-relative) else the
 * source step's whole outputs/ dir into <step>/imported/<src-workdir>/<src-step>/,
 * preserving relative structure. The source step is a source-root-relative
 * directory path, or a bare step id resolved through a v4 source's registered
 * paths (resolveSourceStepDir). Target step default: explicit --into >
 * step-00-raw > the single step; --into accepts AXIS/STEP and the install
 * location is the step's registered path. A legacy (v1/v2/v3) target root
 * refuses with the conversion instruction (readDagV4OrThrow). All source paths
 * are validated before anything is copied; one imported_from edge is appended
 * per copied file; step inputs are NOT modified (the io command owns them).
 *
 * Install is atomic (ticket 14, spec §6): the complete tree is hard-copied
 * into private `<step>/imported/.staging-<uuid>/tree/` staging outside the
 * lock, a completeness manifest (`import-manifest.json`: source pair, exact
 * destination and per-file path/length/SHA-256) is written when the copy has
 * finished, and the locked critical section performs ONE same-filesystem
 * rename of the complete tree onto its final path before the root commit
 * appends the provenance edges. An interruption therefore leaves only the
 * settled orphan classes — a private staging shell (manifest + tree, or a
 * pre-manifest shell) or a complete installed-but-unprovenanced tree — which
 * `workdir recover orphans/resume/discard` inventories and resolves. An
 * existing destination is never overwritten (an orphan path is never
 * overwritten; a registered import is refused as a duplicate).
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
  const stepDir = resolveSourceStepDir(srcDir, srcStep);

  const units = opts.paths ?? ['outputs'];
  const missing = units.filter((u) => !existsSync(join(stepDir, u))).map((u) => toPosix(join(srcStep, u)));
  if (missing.length > 0) {
    throw new Error(`import: source path(s) missing under ${stepDir}, nothing copied:\n  ${missing.join('\n  ')}`);
  }

  // Preparation read (outside the lock): resolve the target step against the
  // authoritative v4 root. A legacy root refuses right here (conversion
  // instruction). Revalidated against the latest root inside the critical
  // section before any commit.
  const dagPath = join(targetWorkdir, DAG_FILENAME);
  if (!existsSync(dagPath)) throw new UsageRefusedError(`no workdir-dag.yaml found in ${targetWorkdir}`);
  const target = resolveV4ImportTarget(readDagV4OrThrow(targetWorkdir), opts.into);
  if (!existsSync(join(targetWorkdir, target.path))) {
    throw new UsageRefusedError(`import: target step directory missing: ${join(targetWorkdir, target.path)}`);
  }

  const destBase = join(targetWorkdir, target.path, 'imported', srcDirname, srcStep);
  const importedRoot = join(targetWorkdir, target.path, 'imported');
  // Hard copy into private same-volume staging OUTSIDE the lock (spec §6:
  // copying never happens inside the critical section). A private uuid name
  // makes concurrent imports independent; the completeness manifest is
  // written only after every unit copied, so a crash leaves either
  // "manifest + complete tree" (resumable) or a bare shell (provably
  // incomplete) — never a half-proven final path.
  const staging = join(importedRoot, `.staging-${randomUUID()}`);
  mkdirSync(join(staging, 'tree'), { recursive: true });
  const files: string[] = [];
  try {
    for (const unit of units) {
      const src = join(stepDir, unit);
      const rel = toPosix(unit);
      enumerateFiles(src, rel, files);
      cpSync(src, join(staging, 'tree', rel), { recursive: true, dereference: true }); // hard copy — never a link
    }

    // Completeness manifest (ticket 14): binds every staged file by
    // path/length/SHA-256 plus the exact final destination and source pair.
    // Written before the lock — the critical section only renames and commits.
    const created = new Date().toISOString();
    const stagedFiles = files.map((rel) => {
      const bytes = readFileSync(join(staging, 'tree', ...rel.split('/')));
      return { path: rel, length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    });
    const manifest: ImportStagingManifest = {
      operation: 'import',
      created_at: created,
      source: { workdir: srcDirname, step: srcStep },
      dest: [...target.path.split('/'), 'imported', srcDirname, srcStep].join('/'),
      files: stagedFiles,
    };
    atomicWrite(join(staging, 'import-manifest.json'), JSON.stringify(manifest, null, 2));

    // Controlled interruption points (test instrumentation, spec §6 crash
    // classes): 'before-install' kills the process before the tree rename
    // (staging orphan); 'after-install' between installation and the root
    // commit (installed-but-unprovenanced orphan).
    if (process.env.WORKDIR_IMPORT_CRASH_POINT === 'before-install') process.exit(90);

    // Critical section: install the prepared tree at its final path with ONE
    // same-volume rename, then append provenance against the freshly
    // re-read root, then commit.
    const result = withWorkdirLock(targetWorkdir, 'import', (lock) => {
      const fresh = readDagV4OrThrow(targetWorkdir);
      const axis = fresh.axes.find((a) => a.id === target.axisId);
      const found = axis?.steps.find((s) => s.id === target.stepId);
      if (!found) {
        throw new StalePreconditionError(
          `stale precondition: target step gone in latest root: ${target.axisId}/${target.stepId}`,
        );
      }
      if (found.path !== target.path) {
        throw new StalePreconditionError(
          `stale precondition: target step ${target.axisId}/${target.stepId} moved from '${target.path}' to '${found.path}'`,
        );
      }
      if (existsSync(destBase)) {
        throw new UsageRefusedError(
          `import destination already exists: ${[...found.path.split('/'), 'imported', srcDirname, srcStep].join('/')}`
            + ' — an existing path is never overwritten; if it is an unregistered orphan, discard it first:'
            + ` workdir recover discard ${[...found.path.split('/'), 'imported', srcDirname, srcStep].join('/')}`,
        );
      }
      mkdirSync(dirname(destBase), { recursive: true });
      renameSync(join(staging, 'tree'), destBase); // complete tree, one atomic move
      if (process.env.WORKDIR_IMPORT_CRASH_POINT === 'after-install') process.exit(90);
      const edges: ImportedFromEdge[] = stagedFiles.map((f) => ({
        workdir: srcDirname,
        step: srcStep,
        path: f.path,
        copied_at: created,
        ...(opts.note !== undefined ? { note: opts.note } : {}),
      }));
      found.imported_from = [...(found.imported_from ?? []), ...edges];
      found.updated = todayStamp();
      atomicWrite(dagPath, serializeDagV4(fresh));
      return {
        source: srcDirname,
        sourceStep: srcStep,
        step: target.stepId,
        axis: target.axisId,
        path: found.path,
        operation: lock.operation_uuid,
        files,
        destBase,
      };
    });
    return result;
  } finally {
    // Normal completion: the tree moved out and the root committed — remove
    // the shell (manifest + empty tree dir). A real crash skips this and the
    // shell stays as the recovery evidence `recover orphans` inventories.
    rmSync(staging, { recursive: true, force: true });
  }
}
