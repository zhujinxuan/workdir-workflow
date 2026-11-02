import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseDag } from './parse.ts';
import { serializeDag } from './serialize.ts';
import { atomicWrite } from './fsutil.ts';
import {
  DAG_FILENAME,
  type DagFile,
  type ImportedFromEdge,
  type StepEnvironment,
  type StepStatus,
} from './schema.ts';

export function todayStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function createWorkdir(
  rootDir: string,
  caseName: string,
  opts: { skill?: string; title?: string; project?: string; tags?: string[] } = {},
): { dir: string; dirName: string; dag: DagFile } {
  const dirName = `${todayStamp()}-${caseName}`;
  const dir = join(rootDir, dirName);
  if (existsSync(dir)) throw new Error(`workdir already exists: ${dir}`);
  mkdirSync(dir, { recursive: true });
  const dag: DagFile = {
    version: 3,
    workdir: dirName,
    project: opts.project,
    title: opts.title,
    tags: [...(opts.tags ?? []), ...(opts.skill ? [`skill:${opts.skill}`] : [])],
    created: todayStamp(),
    steps: [],
  };
  atomicWrite(join(dir, DAG_FILENAME), serializeDag(dag));
  return { dir, dirName, dag };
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
  const dag = readDagOrThrow(workdirDir);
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
  atomicWrite(join(workdirDir, DAG_FILENAME), serializeDag(dag));
  return { project, stamped };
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
  const parsed = parseDag(readFileSync(dagPath, 'utf8'), workdirDir.split(/[\\/]/).pop()!);
  if (!parsed.dag) throw new Error(`workdir-dag.yaml is drifted, refusing to mutate: ${parsed.drift.join('; ')}`);

  const stepNum = (name: string) => /^step-(\d+)-/i.exec(name)?.[1];
  const existing = [
    ...readdirSync(workdirDir).map(stepNum),
    ...parsed.dag.steps.map((s) => stepNum(s.id)),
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

  atomicWrite(join(dir, 'README.md'), readmeScaffold(stepId));
  atomicWrite(join(dir, 'step-lint.md'), `# step-lint — ${stepId}\n\n- [ ] workdir-dag.yaml inputs/outputs in sync with this README\n- [ ] scripts have descriptive names\n`);

  const captureFrom = opts.fromCheckout ?? opts.cwd ?? process.cwd();
  const environment = captureEnvironment(captureFrom, opts.tools ?? []);
  if (!environment) {
    process.stderr.write(
      `note: no git checkout found at or above ${captureFrom} — environment block omitted for ${stepId}\n`,
    );
  }

  parsed.dag.steps.push({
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
    if (!parsed.dag.tags.includes(tag)) parsed.dag.tags.push(tag);
  }
  atomicWrite(dagPath, serializeDag(parsed.dag));
  return { stepId, dir };
}

/** Load workdir-dag.yaml or throw on drift/absence — every mutation refuses a drifted file. */
export function readDagOrThrow(workdirDir: string): DagFile {
  const dagPath = join(workdirDir, DAG_FILENAME);
  if (!existsSync(dagPath)) throw new Error(`no workdir-dag.yaml found in ${workdirDir}`);
  const parsed = parseDag(readFileSync(dagPath, 'utf8'), workdirDir.split(/[\\/]/).pop()!);
  if (!parsed.dag) throw new Error(`workdir-dag.yaml is drifted, refusing to mutate: ${parsed.drift.join('; ')}`);
  return parsed.dag;
}

export function setStepStatus(
  workdirDir: string,
  stepId: string,
  status: StepStatus,
): { stepId: string; status: StepStatus } {
  const dag = readDagOrThrow(workdirDir);
  const step = dag.steps.find((s) => s.id === stepId);
  if (!step) throw new Error(`no such step: ${stepId}`);
  step.status = status;
  step.updated = todayStamp();
  atomicWrite(join(workdirDir, DAG_FILENAME), serializeDag(dag));
  return { stepId, status };
}

export function supersede(
  workdirDir: string,
  oldStep: string,
  newStep: string,
): { oldStep: string; newStep: string } {
  const dag = readDagOrThrow(workdirDir);
  const old = dag.steps.find((s) => s.id === oldStep);
  if (!old) throw new Error(`no such step: ${oldStep}`);
  if (!dag.steps.some((s) => s.id === newStep)) throw new Error(`no such step: ${newStep}`);
  old.superseded_by = newStep;
  old.updated = todayStamp();
  atomicWrite(join(workdirDir, DAG_FILENAME), serializeDag(dag));
  return { oldStep, newStep };
}

/** Append (dedup) or remove paths from a step's inputs/outputs/adhoc_outputs lists. */
export function updateIo(
  workdirDir: string,
  stepId: string,
  opts: { inputs?: string[]; outputs?: string[]; adhoc?: string[]; rm?: string[] },
): { stepId: string } {
  const dag = readDagOrThrow(workdirDir);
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
  atomicWrite(join(workdirDir, DAG_FILENAME), serializeDag(dag));
  return { stepId };
}

export function addTag(workdirDir: string, tag: string): { tag: string } {
  const dag = readDagOrThrow(workdirDir);
  if (!dag.tags.includes(tag)) dag.tags.push(tag);
  atomicWrite(join(workdirDir, DAG_FILENAME), serializeDag(dag));
  return { tag };
}

export function rmTag(workdirDir: string, tag: string): { tag: string } {
  const dag = readDagOrThrow(workdirDir);
  const i = dag.tags.indexOf(tag);
  if (i >= 0) dag.tags.splice(i, 1);
  atomicWrite(join(workdirDir, DAG_FILENAME), serializeDag(dag));
  return { tag };
}

export function setTitle(workdirDir: string, title: string): { title: string } {
  const dag = readDagOrThrow(workdirDir);
  dag.title = title;
  atomicWrite(join(workdirDir, DAG_FILENAME), serializeDag(dag));
  return { title };
}

export function setArchived(workdirDir: string, archived: boolean): { archived: boolean } {
  const dag = readDagOrThrow(workdirDir);
  dag.archived = archived;
  atomicWrite(join(workdirDir, DAG_FILENAME), serializeDag(dag));
  return { archived };
}

/** Append imported_from provenance edges to a step — the import command's dag
 *  write. Inputs lists are deliberately untouched (the io command owns them). */
export function recordImported(
  workdirDir: string,
  stepId: string,
  edges: ImportedFromEdge[],
): { stepId: string; added: number } {
  const dag = readDagOrThrow(workdirDir);
  const step = dag.steps.find((s) => s.id === stepId);
  if (!step) throw new Error(`no such step: ${stepId}`);
  step.imported_from = [...(step.imported_from ?? []), ...edges];
  step.updated = todayStamp();
  atomicWrite(join(workdirDir, DAG_FILENAME), serializeDag(dag));
  return { stepId, added: edges.length };
}
