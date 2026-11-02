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
  const r = runCli(['new', 'mut-case', '--root', root], root);
  if (r.code !== 0) throw new Error(`new failed: ${r.stderr}`);
  return join(root, JSON.parse(r.stdout).workdir);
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

  test('rejects an unknown status with exit 1', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    runCli(['new-step', 'x', '--workdir', wd], root);
    const r = runCli(['step-status', 'step-00-x', 'bogus', '--workdir', wd], root);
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

describe('workdir tag add|rm', () => {
  test('adds tags with dedupe and removes them', () => {
    const root = tmp();
    const wd = newWorkdir(root);

    expect(runCli(['tag', 'add', 'skill:foo', '--workdir', wd], root).code).toBe(0);
    expect(runCli(['tag', 'add', 'skill:foo', '--workdir', wd], root).code).toBe(0);
    expect(runCli(['tag', 'add', 'human', '--workdir', wd], root).code).toBe(0);
    expect(readDag(wd).tags).toEqual(['skill:foo', 'human']);

    expect(runCli(['tag', 'rm', 'skill:foo', '--workdir', wd], root).code).toBe(0);
    expect(readDag(wd).tags).toEqual(['human']);
  });
});

describe('workdir title + archive', () => {
  test('sets title and toggles archived on/off', () => {
    const root = tmp();
    const wd = newWorkdir(root);

    expect(runCli(['title', 'My Great Analysis', '--workdir', wd], root).code).toBe(0);
    expect(readDag(wd).title).toBe('My Great Analysis');

    expect(runCli(['archive', '--workdir', wd], root).code).toBe(0);
    expect(readDag(wd).archived).toBe(true);

    expect(runCli(['archive', '--off', '--workdir', wd], root).code).toBe(0);
    expect(readDag(wd).archived).toBe(false);
  });
});

describe('touch tolerance', () => {
  test('every mutation exits 0 with correct state when no server listens', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    runCli(['new-step', 'extract', '--workdir', wd], root);

    const cmds: Array<[string, string[]]> = [
      ['step-status', ['step-status', 'step-00-extract', 'in-progress', '--workdir', wd]],
      ['tag', ['tag', 'add', 'skill:greedy-turbine-select', '--workdir', wd]],
      ['title', ['title', 'Touch Test', '--workdir', wd]],
      ['archive', ['archive', '--workdir', wd]],
    ];
    for (const [, args] of cmds) {
      const r = runCli(args, root);
      expect(r.code).toBe(0);
    }

    const dag = readDag(wd);
    expect(dag.steps.find((s: { id: string }) => s.id === 'step-00-extract').status).toBe('in-progress');
    expect(dag.tags).toEqual(['skill:greedy-turbine-select']);
    expect(dag.title).toBe('Touch Test');
    expect(dag.archived).toBe(true);
  });
});
