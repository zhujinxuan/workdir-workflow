import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');

function runCli(args: string[], cwd: string) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-mut-'));
}

function newWorkdir(root: string): string {
  const r = runCli(['new', 'mut-case', '--root', root, '--json'], root);
  if (r.code !== 0) throw new Error(`new failed: ${r.stderr}`);
  const name = JSON.parse(r.stdout).workdir;
  const wd = join(root, name);
  // Plant a v3 dag: these tests exercise the legacy step commands, which
  // refuse v4 roots (a v4 root converts with `workdir convert`).
  writeFileSync(join(wd, 'workdir-dag.yaml'), `version: 3\nworkdir: ${name}\nsteps: []\n`);
  return wd;
}

/** Fresh v4 steady-state root — metadata commands (title/tag/archive) are
 *  v4-only in the final contract and refuse legacy roots. */
function newV4Root(root: string): string {
  const r = runCli(['new', 'v4-meta', '--root', root, '--json'], root);
  if (r.code !== 0) throw new Error(`new failed: ${r.stderr}`);
  return JSON.parse(r.stdout).dir;
}

const readDag = (wd: string) => parse(readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8'));

describe('workdir step-status', () => {
  test('sets status and updated stamp, persists to workdir-dag.yaml', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    runCli(['new-step', 'extract', '--workdir', wd], root);

    const r = runCli(['step-status', 'step-00-extract', 'done', '--workdir', wd], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).status).toBe('done');

    const dag = readDag(wd);
    const step = dag.steps.find((s: { id: string }) => s.id === 'step-00-extract');
    expect(step.status).toBe('done');
    expect(step.updated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('rejects an unknown status with the island error surface (exit 1, stderr JSON)', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    runCli(['new-step', 'x', '--workdir', wd], root);
    const r = runCli(['step-status', 'step-00-x', 'bogus', '--workdir', wd], root);
    // The retained old-writer island keeps its historical error surface
    // (plain errors: exit 1, one JSON document on stderr) — not the v4 §8 map.
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stderr).error).toContain('invalid step status');
  });
});

describe('workdir supersede', () => {
  test('sets superseded_by on the old step and stamps updated', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    runCli(['new-step', 'first', '--workdir', wd], root);
    runCli(['new-step', 'second', '--workdir', wd], root);

    const r = runCli(['supersede', 'step-00-first', 'step-01-second', '--workdir', wd], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, oldStep: 'step-00-first', newStep: 'step-01-second' });

    const dag = readDag(wd);
    const old = dag.steps.find((s: { id: string }) => s.id === 'step-00-first');
    expect(old.superseded_by).toBe('step-01-second');
    expect(old.updated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const fresh = dag.steps.find((s: { id: string }) => s.id === 'step-01-second');
    expect(fresh.superseded_by).toBeUndefined();
  });
});

describe('workdir tag add|rm (v4-only metadata)', () => {
  test('adds tags with dedupe and removes them', () => {
    const root = tmp();
    const wd = newV4Root(root);

    expect(runCli(['tag', 'add', 'skill:foo', '--workdir', wd], root).code).toBe(0);
    expect(runCli(['tag', 'add', 'skill:foo', '--workdir', wd], root).code).toBe(0);
    expect(runCli(['tag', 'add', 'human', '--workdir', wd], root).code).toBe(0);
    expect(readDag(wd).tags).toEqual(['skill:foo', 'human']);

    expect(runCli(['tag', 'rm', 'skill:foo', '--workdir', wd], root).code).toBe(0);
    expect(readDag(wd).tags).toEqual(['human']);
  });
});

describe('workdir title + archive (v4-only metadata)', () => {
  test('sets title and toggles archived on/off', () => {
    const root = tmp();
    const wd = newV4Root(root);

    expect(runCli(['title', 'My Great Analysis', '--workdir', wd], root).code).toBe(0);
    expect(readDag(wd).title).toBe('My Great Analysis');

    expect(runCli(['archive', '--workdir', wd], root).code).toBe(0);
    expect(readDag(wd).archived).toBe(true);

    expect(runCli(['archive', '--off', '--workdir', wd], root).code).toBe(0);
    expect(readDag(wd).archived).toBe(false);
  });
});

describe('cli-only management: works with no listening service (ticket 12)', () => {
  test('every retained old-writer mutation exits 0 with correct state when no server listens', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    runCli(['new-step', 'extract', '--workdir', wd], root);

    const r = runCli(['step-status', 'step-00-extract', 'in-progress', '--workdir', wd], root);
    expect(r.code).toBe(0);

    const dag = readDag(wd);
    expect(dag.steps.find((s: { id: string }) => s.id === 'step-00-extract').status).toBe('in-progress');
  });

  test('v4 metadata commands commit with no service (title/tag/archive refuse legacy roots)', () => {
    const root = tmp();
    const wd = newV4Root(root);

    expect(runCli(['tag', 'add', 'skill:greedy-turbine-select', '--workdir', wd], root).code).toBe(0);
    expect(runCli(['title', 'No Service', '--workdir', wd], root).code).toBe(0);
    expect(runCli(['archive', '--workdir', wd], root).code).toBe(0);

    const dag = readDag(wd);
    expect(dag.tags).toEqual(['skill:greedy-turbine-select']);
    expect(dag.title).toBe('No Service');
    expect(dag.archived).toBe(true);
  });

  test('v4 creation, step mutation and doctor commit and diagnose with no service', () => {
    const root = tmp();
    const mk = runCli(['new', 'retire-case', '--root', root, '--project', 'p', '--json'], root);
    expect(mk.code).toBe(0);
    expect(JSON.parse(mk.stdout)).toMatchObject({ ok: true, committed: true, axis: 'main' });
    const wd = JSON.parse(mk.stdout).dir;

    const step = runCli(['step', 'new', 'analyze', '--axis', 'main', '--workdir', wd, '--json'], root);
    expect(step.code).toBe(0);
    expect(JSON.parse(step.stdout)).toMatchObject({ ok: true, committed: true });

    const doctor = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(doctor.code).toBe(0);
    expect(JSON.parse(doctor.stdout)).toMatchObject({ ok: true, scope: 'root' });
  });
});
