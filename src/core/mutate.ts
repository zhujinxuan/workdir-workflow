import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseDag } from './parse.ts';
import { serializeDag } from './serialize.ts';
import { atomicWrite } from './fsutil.ts';
import { SourceDriftError, StalePreconditionError, withWorkdirLock } from './lock.ts';
import {
  DAG_FILENAME,
  type DagFile,
  type StepEnvironment,
  type StepStatus,
} from './schema.ts';

export function todayStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const readmeScaffold = (stepId: string) => `# ${stepId}

One-line summary of what this step does.

## Inputs

| File | Source | Description |
|------|--------|-------------|

## Outputs

| File | Description | Consumable By |
|------|-------------|---------------|

## Timeline

- **${todayStamp()}** — Step created
`;

/**
 * Scaffold the files a new step directory starts with: README.md (the only
 * hand-edited file) and step-lint.md. Shared by the legacy and v4 step
 * creation paths so both layouts carry the same starting point.
 */
export function writeStepScaffold(stepDir: string, stepId: string): void {
  atomicWrite(join(stepDir, 'README.md'), readmeScaffold(stepId));
  atomicWrite(join(stepDir, 'step-lint.md'), `# step-lint — ${stepId}\n\n- [ ] workdir-dag.yaml inputs/outputs in sync with this README\n- [ ] scripts have descriptive names\n`);
}

/**
 * Walk up from startDir to the enclosing git checkout — the first directory
 * holding `.git` (a directory, or a file in worktrees). Undefined when checkoutless.
 */
export function findGitCheckout(startDir: string): string | undefined {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Capture the environment of the checkout enclosing startDir (ticket-03 facts:
 * toplevel / branch / commit via git rev-parse, porcelain for dirty, uv.lock
 * sha256). Null when no checkout is found — can't-capture omits the block,
 * it never becomes `unknown` (reserved for migration-labeled history).
 */
export function captureEnvironment(startDir: string, tools: string[]): StepEnvironment | null {
  const checkout = findGitCheckout(startDir);
  if (!checkout) return null;
  const git = (args: string[]) => spawnSync('git', args, { cwd: checkout, encoding: 'utf8' });
  const top = git(['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || !top.stdout.trim()) return null;
  const repo = top.stdout.trim();
  const env: StepEnvironment = { repo, tools, captured_at: new Date().toISOString(), source: 'captured' };
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch.status === 0 && branch.stdout.trim()) env.branch = branch.stdout.trim();
  const commit = git(['rev-parse', 'HEAD']);
  if (commit.status === 0 && commit.stdout.trim()) env.commit = commit.stdout.trim();
  const status = git(['status', '--porcelain']);
  if (status.status === 0) env.dirty = status.stdout.trim().length > 0;
  const uvLock = join(repo, 'uv.lock');
  if (existsSync(uvLock)) {
    env.uv_lock_sha = 'sha256:' + createHash('sha256').update(readFileSync(uvLock)).digest('hex');
  }
  return env;
}

/**
 * Stamp a physically-moved legacy workdir into the v3 world (the move itself is
 * a plain mv — dirnames are identity). Loads the dag through the normal
 * mutation path (a v2 file rewrites to v3), sets top-level `project`, and gives
 * every step that lacks one an environment block: `assumed` captures the
 * checkout env exactly like addStep but labels source 'assumed' (spec §4 ≤7-day
 * rule — the workdir predates capture); `unknown` is the minimal history
 * marker. Steps that already carry a block keep it (re-adopt is a no-op for them).
 */
export function adoptWorkdir(
  workdirDir: string,
  project: string,
  envSource: 'assumed' | 'unknown',
  opts: { fromCheckout?: string; tools?: string[]; cwd?: string } = {},
): { project: string; stamped: string[] } {
  // Long computation (git environment capture spawns git) stays outside the
  // lock; adoption validates the checkout before any locked work begins.
  let env: StepEnvironment | undefined;
  if (envSource === 'assumed') {
    const from = opts.fromCheckout ?? opts.cwd ?? process.cwd();
    const captured = captureEnvironment(from, opts.tools ?? []);
    if (!captured) {
      throw new Error(
        `adopt: no git checkout found at or above ${from} — cannot stamp source: assumed;`
        + ' pass --from-checkout <path> or use --env-source unknown',
      );
    }
    captured.source = 'assumed';
    env = captured;
  }
  return commitUnderLock(workdirDir, 'adopt', (dag) => {
    dag.project = project;
    // Migration renames happen (e.g. dont-move-* stripping, 康平WTM核对包 date prefix) —
    // the dag's workdir field is the dirname by convention, so adopt re-syncs it.
    dag.workdir = basename(workdirDir);
    const stamped: string[] = [];
    for (const step of dag.steps) {
      if (step.environment !== undefined) continue;
      step.environment = env !== undefined
        ? { ...env, tools: [...env.tools] }
        : { source: 'unknown', tools: [] };
      stamped.push(step.id);
    }
    return { project, stamped };
  });
}

/**
 * Create step-NN-name with NN = max existing + 1, allocated by exclusive mkdir
 * (safe under parallel agents). Scaffolds README/step-lint and
 * appends the step to workdir-dag.yaml (status in-progress). Mutating a legacy
 * workdir-dag.yaml rewrites that one file as v3 — nothing else is touched.
 * Environment: captured from the checkout enclosing process.cwd() (or
 * fromCheckout / cwd overrides); checkoutless → block omitted + stderr note.
 */
export function addStep(
  workdirDir: string,
  name: string,
  opts: {
    skill?: string;
    inputs?: string[];
    description?: string;
    /** Capture from this checkout path instead of process.cwd(). */
    fromCheckout?: string;
    /** Agent hint: the tools this step runs (CLI --tools a;b). */
    tools?: string[];
    /** Walk-up start dir for tests; defaults to process.cwd(). */
    cwd?: string;
  } = {},
): { stepId: string; dir: string } {
  const dagPath = join(workdirDir, DAG_FILENAME);
  if (!existsSync(dagPath)) throw new Error(`no workdir-dag.yaml found in ${workdirDir}`);

  // Long computation (git environment capture spawns git) stays outside the
  // lock; the critical section only allocates the id and commits.
  const captureFrom = opts.fromCheckout ?? opts.cwd ?? process.cwd();
  const environment = captureEnvironment(captureFrom, opts.tools ?? []);

  return commitUnderLock(workdirDir, 'new-step', (dag) => {
    const stepNum = (n: string) => /^step-(\d+)-/i.exec(n)?.[1];
    const existing = [
      ...readdirSync(workdirDir).map(stepNum),
      ...dag.steps.map((s) => stepNum(s.id)),
    ]
      .filter((n): n is string => n !== undefined)
      .map((n) => parseInt(n, 10));
    let nn = existing.length === 0 ? 0 : Math.max(...existing) + 1;

    let stepId: string;
    let dir: string;
    for (;;) {
      stepId = `step-${String(nn).padStart(2, '0')}-${name}`;
      dir = join(workdirDir, stepId);
      try {
        mkdirSync(dir); // throws EEXIST — another agent won this number
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        nn++;
      }
    }

    writeStepScaffold(dir, stepId);

    if (!environment) {
      process.stderr.write(
        `note: no git checkout found at or above ${captureFrom} — environment block omitted for ${stepId}\n`,
      );
    }

    dag.steps.push({
      id: stepId,
      description: opts.description,
      status: 'in-progress',
      updated: todayStamp(),
      ...(environment ? { environment } : {}),
      inputs: opts.inputs ?? [],
      outputs: [],
      adhoc_outputs: [],
    });
    if (opts.skill) {
      const tag = `skill:${opts.skill}`;
      if (!dag.tags.includes(tag)) dag.tags.push(tag);
    }
    return { stepId, dir };
  });
}

/** Load workdir-dag.yaml or throw on drift/absence — every mutation refuses a drifted file. */
export function readDagOrThrow(workdirDir: string): DagFile {
  const dagPath = join(workdirDir, DAG_FILENAME);
  if (!existsSync(dagPath)) throw new Error(`no workdir-dag.yaml found in ${workdirDir}`);
  const parsed = parseDag(readFileSync(dagPath, 'utf8'), workdirDir.split(/[\\/]/).pop()!);
  if (!parsed.dag) {
    throw new SourceDriftError(`workdir-dag.yaml is drifted, refusing to mutate: ${parsed.drift.join('; ')}`);
  }
  return parsed.dag;
}

/**
 * The one mutation commit path (spec §6): acquire the fixed exclusive-create
 * lock (bounded wait), then inside the critical section re-read the latest
 * root, revalidate/rebase the prepared operation and atomically replace the
 * authoritative file. Release happens in a finally path, guarded by operation
 * UUID. Never call another mutation from inside `apply` — acquisition would
 * self-block on our own lock file.
 */
function commitUnderLock<T>(workdirDir: string, operation: string, apply: (dag: DagFile) => T): T {
  return withWorkdirLock(workdirDir, operation, () => {
    const dag = readDagOrThrow(workdirDir); // fresh read under the lock
    const result = apply(dag);
    atomicWrite(join(workdirDir, DAG_FILENAME), serializeDag(dag));
    return result;
  });
}

export function setStepStatus(
  workdirDir: string,
  stepId: string,
  status: StepStatus,
): { stepId: string; status: StepStatus } {
  return commitUnderLock(workdirDir, 'step-status', (dag) => {
    const step = dag.steps.find((s) => s.id === stepId);
    if (!step) throw new Error(`no such step: ${stepId}`);
    step.status = status;
    step.updated = todayStamp();
    return { stepId, status };
  });
}

export function supersede(
  workdirDir: string,
  oldStep: string,
  newStep: string,
): { oldStep: string; newStep: string } {
  return commitUnderLock(workdirDir, 'supersede', (dag) => {
    const old = dag.steps.find((s) => s.id === oldStep);
    if (!old) throw new Error(`no such step: ${oldStep}`);
    if (!dag.steps.some((s) => s.id === newStep)) throw new Error(`no such step: ${newStep}`);
    // Revalidated against the latest root: a concurrent writer may already have
    // superseded this step elsewhere — abort rather than overwrite newer state.
    if (old.superseded_by != null && old.superseded_by !== newStep) {
      throw new StalePreconditionError(
        `stale precondition: ${oldStep} already superseded by ${old.superseded_by}`,
      );
    }
    old.superseded_by = newStep;
    old.updated = todayStamp();
    return { oldStep, newStep };
  });
}

/** Append (dedup) or remove paths from a step's inputs/outputs/adhoc_outputs lists. */
export function updateIo(
  workdirDir: string,
  stepId: string,
  opts: { inputs?: string[]; outputs?: string[]; adhoc?: string[]; rm?: string[] },
): { stepId: string } {
  return commitUnderLock(workdirDir, 'io', (dag) => {
    const step = dag.steps.find((s) => s.id === stepId);
    if (!step) throw new Error(`no such step: ${stepId}`);
    const rm = new Set(opts.rm ?? []);
    const apply = (list: string[], add: string[] | undefined) => [
      ...list.filter((p) => !rm.has(p)),
      ...(add ?? []).filter((p) => !list.includes(p) && !rm.has(p)),
    ];
    step.inputs = apply(step.inputs, opts.inputs);
    step.outputs = apply(step.outputs, opts.outputs);
    step.adhoc_outputs = apply(step.adhoc_outputs, opts.adhoc);
    step.updated = todayStamp();
    return { stepId };
  });
}
