import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const DAG_FILE = 'workdir-dag.yaml';
const MEMBER = 'outputs/data.bin';
const roots: string[] = [];

function run<T = Record<string, unknown>>(cwd: string, args: string[], expectedCode = 0): T {
  const command = [...args, '--json'];
  const result = spawnSync('bun', [CLI, ...command], { cwd, encoding: 'utf8', timeout: 60_000 });
  expect(result.status, `${command.join(' ')}\n${result.stdout}\n${result.stderr}`).toBe(expectedCode);
  return JSON.parse(result.stdout) as T;
}

function workdir(): string {
  const root = mkdtempSync(join(tmpdir(), 'workdir-axis-split-'));
  roots.push(root);
  return run<{ dir: string }>(root, ['new', 'axis-split', '--root', root]).dir;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const descriptor = (bytes: Buffer): string => `sha256:${sha(bytes)} length ${bytes.length}`;

// Compare all paths (including empty directories) and bytes, including the DAG.
function snapshot(root: string, prefix = ''): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const abs = join(root, entry.name);
    const path = `${prefix}${entry.name}`;
    return entry.isDirectory() ? [`${path}/`, ...snapshot(abs, `${path}/`)] : [`${path}:${sha(readFileSync(abs))}`];
  }).sort();
}

function step(wd: string, name: string, axis = 'main'): { id: string; path: string; ref: string } {
  const created = run<{ step: string; path: string }>(wd, ['step', 'new', name, '--axis', axis]);
  return { id: created.step, path: created.path, ref: `${axis}/${created.step}` };
}

function declareOutput(wd: string, producer: { ref: string; path: string }, bytes: Buffer): string {
  const path = `${producer.path}/${MEMBER}`;
  mkdirSync(dirname(join(wd, path)), { recursive: true });
  writeFileSync(join(wd, path), bytes);
  run(wd, ['step', 'io', producer.ref, '--output', 'data', '--members', MEMBER]);
  return path;
}

function captured(wd: string, consumer: string, producer: string, path: string, bytes: Buffer) {
  run(wd, ['step', 'io', consumer, '--use', `${producer}:data`]);
  const handoff = { step: producer, output: 'data', fingerprints: [{ path, length: bytes.length, sha256: sha(bytes) }] };
  expect(run(wd, ['step', 'io', consumer, '--capture'])).toMatchObject({ typed_inputs: [handoff] });
  return handoff;
}

interface StaleHandoff {
  target: string;
  subject: string;
  path: string;
  expected: string;
  actual: string;
  dependency_path: string[];
}

function doctor(wd: string, axis?: string, expected?: StaleHandoff): void {
  const args = axis === undefined ? ['doctor'] : ['doctor', '--axis', axis];
  expect(run(wd, args, expected === undefined ? 0 : 1)).toMatchObject({
    ...(axis === undefined ? { scope: 'root' } : { scope: 'axis', axis }),
    ok: expected === undefined,
    blockers: expected === undefined ? 0 : 1,
    findings: expected === undefined ? [] : [{ code: 'STEP_INPUT_STALE', severity: 'blocker', ...expected }],
  });
}

test('axis split changes ownership without moving paths or refreshing either direction of handoff evidence', () => {
  const wd = workdir();
  run(wd, ['axis', 'new', 'deprecated', '--purpose', 'Superseded work']);
  run(wd, ['axis', 'new', 'unrelated', '--purpose', 'Independent work']);
  const base = step(wd, 'base');
  const old = step(wd, 'old');
  const next = step(wd, 'next');
  const twin = step(wd, 'base', 'unrelated');
  expect(twin.id).toBe(base.id);
  const baseBytes = Buffer.from([0, 255, 13, 10]);
  const oldBytes = Buffer.from('old output\n');
  const basePath = declareOutput(wd, base, baseBytes);
  const oldPath = declareOutput(wd, old, oldBytes);
  declareOutput(wd, twin, Buffer.from('not the producer\n'));
  // base → old → next becomes main → deprecated → main, but remains acyclic.
  const oldInput = captured(wd, old.ref, base.id, basePath, baseBytes);
  const nextInput = captured(wd, next.ref, old.id, oldPath, oldBytes);
  run(wd, ['step', 'status', old.ref, 'done']);
  run(wd, ['step', 'supersede', old.ref, next.ref]);
  const oldCwd = dirname(join(wd, oldPath));
  expect(run(oldCwd, ['step', 'show'])).toMatchObject({
    axis: 'main', step: { id: old.id, path: old.path, status: 'done', superseded_by: next.id },
  });
  doctor(wd, 'main');

  // Split while one captured input is stale to detect any implicit recapture.
  const changedBase = Buffer.from([0, 255, 10, 13]);
  writeFileSync(join(wd, basePath), changedBase);
  const baseStale = {
    target: old.ref, subject: `${base.ref}:data`, path: basePath,
    expected: descriptor(baseBytes), actual: descriptor(changedBase), dependency_path: [base.ref, old.ref],
  };
  doctor(wd, 'main', baseStale);
  doctor(wd, 'deprecated');

  const args = ['axis', 'split', 'main', 'deprecated', '--steps', old.id];
  const plan = {
    source_axis: 'main', target_axis: 'deprecated', moved: [old.id], source_steps: 2, target_steps: 1,
    cross_axis_handoffs: 2, cross_axis_supersessions: 1,
  };
  const before = snapshot(wd);
  expect(run(wd, [...args, '--dry-run'])).toMatchObject({ ok: true, committed: false, ...plan });
  expect(snapshot(wd)).toEqual(before);
  expect(run(wd, args)).toMatchObject({ ok: true, committed: true, ...plan });
  const dagEntry = `${DAG_FILE}:${sha(readFileSync(join(wd, DAG_FILE)))}`;
  expect(snapshot(wd)).toEqual(before.map((entry) => entry.startsWith(`${DAG_FILE}:`) ? dagEntry : entry));

  const { axes } = run<{ axes: Array<{ id: string; steps: Array<{ id: string; path: string }> }> }>(wd, ['axis', 'list']);
  expect(Object.fromEntries(axes.map((axis) => [axis.id, axis.steps.map(({ id, path }) => [id, path])]))).toEqual({
    main: [[base.id, base.path], [next.id, next.path]],
    deprecated: [[old.id, old.path]],
    unrelated: [[twin.id, twin.path]],
  });
  const oldRef = `deprecated/${old.id}`;
  expect(run(oldCwd, ['step', 'show'])).toMatchObject({
    axis: 'deprecated', step: {
      id: old.id, path: old.path, status: 'done', superseded_by: next.ref,
      typed_inputs: [{ ...oldInput, step: base.ref }],
    },
  });
  expect(run(wd, ['step', 'show', next.ref])).toMatchObject({
    axis: 'main', step: { typed_inputs: [{ ...nextInput, step: oldRef }] },
  });
  const migratedStale = { ...baseStale, target: oldRef, dependency_path: [base.ref, oldRef] };
  doctor(wd, 'deprecated', migratedStale);
  doctor(wd, 'main', migratedStale); // The moved consumer is still upstream of next.
  doctor(wd, 'unrelated');

  writeFileSync(join(wd, basePath), baseBytes);
  doctor(wd);
  const changedOld = Buffer.from('new output\n');
  writeFileSync(join(wd, oldPath), changedOld);
  doctor(wd, 'main', {
    target: next.ref, subject: `${oldRef}:data`, path: oldPath,
    expected: descriptor(oldBytes), actual: descriptor(changedOld), dependency_path: [oldRef, next.ref],
  });
  doctor(wd, 'deprecated'); // Its own output changed, not any of its inputs.

  // A migrated handoff can be removed from its original directory, but
  // normal declarations still cannot (re)create a cross-axis handoff.
  const removed = run(oldCwd, ['step', 'io', '--rm-use', `${base.ref}:data`]);
  expect(removed).toMatchObject({ committed: true, axis: 'deprecated', step: old.id });
  expect(removed).not.toHaveProperty('typed_inputs');
  const beforeUse = snapshot(wd);
  expect(run(oldCwd, ['step', 'io', '--use', `${base.ref}:data`], 2)).toMatchObject({ committed: false });
  expect(snapshot(wd)).toEqual(beforeUse);
  expect(run<{ step: Record<string, unknown> }>(oldCwd, ['step', 'show']).step).not.toHaveProperty('typed_inputs');
}, 120_000);

test('axis split refuses unknown selections and immutable publication producers without changing the workdir', () => {
  const wd = workdir();
  const free = step(wd, 'free');
  const published = step(wd, 'published');
  declareOutput(wd, published, Buffer.from('published bytes\n'));
  const readme = join(dirname(wd), 'publication-readme.md');
  writeFileSync(readme, '# Published data\n');
  run(wd, ['result', 'publish', '--step', published.ref, '--output', 'data', '--readme', readme]);
  run(wd, ['axis', 'new', 'deprecated', '--purpose', 'Superseded work']);
  const before = snapshot(wd);
  const args = ['axis', 'split', 'main', 'deprecated', '--steps'];

  expect(run(wd, [...args, `${free.id};step-99-absent`], 2)).toMatchObject({
    ok: false, committed: false, reason: 'refused',
  });
  expect(snapshot(wd)).toEqual(before);
  for (const flags of [['--dry-run'], []]) {
    expect(run(wd, [...args, published.id, ...flags], 2)).toMatchObject({
      ok: false, committed: false, reason: 'refused', error: expect.stringMatching(/publish|revision|immutable/i),
    });
    expect(snapshot(wd)).toEqual(before);
  }
}, 120_000);
