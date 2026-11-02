import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');

function runCli(args: string[], cwd: string) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-test-'));
}

describe('workdir new + new-step', () => {
  test('creates workdir and sequential steps, parseable v3 dag', () => {
    const root = tmp();
    const r1 = runCli(['new', 'my-case', '--root', root, '--skill', 'greedy-turbine-select'], root);
    expect(r1.code).toBe(0);
    const workdirName = JSON.parse(r1.stdout).workdir as string;
    const workdirDir = join(root, workdirName);

    const s1 = runCli(['new-step', 'raw-data', '--workdir', workdirDir], root);
    const s2 = runCli(['new-step', 'extract', '--workdir', workdirDir, '--skill', 'greedy-turbine-select'], root);
    expect([s1.code, s2.code]).toEqual([0, 0]);

    expect(readdirSync(workdirDir).sort()).toEqual(
      expect.arrayContaining(['step-00-raw-data', 'step-01-extract', 'workdir-dag.yaml']),
    );

    const status = JSON.parse(runCli(['status', '--workdir', workdirDir], root).stdout);
    expect(status.format).toBe('v3');
    expect(status.steps).toEqual([
      { id: 'step-00-raw-data', status: 'in-progress' },
      { id: 'step-01-extract', status: 'in-progress' },
    ]);
    // --skill repeated across calls → tag deduplicated
    expect(status.tags).toEqual(['skill:greedy-turbine-select']);
  });

  test('parallel new-step invocations never collide on NN', () => {
    const root = tmp();
    runCli(['new', 'par-case', '--root', root], root);
    const workdirDir = join(root, readdirSync(root)[0]);
    const results = Array.from({ length: 5 }, (_, i) =>
      spawnSync('bun', [CLI, 'new-step', `par-${i}`, '--workdir', workdirDir], { encoding: 'utf8', timeout: 30_000 }),
    );
    for (const r of results) expect(r.status).toBe(0);
    const stepDirs = readdirSync(workdirDir).filter((d) => d.startsWith('step-'));
    expect(new Set(stepDirs).size).toBe(5);
  });

  test('new-step finds workdir by walking up from a step dir', () => {
    const root = tmp();
    runCli(['new', 'up-case', '--root', root], root);
    const workdirDir = join(root, readdirSync(root)[0]);
    runCli(['new-step', 'first', '--workdir', workdirDir], root);
    const fromInsideStep = runCli(['new-step', 'second'], join(workdirDir, 'step-00-first'));
    expect(fromInsideStep.code).toBe(0);
    expect(JSON.parse(fromInsideStep.stdout).step).toBe('step-01-second');
  });
});

describe('legacy workdir-dag.yaml formats', () => {
  test('v1-list parses with verbatim ids and inferred done status', () => {
    const root = tmp();
    const wd = join(root, '2026-08-12-legacy-list');
    mkdirSync(wd, { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), `workdir: 2026-08-12-legacy-list
steps:
  - id: step-00-raw-data
    inputs: []
    outputs:
      - data.csv
  - id: step-01-analysis
    inputs:
      - ../step-00-raw-data/data.csv
      - C:\\abs\\path\\ref.parquet (copied)
    outputs:
      - outputs/result.json
`);
    const status = JSON.parse(runCli(['status', '--workdir', wd], root).stdout);
    expect(status.format).toBe('v1-list');
    expect(status.steps).toEqual([
      { id: 'step-00-raw-data', status: 'done' },
      { id: 'step-01-analysis', status: 'done' },
    ]);
    expect(status.notes.join(' ')).toContain('legacy');
  });

  test('v1-map parses; new-step appends without touching legacy ids and upgrades file to v3', () => {
    const root = tmp();
    const wd = join(root, '2026-05-30-legacy-map');
    mkdirSync(join(wd, 'step-0-raw-data'), { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), `steps:
  step-0-raw-data:
    description: raw data
    inputs: []
    outputs:
      - timeseries/*.parquet
  step-1-extract:
    inputs:
      - ../step-0-raw-data/timeseries/*.parquet
    outputs:
      - outputs/cleaned.parquet
`);
    const before = JSON.parse(runCli(['status', '--workdir', wd], root).stdout);
    expect(before.format).toBe('v1-map');
    expect(before.steps[0].id).toBe('step-0-raw-data');

    const r = runCli(['new-step', 'analysis', '--workdir', wd], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).step).toBe('step-02-analysis'); // max(0,1)+1, zero-padded for NEW steps

    const after = readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8');
    expect(after).toContain('version: 3');
    const status = JSON.parse(runCli(['status', '--workdir', wd], root).stdout);
    expect(status.format).toBe('v3');
    // legacy non-padded id carried over verbatim — folders are never renamed
    expect(status.steps.map((s: { id: string }) => s.id)).toEqual([
      'step-0-raw-data',
      'step-1-extract',
      'step-02-analysis',
    ]);
  });

  test('corrupt workdir-dag.yaml surfaces drift and refuses mutation', () => {
    const root = tmp();
    const wd = join(root, '2026-01-01-broken');
    mkdirSync(wd, { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), 'steps: [unclosed');
    const status = JSON.parse(runCli(['status', '--workdir', wd], root).stdout);
    expect(status.format).toBe('unknown');
    expect(status.drift.length).toBeGreaterThan(0);
    const r = runCli(['new-step', 'x', '--workdir', wd], root);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stderr).error).toContain('drifted');
  });
});
