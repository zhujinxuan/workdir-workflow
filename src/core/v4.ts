/**
 * Format-v4 model operations (ticket 03): create v4 workdirs, ordinary axes
 * with physical `axis-N-name` folders, per-axis steps with explicit
 * workdir-root-relative paths, and the step lifecycle — all through the
 * ticket-01 locked mutation path. Every mutation re-reads the latest root
 * under the lock and reports the operation UUID only after commit.
 *
 * v4 commands refuse legacy roots with an explicit conversion instruction
 * (spec §7: no legacy fallback, no conversion-on-read). Legacy roots are
 * served by the v2/v3 mutation functions in mutate.ts until `workdir convert`.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { UsageRefusedError } from './contract.ts';
import { findAxisOrRefuse, legacyRootRefusalText, LegacyRootRefusedError } from './refusals.ts';
import { SourceDriftError, StalePreconditionError, withWorkdirLock, type WorkdirLock } from './lock.ts';
import { atomicWrite } from './fsutil.ts';
import { parseDagV4, peekIsV4 } from './parse-v4.ts';
import { serializeDagV4 } from './serialize-v4.ts';
import { captureEnvironment, todayStamp, writeStepScaffold } from './mutate.ts';
import { DAG_FILENAME, AxisIdSchema, type AxisSpec, type DagFileV4, type Intake, type StepSpecV4, type StepStatus } from './schema.ts';
import { stepReference } from './step-reference.ts';
import { intakeSelectionProblem } from './intakes.ts';

/** The canonical main-axis id (spec §1: the converted primary axis is `main`). */
export const MAIN_AXIS_ID = 'main';
/** Physical folder prefix for ordinary axes: `axis-N-<id>` at the workdir root. */
const AXIS_DIR_PREFIX = 'axis-';

/** True when `child` equals or sits under `ancestor`; both posix relative
 *  paths where '.' means the workdir root. Pure string logic — the caller
 *  resolves cwd against the workdir before calling. */
function relAtOrUnder(ancestor: string, child: string): boolean {
  if (ancestor === '.') return true;
  return child === ancestor || child.startsWith(`${ancestor}/`);
}

/**
 * Load workdir-dag.yaml as format v4 or refuse. Missing file → usage refusal;
 * legacy (v1/v2/v3) root → LegacyRootRefusedError (conversion instruction);
 * drift → SourceDriftError (exit 3). Strict v4 parsing — no salvage.
 */
export function readDagV4OrThrow(workdirDir: string): DagFileV4 {
  const dagPath = join(workdirDir, DAG_FILENAME);
  if (!existsSync(dagPath)) {
    throw new UsageRefusedError(`no workdir-dag.yaml found in ${workdirDir}`);
  }
  const text = readFileSync(dagPath, 'utf8');
  if (!peekIsV4(text)) {
    throw new LegacyRootRefusedError(legacyRootRefusalText(workdirDir));
  }
  const parsed = parseDagV4(text);
  if (!parsed.dag) {
    throw new SourceDriftError(
      `workdir-dag.yaml is drifted, refusing to mutate: ${parsed.drift.join('; ')}`,
    );
  }
  return parsed.dag;
}

/**
 * The one v4 mutation commit path: acquire the lock, re-read the latest root
 * as strict v4, apply, atomically replace. `apply` receives the fresh dag and
 * the lock (for the operation UUID reported after commit). Long computation
 * stays outside; never call another mutation from inside `apply`.
 */
export function commitUnderLockV4<T>(
  workdirDir: string,
  operation: string,
  apply: (dag: DagFileV4, lock: { readonly operation_uuid: string }) => T,
): T {
  return withWorkdirLock(workdirDir, operation, (lock: WorkdirLock) => {
    // fresh strict-v4 read inside the critical section, then the atomic
    // root replacement — the same commit shape as the legacy commitUnderLock
    const dag = readDagV4OrThrow(workdirDir);
    const result = apply(dag, lock);
    atomicWrite(join(workdirDir, DAG_FILENAME), serializeDagV4(dag));
    return result;
  });
}

// ---------------------------------------------------------------------------
// Workdir creation
// ---------------------------------------------------------------------------

/**
 * Create a v4 workdir with the canonical main axis (spec §1, §8). The dated
 * directory is claimed by exclusive creation (no lock exists yet — the lock
 * lives inside the workdir being created and nothing shared is mutated).
 * The main axis gets a physical `axis-1-main` folder; converted roots are the
 * only roots whose main axis references root-level steps at `.`.
 */
export function createWorkdirV4(
  rootDir: string,
  caseName: string,
  opts: { skill?: string; title?: string; project?: string; tags?: string[] } = {},
): { dir: string; dirName: string; dag: DagFileV4; operation: string } {
  const dirName = `${todayStamp()}-${caseName}`;
  const dir = join(rootDir, dirName);
  if (existsSync(dir)) throw new Error(`workdir already exists: ${dir}`);
  mkdirSync(dir, { recursive: true });
  const mainPath = `${AXIS_DIR_PREFIX}1-${MAIN_AXIS_ID}`;
  mkdirSync(join(dir, mainPath));
  const tags = [...(opts.tags ?? []), ...(opts.skill ? [`skill:${opts.skill}`] : [])];
  const dag: DagFileV4 = {
    version: 4,
    workdir: dirName,
    ...(opts.project !== undefined ? { project: opts.project } : {}),
    ...(opts.title !== undefined ? { title: opts.title } : {}),
    tags,
    created: todayStamp(),
    axes: [
      {
        id: MAIN_AXIS_ID,
        ...(opts.title !== undefined ? { title: opts.title } : {}),
        purpose: opts.title ?? '',
        path: mainPath,
        steps: [],
      },
    ],
  };
  atomicWrite(join(dir, DAG_FILENAME), serializeDagV4(dag));
  return { dir, dirName, dag, operation: randomUUID() };
}

// ---------------------------------------------------------------------------
// Scope resolution: canonical selectors, --axis overrides, cwd inference
// ---------------------------------------------------------------------------

export interface ScopeQuery {
  /** Canonical `AXIS/STEP` selector or a bare step id. */
  selector?: string;
  /** Explicit --axis override. */
  axis?: string;
  /** Walk-up start for inference; defaults to process.cwd(). */
  cwd?: string;
}

/** cwd relative to the workdir, posix separators, '.' at the workdir root. */
function cwdRel(workdirDir: string, cwd?: string): string {
  const rel = relative(resolve(workdirDir), resolve(cwd ?? process.cwd()));
  return rel === '' ? '.' : rel.split(/[\\/]/).join('/');
}

export interface ResolvedScope {
  axis: AxisSpec;
  /** Set when the query resolves to one step. */
  step?: StepSpecV4;
  /** How the scope was found — reported in refusals. */
  via: 'selector' | 'axis-flag' | 'cwd-step' | 'cwd-axis' | 'unique-id';
}


function findStepInAxis(axis: AxisSpec, stepId: string): StepSpecV4 {
  const step = axis.steps.find((s) => s.id === stepId);
  if (!step) {
    throw new UsageRefusedError(
      `no such step in axis ${axis.id}: ${stepId} (steps: ${axis.steps.map((s) => s.id).join(', ') || 'none'})`,
    );
  }
  return step;
}

/** A registered step's logical owner takes precedence over its folder's axis. */
function stepAtCwd(dag: DagFileV4, rel: string): { axis: AxisSpec; step: StepSpecV4; via: 'cwd-step' } | undefined {
  const matches: { axis: AxisSpec; step: StepSpecV4; via: 'cwd-step' }[] = [];
  for (const axis of dag.axes) {
    for (const step of axis.steps) {
      if (step.path !== '.' && relAtOrUnder(step.path, rel)) matches.push({ axis, step, via: 'cwd-step' });
    }
  }
  if (matches.length > 1) {
    throw new UsageRefusedError(
      `ambiguous scope: cwd is inside ${matches.length} registered step paths`
        + ` (${matches.map(({ step }) => step.path).join(', ')}) — pass a canonical AXIS/STEP selector`,
    );
  }
  return matches[0];
}

/**
 * Resolve an axis: canonical `AXIS/STEP` selector axis part, explicit --axis,
 * then registered-path cwd inference. At the workdir root with no override
 * this refuses: axis-scoped mutations never fall back to main (spec §8 — main
 * is never silently selected). Converted root-level locations infer through
 * step paths, never through the axis `.` path.
 */
export function resolveAxisRef(dag: DagFileV4, workdirDir: string, q: ScopeQuery): ResolvedScope {
  if (q.selector && q.selector.includes('/')) {
    return { axis: findAxisOrRefuse(dag, q.selector.split('/')[0]), via: 'selector' };
  }
  if (q.axis) return { axis: findAxisOrRefuse(dag, q.axis), via: 'axis-flag' };
  // Registered step ownership wins even when the step lives in another axis's
  // folder. '.' (a converted root-backed axis) deliberately claims nothing.
  const rel = cwdRel(workdirDir, q.cwd);
  if (rel !== '.') {
    const current = stepAtCwd(dag, rel);
    if (current) return current;
    const containing = dag.axes.filter((a) => a.path !== '.' && relAtOrUnder(a.path, rel));
    if (containing.length > 1) {
      throw new UsageRefusedError(
        `ambiguous scope: cwd is inside ${containing.length} registered axis paths`
          + ` (${containing.map((a) => a.path).join(', ')}) — pass --axis or a canonical AXIS/STEP selector`,
      );
    }
    if (containing.length === 1) return { axis: containing[0], via: 'cwd-axis' };
  }
  throw new UsageRefusedError(
    'no axis in scope: pass --axis <id> at the workdir root (main is never selected by default)'
      + ' or use a canonical AXIS/STEP selector',
  );
}

/**
 * Resolve a step for step-scoped commands. Precedence: canonical `AXIS/STEP`
 * selector, explicit --axis, cwd inference (registered step path beats axis
 * path), then a whole-root bare id when it is globally unique. Ambiguous and
 * unregistered selections refuse (exit 2) — never a silent main default.
 */
export function resolveStepRef(dag: DagFileV4, workdirDir: string, q: ScopeQuery): ResolvedScope {
  if (q.selector && q.selector.includes('/')) {
    const [axisId, stepId] = q.selector.split('/') as [string, string];
    const axis = findAxisOrRefuse(dag, axisId);
    if (q.axis && q.axis !== axisId) {
      throw new UsageRefusedError(`selector axis ${axisId} conflicts with --axis ${q.axis}`);
    }
    return { axis, step: findStepInAxis(axis, stepId), via: 'selector' };
  }

  const bare = q.selector;
  if (q.axis) {
    // Explicit --axis overrides any cwd inference — never merged, never guessed.
    const axis = findAxisOrRefuse(dag, q.axis);
    return { axis, step: bare ? findStepInAxis(axis, bare) : undefined, via: 'axis-flag' };
  }

  const rel = cwdRel(workdirDir, q.cwd);
  if (rel !== '.') {
    const current = stepAtCwd(dag, rel);
    if (current) {
      const { axis, step } = current;
      if (!bare || bare === step.id) return current;
      // a different bare id is searched within the cwd-inferred axis
      return { axis, step: findStepInAxis(axis, bare), via: 'cwd-axis' };
    }
    // Inside an axis folder (but no step): bare ids resolve within that axis.
    const containing = dag.axes.filter((a) => a.path !== '.' && relAtOrUnder(a.path, rel));
    if (containing.length > 1) {
      throw new UsageRefusedError(
        `ambiguous scope: cwd is inside ${containing.length} registered axis paths`
          + ` (${containing.map((a) => a.path).join(', ')}) — pass --axis or a canonical AXIS/STEP selector`,
      );
    }
    if (containing.length === 1) {
      const axis = containing[0];
      if (!bare) return { axis, via: 'cwd-axis' };
      return { axis, step: findStepInAxis(axis, bare), via: 'cwd-axis' };
    }
  }

  if (!bare) {
    throw new UsageRefusedError(
      'no step in scope: run inside the step directory, pass a canonical AXIS/STEP selector, or pass --axis <id>',
    );
  }
  // Bare id at an un-inferred location: allowed only when globally unique
  // across the whole root — never guessed per axis, main never assumed.
  const everywhere = dag.axes.flatMap((a) => a.steps.map((s) => ({ axis: a, step: s })))
    .filter((m) => m.step.id === bare);
  if (everywhere.length === 0) {
    throw new UsageRefusedError(
      `no such step: ${bare} (registered: ${dag.axes.flatMap((a) => a.steps.map((s) => `${a.id}/${s.id}`)).join(', ') || 'none'})`,
    );
  }
  if (everywhere.length > 1) {
    throw new UsageRefusedError(
      `ambiguous step id: ${bare} exists in ${everywhere.length} axes (${everywhere.map((m) => `${m.axis.id}/${m.step.id}`).join(', ')})`
        + ' — pass a canonical AXIS/STEP selector or --axis <id>',
    );
  }
  return { axis: everywhere[0].axis, step: everywhere[0].step, via: 'unique-id' };
}

// ---------------------------------------------------------------------------
// Axes
// ---------------------------------------------------------------------------

export interface AxisCreated {
  axis: string;
  title?: string;
  path: string;
  purpose: string;
  operation: string;
  /** Set for branch axes: the inclusive `{axis, anchor}` source origin. */
  branch_origin?: { axis: string; anchor: string };
  /** Set for continuation axes: the peer axis being continued. */
  continues_from?: string;
  /** Names of the explicitly selected intakes created with the axis. */
  intakes?: string[];
}

/** One `--intakes name=AXIS/RESULT` spec (followers only — pins carry a
 *  mandatory reason and are made explicitly with `intake pin`). */
interface ParsedIntakeSpec {
  name: string;
  axis: string;
  result: string;
}

function parseIntakeSpec(raw: string): ParsedIntakeSpec {
  const eq = raw.indexOf('=');
  if (eq <= 0 || eq === raw.length - 1) {
    throw new UsageRefusedError(
      `invalid intake spec '${raw}' — use name=AXIS/RESULT (lowercase slugs); pins are made explicitly with: workdir intake pin <name> --revision <full revision id> --reason <text>`,
    );
  }
  const name = raw.slice(0, eq);
  if (!AxisIdSchema.safeParse(name).success) {
    throw new UsageRefusedError(
      `invalid intake name '${name}' in '${raw}' — intake names are lowercase ASCII slugs (a-z, 0-9, hyphens)`,
    );
  }
  const rest = raw.slice(eq + 1);
  if (rest.includes('@')) {
    throw new UsageRefusedError(
      `intake spec '${raw}' pins through '@' — branch creation selects followers only;`
        + ' pin explicitly afterwards: workdir intake pin <name> --revision <full revision id> --reason <text>',
    );
  }
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1 || rest.slice(slash + 1).includes('/')) {
    throw new UsageRefusedError(`invalid intake spec '${raw}' — the source must be canonical AXIS/RESULT`);
  }
  const axis = rest.slice(0, slash);
  const result = rest.slice(slash + 1);
  if (!AxisIdSchema.safeParse(axis).success || !AxisIdSchema.safeParse(result).success) {
    throw new UsageRefusedError(`invalid intake spec '${raw}' — axis and result names are lowercase slugs`);
  }
  return { name, axis, result };
}

/** Continuation lineage must stay acyclic (spec §1): walk the `continues_from`
 *  chain from `from` and refuse when it revisits an axis (a committed cycle is
 *  hand-edited state; creation never joins one). Returns the problem or null. */
function lineageProblem(dag: DagFileV4, from: string): string | null {
  const seen = new Set<string>();
  let cur: string | undefined = from;
  while (cur !== undefined) {
    if (seen.has(cur)) {
      return `continuation lineage is cyclic at '${cur}' (${[...seen, cur].join(' -> ')}) — lineage must stay acyclic`;
    }
    seen.add(cur);
    cur = dag.axes.find((a) => a.id === cur)?.continues_from;
  }
  return null;
}

/**
 * Create an axis (spec §1): stable lowercase-slug id independent of paths,
 * declared purpose, physical `axis-N-name` folder at the workdir root. Folder
 * numbering continues the existing axis folders; registered and unregistered
 * filesystem collisions both skip to the next number (exclusive mkdir).
 *
 * Ticket-08 forms share this one locked commit:
 *  - ordinary axis: no lineage options;
 *  - branch axis (`--branch-from AXIS/STEP`): records the inclusive
 *    `{axis, anchor}` origin — the source keeps its own later integration
 *    steps, nothing is copied, moved or rerouted;
 *  - continuation axis (`--continues-from AXIS`): records acyclic peer
 *    lineage only — no inherited purpose, contract, verification, dependencies
 *    or delivery targets;
 *  - every form accepts explicit follower intakes (`--intakes name=AXIS/RESULT`);
 *    on branch axes the resolved current revision must lie within the eligible
 *    source range through the anchor (inclusive). Pins are deliberate
 *    follow-up mutations (`intake pin`), never implied by creation.
 */
export function createAxis(
  workdirDir: string,
  opts: {
    id: string;
    title?: string;
    purpose: string;
    branchFrom?: string;
    continuesFrom?: string;
    intakes?: string[];
  },
): AxisCreated {
  const id = opts.id;
  if (!AxisIdSchema.safeParse(id).success) {
    throw new UsageRefusedError(
      `invalid axis id: '${id}' — use lowercase ASCII slugs (a-z, 0-9, hyphens; starts with a letter or digit)`,
    );
  }
  if (!opts.purpose || !opts.purpose.trim()) {
    throw new UsageRefusedError('axis new requires --purpose <text> (the axis consumer-facing purpose)');
  }
  if (opts.branchFrom !== undefined && opts.continuesFrom !== undefined) {
    throw new UsageRefusedError(
      'an axis is either a branch (--branch-from AXIS/STEP) or a continuation (--continues-from AXIS), never both',
    );
  }
  // Grammar checks happen outside the lock; existence/eligibility revalidate
  // against the latest root inside it.
  let branch: { axis: string; anchor: string } | undefined;
  if (opts.branchFrom !== undefined) {
    const slash = opts.branchFrom.indexOf('/');
    if (slash <= 0 || slash === opts.branchFrom.length - 1 || opts.branchFrom.slice(slash + 1).includes('/')) {
      throw new UsageRefusedError(
        `invalid --branch-from '${opts.branchFrom}' — use the canonical AXIS/STEP selector (the anchor step is included in the eligible source range)`,
      );
    }
    branch = { axis: opts.branchFrom.slice(0, slash), anchor: opts.branchFrom.slice(slash + 1) };
  }
  const specs = (opts.intakes ?? []).map(parseIntakeSpec);
  const specNames = new Set<string>();
  for (const s of specs) {
    if (specNames.has(s.name)) {
      throw new UsageRefusedError(`duplicate intake name '${s.name}' in --intakes`);
    }
    specNames.add(s.name);
  }

  return commitUnderLockV4(workdirDir, 'axis-new', (dag, lock) => {
    if (dag.axes.some((a) => a.id === id)) {
      throw new UsageRefusedError(`axis id already exists: ${id}`);
    }
    if (branch !== undefined) {
      const srcAxis = dag.axes.find((a) => a.id === branch!.axis);
      if (!srcAxis) {
        throw new UsageRefusedError(
          `no such source axis: ${branch.axis} (axes: ${dag.axes.map((a) => a.id).join(', ') || 'none'})`,
        );
      }
      if (!srcAxis.steps.some((s) => s.id === branch!.anchor)) {
        throw new UsageRefusedError(
          `no such anchor step in axis ${branch.axis}: ${branch.anchor}`
            + ` (steps: ${srcAxis.steps.map((s) => s.id).join(', ') || 'none'})`,
        );
      }
    }
    if (opts.continuesFrom !== undefined) {
      const srcAxis = dag.axes.find((a) => a.id === opts.continuesFrom);
      if (!srcAxis) {
        throw new UsageRefusedError(
          `no such continuation peer: ${opts.continuesFrom} (axes: ${dag.axes.map((a) => a.id).join(', ') || 'none'})`,
        );
      }
      const lin = lineageProblem(dag, opts.continuesFrom);
      if (lin) throw new UsageRefusedError(lin);
    }

    const registered = new Set<string>([
      ...dag.axes.map((a) => a.path),
      ...dag.axes.flatMap((a) => a.steps.map((s) => s.path)),
    ]);
    // Folder numbers are creation order: continue after the highest existing
    // axis folder (a converted main at '.' contributes nothing).
    let n = 1;
    for (const a of dag.axes) {
      const m = /^axis-(\d+)-/.exec(a.path);
      if (m) n = Math.max(n, Number.parseInt(m[1], 10) + 1);
    }
    let path = '';
    for (;; n++) {
      const candidate = `${AXIS_DIR_PREFIX}${n}-${id}`;
      if (registered.has(candidate)) continue;
      try {
        mkdirSync(join(workdirDir, candidate));
        path = candidate;
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }

    // Explicit intakes (spec user story 5: only explicitly selected results).
    const intakeRecords: Intake[] = [];
    for (const s of specs) {
      const srcAxis = dag.axes.find((a) => a.id === s.axis);
      if (!srcAxis) {
        throw new UsageRefusedError(
          `no such source axis for intake '${s.name}': ${s.axis} (axes: ${dag.axes.map((a) => a.id).join(', ') || 'none'})`,
        );
      }
      if (s.axis === id) {
        throw new UsageRefusedError(`intake '${s.name}' cannot consume axis ${id}'s own result '${s.result}'`);
      }
      const registry = (srcAxis.results ?? []).find((r) => r.name === s.result);
      if (!registry) {
        const names = (srcAxis.results ?? []).map((r) => r.name);
        throw new UsageRefusedError(
          `no such result in axis ${srcAxis.id} for intake '${s.name}': ${s.result} (results: ${names.join(', ') || 'none'})`,
        );
      }
      if (registry.superseded_by) {
        throw new UsageRefusedError(
          `source result '${s.axis}/${s.result}' is superseded by '${registry.superseded_by}'`
            + ` — intakes bind to the corrected result (follower migration is explicit)`,
        );
      }
      const current = registry.current_revision ?? undefined;
      if (current === undefined) {
        throw new UsageRefusedError(
          `source result '${s.axis}/${s.result}' has no current revision — publish it before selecting it`,
        );
      }
      const probe: AxisSpec = { id, purpose: opts.purpose, path, steps: [], ...(branch !== undefined ? { branch_origin: branch } : {}) };
      const problem = intakeSelectionProblem(dag, probe, s.axis, s.result, current);
      if (problem) throw new UsageRefusedError(problem);
      intakeRecords.push({ name: s.name, source: { axis: s.axis, result: s.result } });
    }

    const axis: AxisSpec = {
      id,
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      purpose: opts.purpose,
      path,
      steps: [],
      ...(branch !== undefined ? { branch_origin: branch } : {}),
      ...(opts.continuesFrom !== undefined ? { continues_from: opts.continuesFrom } : {}),
      ...(intakeRecords.length > 0 ? { intakes: intakeRecords } : {}),
    };
    dag.axes.push(axis);
    return {
      axis: id,
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      path,
      purpose: opts.purpose,
      ...(branch !== undefined ? { branch_origin: branch } : {}),
      ...(opts.continuesFrom !== undefined ? { continues_from: opts.continuesFrom } : {}),
      ...(intakeRecords.length > 0 ? { intakes: intakeRecords.map((i) => i.name) } : {}),
      operation: lock.operation_uuid,
    };
  });
}

/** Update the description without changing axis identity or ownership. */
export function describeAxisV4(
  workdirDir: string,
  axisId: string,
  { title, purpose }: { title?: string; purpose?: string },
): { axis: string; title?: string; purpose: string; operation: string } {
  if (title === undefined && purpose === undefined) {
    throw new UsageRefusedError('axis describe requires --title <text> or --purpose <text>');
  }
  if (title !== undefined && !title.trim()) throw new UsageRefusedError('axis describe --title must be nonblank');
  if (purpose !== undefined && !purpose.trim()) throw new UsageRefusedError('axis describe --purpose must be nonblank');
  return commitUnderLockV4(workdirDir, 'axis-describe', (dag, lock) => {
    const axis = findAxisOrRefuse(dag, axisId);
    if (title !== undefined) axis.title = title;
    if (purpose !== undefined) axis.purpose = purpose;
    return {
      axis: axis.id,
      ...(axis.title !== undefined ? { title: axis.title } : {}),
      purpose: axis.purpose,
      operation: lock.operation_uuid,
    };
  });
}

export interface AxisRelocated {
  axis_id: string;
  old_path: string;
  new_path: string;
  changed: boolean;
  moved: Array<{ old_path: string; new_path: string }>;
}

/** Relocation deliberately supports converted root-backed axes only. Moving
 * live paths with captured contracts requires a separate, explicit migration. */
export function relocateAxisV4(
  workdirDir: string,
  axisId: string,
  opts: { path: string; include?: string[] },
): AxisRelocated {
  const destination = opts.path;
  if (!AxisIdSchema.safeParse(axisId).success
    || !new RegExp(`^axis-[1-9][0-9]*-${axisId}$`).test(destination)) {
    throw new UsageRefusedError(`axis relocate requires a canonical root-level --path axis-N-${axisId}`);
  }
  const fold = (path: string): string => path.toLowerCase();
  const overlaps = (a: string, b: string): boolean =>
    relAtOrUnder(fold(a), fold(b)) || relAtOrUnder(fold(b), fold(a));
  const canonicalSource = (path: string): void => {
    if (!path || path.split('/').some((part) =>
      !part || part === '.' || part === '..' || /[<>:"\\|?*\x00-\x1f]/.test(part)
      || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw new UsageRefusedError(`unsafe relocation source path: '${path}'`);
    }
  };
  const managed = (path: string): boolean => {
    const first = fold(path.split('/')[0]!);
    return ['publications', 'reviews', 'deliveries', 'workdir-convert-journal', DAG_FILENAME, 'workdir.lock'].includes(first)
      || first.startsWith('workdir.lock.quarantine-') || first.startsWith('.workdir.lock-');
  };
  // Inspect every component without following links; case-only aliases must
  // refuse even on a case-sensitive host, rather than becoming Windows merges.
  const directoryAt = (path: string): boolean => {
    let current = workdirDir;
    for (const part of path.split('/')) {
      const matches = readdirSync(current).filter((entry) => fold(entry) === fold(part));
      if (matches.length === 0) return false;
      if (matches.length !== 1 || matches[0] !== part) {
        throw new UsageRefusedError(`case-insensitive relocation collision at '${path}'`);
      }
      current = join(current, part);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new UsageRefusedError(`relocation source must be a real directory, not a link: '${path}'`);
      }
    }
    return true;
  };
  const refuseTreeLinks = (path: string): void => {
    const visit = (absolute: string): void => {
      for (const entry of readdirSync(absolute, { withFileTypes: true })) {
        const child = join(absolute, entry.name);
        if (entry.isSymbolicLink()) {
          throw new UsageRefusedError(`relocation source contains a link: '${relative(workdirDir, child)}'`);
        }
        if (entry.isDirectory()) visit(child);
      }
    };
    visit(join(workdirDir, path));
  };
  return withWorkdirLock(workdirDir, 'axis-relocate', () => {
    const dag = readDagV4OrThrow(workdirDir);
    const axis = findAxisOrRefuse(dag, axisId);
    const alreadyThere = axis.path === destination;
    if (axis.path !== '.' && !alreadyThere) {
      throw new UsageRefusedError(`axis relocate supports root-backed axes only; ${axisId} is at '${axis.path}'`);
    }
    const sources = axis.steps.map((step) => {
      if (alreadyThere && (!step.path.startsWith(`${destination}/`)
        || step.path.slice(destination.length + 1).includes('/'))) {
        throw new UsageRefusedError(`already-relocated step is not a direct child of '${destination}': '${step.path}'`);
      }
      return alreadyThere ? step.path.slice(destination.length + 1) : step.path;
    });
    sources.push(...(opts.include ?? []));
    const moves = sources.map((source) => {
      canonicalSource(source);
      if (managed(source) || overlaps(source, destination)) {
        throw new UsageRefusedError(`relocation source overlaps managed storage or destination: '${source}'`);
      }
      return { old_path: source, new_path: `${destination}/${source.split('/').at(-1)!}` };
    });
    for (let i = 0; i < moves.length; i++) {
      for (let j = 0; j < i; j++) {
        if (overlaps(moves[i]!.old_path, moves[j]!.old_path)
          || fold(moves[i]!.new_path) === fold(moves[j]!.new_path)) {
          throw new UsageRefusedError(`overlapping or duplicate-basename relocation sources: '${moves[j]!.old_path}', '${moves[i]!.old_path}'`);
        }
      }
    }
    for (const other of dag.axes) {
      if (other.id === axisId) continue;
      const owned = [...(other.path === '.' ? [] : [other.path]), ...other.steps.map((step) => step.path)];
      for (const path of owned) {
        canonicalSource(path);
        if (overlaps(destination, path) || moves.some((move) => overlaps(move.old_path, path))) {
          throw new UsageRefusedError(`relocation overlaps another axis '${other.id}' at '${path}'`);
        }
      }
    }
    const storagePaths = [
      ...dag.axes.flatMap((owner) => [
        ...(owner.results ?? []).flatMap((result) => result.revisions.map((revision) => revision.path)),
        ...(owner.reviews ?? []).flatMap((registry) => registry.reviews.map((review) => review.path)),
      ]),
      ...(dag.deliveries ?? []).map((delivery) => delivery.path),
    ];
    for (const path of storagePaths) {
      canonicalSource(path);
      if (overlaps(destination, path) || moves.some((move) => overlaps(move.old_path, path))) {
        throw new UsageRefusedError(`relocation overlaps registered managed storage at '${path}'`);
      }
    }
    if (alreadyThere) {
      if (!directoryAt(destination)) throw new UsageRefusedError(`relocated axis directory is missing: '${destination}'`);
      for (const move of moves) {
        if (directoryAt(move.old_path) || !directoryAt(move.new_path)) {
          throw new UsageRefusedError(`relocation no-op requires source absent and destination present: '${move.old_path}' -> '${move.new_path}'`);
        }
        refuseTreeLinks(move.new_path);
      }
      return { axis_id: axisId, old_path: destination, new_path: destination, changed: false, moved: [] };
    }
    if (directoryAt(destination)) {
      throw new UsageRefusedError(`relocation destination already exists; refusing collision or merge: '${destination}'`);
    }
    for (const move of moves) {
      if (!directoryAt(move.old_path)) {
        throw new UsageRefusedError(`relocation source directory is missing: '${move.old_path}'`);
      }
      refuseTreeLinks(move.old_path);
    }
    if ((axis.results ?? []).some((result) => result.revisions.length > 0)
      || axis.steps.some((step) => (step.integrations ?? []).length > 0
        || (step.typed_inputs ?? []).some((input) => input.fingerprints.length > 0))) {
      throw new UsageRefusedError(`axis '${axisId}' has publications, integrations or captured fingerprints; relocation would invalidate immutable contracts`);
    }
    // Historical observations anywhere in the root must stay valid, not just
    // observations on the relocated axis. Never rewrite their evidence.
    for (const other of dag.axes) {
      for (const step of other.steps) {
        const captured = [
          ...(step.typed_inputs ?? []).flatMap((input) => input.fingerprints),
          ...(step.integrations ?? []).flatMap((integration) => integration.inputs.flatMap((input) =>
            input.kind === 'handoff' ? input.fingerprints : [])),
        ];
        if (captured.some((fingerprint) => moves.some((move) => overlaps(move.old_path, fingerprint.path)))) {
          throw new UsageRefusedError(`relocation would invalidate captured fingerprint contracts on '${other.id}/${step.id}'`);
        }
      }
    }
    axis.path = destination;
    for (let i = 0; i < axis.steps.length; i++) axis.steps[i]!.path = moves[i]!.new_path;
    const remapLegacy = (value: string): string => {
      // Only unmistakable direct root-relative paths: not prose, annotations,
      // external paths, sibling references, or provenance records.
      if (/[\s\\:]/.test(value) || value.split('/').some((part) => !part || part === '.' || part === '..')) return value;
      const move = moves.find((candidate) =>
        value === candidate.old_path || value.startsWith(`${candidate.old_path}/`));
      return move ? `${move.new_path}${value.slice(move.old_path.length)}` : value;
    };
    for (const liveAxis of dag.axes) {
      for (const step of liveAxis.steps) {
        step.inputs = step.inputs.map(remapLegacy);
        step.outputs = step.outputs.map(remapLegacy);
        step.adhoc_outputs = step.adhoc_outputs.map(remapLegacy);
      }
    }
    const candidate = serializeDagV4(dag);
    const parsed = parseDagV4(candidate);
    if (!parsed.dag) {
      throw new UsageRefusedError(`relocation candidate is invalid: ${parsed.drift.join('; ')}`);
    }
    const completed: typeof moves = [];
    let created = false;
    try {
      mkdirSync(join(workdirDir, destination));
      created = true;
      for (const move of moves) {
        renameSync(join(workdirDir, move.old_path), join(workdirDir, move.new_path));
        completed.push(move);
      }
      atomicWrite(join(workdirDir, DAG_FILENAME), candidate);
    } catch (error) {
      const unresolved: string[] = [];
      for (let i = completed.length - 1; i >= 0; i--) {
        const move = completed[i]!;
        try {
          // A concurrently-created source must never be overwritten by rollback.
          if (directoryAt(move.old_path)) throw new Error('original source is occupied');
          renameSync(join(workdirDir, move.new_path), join(workdirDir, move.old_path));
        } catch (rollbackError) {
          unresolved.push(`'${move.new_path}' -> '${move.old_path}': ${String(rollbackError)}`);
        }
      }
      if (created) {
        try {
          // Non-recursive removal only: unresolved payload is never deleted.
          rmdirSync(join(workdirDir, destination));
        } catch (cleanupError) {
          unresolved.push(`target '${destination}' retained: ${String(cleanupError)}`);
        }
      }
      if (unresolved.length > 0) {
        throw new Error(`axis relocation failed (${String(error)}); rollback incomplete; unresolved locations: ${unresolved.join('; ')}`, { cause: error });
      }
      throw error;
    }
    return { axis_id: axisId, old_path: '.', new_path: destination, changed: true, moved: moves };
  });
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

const RAW_STEP_PATTERN = /^step-00-raw(?:-|$)/i;
/** Non-raw steps an axis may hold before the split/continuation proposal. */
const PROPOSAL_THRESHOLD = 12;

/** Spec §1 user story 10: informational proposal once an axis reaches twelve
 *  non-raw steps — never an automatic split, continuation or axis creation. */
export function axisProposal(axis: AxisSpec): { non_raw_steps: number; hint: string } | undefined {
  const nonRaw = axis.steps.filter((s) => !RAW_STEP_PATTERN.test(s.id)).length;
  if (nonRaw < PROPOSAL_THRESHOLD) return undefined;
  return {
    non_raw_steps: nonRaw,
    hint: `axis '${axis.id}' has ${nonRaw} non-raw steps — consider splitting into a new axis or a continuation (nothing was created automatically)`,
  };
}

function stepNumber(id: string): number | undefined {
  const m = /^step-(\d+)-/i.exec(id);
  return m ? Number.parseInt(m[1], 10) : undefined;
}

export interface StepCreated {
  axis: string;
  step: string;
  path: string;
  proposal?: { non_raw_steps: number; hint: string };
  operation: string;
}

/**
 * Create a physical per-axis step (spec §1): numbering restarts within each
 * axis (zero-padded creation order), the directory lands inside the axis
 * folder, and the registered `path` is the explicit workdir-root-relative
 * location. Environment capture (git checkout walk-up) happens outside the
 * lock; id/path allocation revalidates against the latest root inside it.
 */
export function createStepV4(
  workdirDir: string,
  name: string,
  opts: {
    axis?: string;
    selector?: string;
    cwd?: string;
    description?: string;
    inputs?: string[];
    skill?: string;
    fromCheckout?: string;
    tools?: string[];
  } = {},
): StepCreated {
  if (!name || !name.trim()) throw new UsageRefusedError('step new requires a non-empty <name>');
  // Long computation (git environment capture spawns git) stays outside the
  // lock; the critical section only allocates the id and commits.
  const captureFrom = opts.fromCheckout ?? opts.cwd ?? process.cwd();
  const environment = captureEnvironment(captureFrom, opts.tools ?? []);

  return commitUnderLockV4(workdirDir, 'step-new', (dag, lock) => {
    const axisRef = resolveAxisRef(dag, workdirDir, { selector: opts.selector, axis: opts.axis, cwd: opts.cwd });
    const axisIndex = dag.axes.findIndex((a) => a.id === axisRef.axis.id);
    const axis = dag.axes[axisIndex];

    const existingNums = axis.steps.map((s) => stepNumber(s.id)).filter((n): n is number => n !== undefined);
    let nn = existingNums.length === 0 ? 0 : Math.max(...existingNums) + 1;
    const takenIds = new Set(axis.steps.map((s) => s.id));

    let stepId: string;
    let path: string;
    for (;;) {
      stepId = `step-${String(nn).padStart(2, '0')}-${name}`;
      path = axis.path === '.' ? stepId : `${axis.path}/${stepId}`;
      // Creation-order ids are per-axis, but registered paths are unique
      // across the whole root — skip both id collisions and any path a
      // registered step (of any axis) or axis already claims.
      const idTaken = takenIds.has(stepId);
      const pathTaken = dag.axes.some(
        (a) => a.steps.some((s) => s.path === path) || a.path === path,
      );
      if (idTaken || pathTaken) {
        nn++;
        continue;
      }
      try {
        // Exclusive mkdir: an unregistered leftover directory also skips to
        // the next number (never overwritten).
        mkdirSync(join(workdirDir, path));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        nn++;
      }
    }

    writeStepScaffold(join(workdirDir, path), stepId);
    if (!environment) {
      process.stderr.write(
        `note: no git checkout found at or above ${captureFrom} — environment block omitted for ${stepId}\n`,
      );
    }

    const step: StepSpecV4 = {
      id: stepId,
      path,
      ...(opts.description !== undefined ? { description: opts.description } : {}),
      status: 'in-progress',
      updated: todayStamp(),
      ...(environment ? { environment } : {}),
      inputs: opts.inputs ?? [],
      outputs: [],
      adhoc_outputs: [],
    };
    axis.steps.push(step);
    if (opts.skill) {
      const tag = `skill:${opts.skill}`;
      if (!dag.tags.includes(tag)) dag.tags.push(tag);
    }
    return {
      axis: axis.id,
      step: stepId,
      path,
      proposal: axisProposal(axis),
      operation: lock.operation_uuid,
    };
  });
}

/** Resolve the scoped step against the fresh in-lock root (shared with the
 *  ticket-04 handoff mutations in handoffs.ts). */
export function resolveFreshStep(
  dag: DagFileV4,
  workdirDir: string,
  q: ScopeQuery,
): { axis: AxisSpec; step: StepSpecV4 } {
  // Resolve ownership from the current registry inside the lock; a concurrent
  // axis split or rename may have changed it.
  const r = resolveStepRef(dag, workdirDir, q);
  if (!r.step) {
    throw new UsageRefusedError(
      'no step in scope: pass a canonical AXIS/STEP selector, a bare step id, or run inside the step directory',
    );
  }
  return { axis: r.axis, step: r.step };
}

export interface StepMutationResult {
  axis: string;
  step: string;
  path: string;
  operation: string;
  status?: StepStatus;
  inputs?: string[];
  outputs?: string[];
  adhoc_outputs?: string[];
  old_step?: string;
  new_step?: string;
  new_axis?: string;
}

export function setStepStatusV4(
  workdirDir: string,
  q: ScopeQuery,
  status: StepStatus,
): StepMutationResult {
  return commitUnderLockV4(workdirDir, 'step-status', (dag, lock) => {
    const { axis, step } = resolveFreshStep(dag, workdirDir, q);
    const target = axis.steps.find((s) => s.id === step.id)!;
    target.status = status;
    target.updated = todayStamp();
    return { axis: axis.id, step: step.id, path: step.path, status, operation: lock.operation_uuid };
  });
}

export function supersedeV4(
  workdirDir: string,
  oldQ: ScopeQuery,
  newQ: ScopeQuery,
): StepMutationResult {
  return commitUnderLockV4(workdirDir, 'step-supersede', (dag, lock) => {
    const old = resolveFreshStep(dag, workdirDir, oldQ);
    const repl = resolveFreshStep(dag, workdirDir, newQ);
    const target = old.step;
    // Revalidated against the latest root: a concurrent writer may already
    // have superseded this step — abort rather than overwrite newer state.
    if (target.superseded_by != null) {
      const prior = stepReference(old.axis.id, target.superseded_by);
      if (prior.axis !== repl.axis.id || prior.step !== repl.step.id) {
        throw new StalePreconditionError(
          `stale precondition: ${old.axis.id}/${old.step.id} already superseded by ${target.superseded_by}`,
        );
      }
    } else {
      target.superseded_by = old.axis.id === repl.axis.id ? repl.step.id : `${repl.axis.id}/${repl.step.id}`;
    }
    target.updated = todayStamp();
    return {
      axis: old.axis.id,
      step: old.step.id,
      path: old.step.path,
      old_step: `${old.axis.id}/${old.step.id}`,
      new_step: `${repl.axis.id}/${repl.step.id}`,
      new_axis: repl.axis.id,
      operation: lock.operation_uuid,
    };
  });
}

// ---------------------------------------------------------------------------
// Root metadata (title / tag / archive) on v4 roots
// ---------------------------------------------------------------------------

export function setTitleV4(workdirDir: string, title: string): { title: string; operation: string } {
  return commitUnderLockV4(workdirDir, 'title', (dag, lock) => {
    dag.title = title;
    return { title, operation: lock.operation_uuid };
  });
}

export function addTagV4(workdirDir: string, tag: string): { tag: string; operation: string } {
  return commitUnderLockV4(workdirDir, 'tag-add', (dag, lock) => {
    if (!dag.tags.includes(tag)) dag.tags.push(tag);
    return { tag, operation: lock.operation_uuid };
  });
}

export function rmTagV4(workdirDir: string, tag: string): { tag: string; operation: string } {
  return commitUnderLockV4(workdirDir, 'tag-rm', (dag, lock) => {
    const i = dag.tags.indexOf(tag);
    if (i >= 0) dag.tags.splice(i, 1);
    return { tag, operation: lock.operation_uuid };
  });
}

export function setArchivedV4(workdirDir: string, archived: boolean): { archived: boolean; operation: string } {
  return commitUnderLockV4(workdirDir, 'archive', (dag, lock) => {
    dag.archived = archived;
    return { archived, operation: lock.operation_uuid };
  });
}

// ---------------------------------------------------------------------------
// Read helpers shared by the CLI
// ---------------------------------------------------------------------------

/** Compact step summary for axis list/show documents (stable JSON keys). */
export function v4StepSummary(s: StepSpecV4): Record<string, unknown> {
  return {
    id: s.id,
    path: s.path,
    status: s.status,
    ...(s.superseded_by ? { superseded_by: s.superseded_by } : {}),
  };
}
