import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');

function runCli(args: string[], cwd: string) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-test-'));
}

describe('workdir new + step', () => {
  test('creates a v4 workdir with the main axis and sequential per-axis steps', () => {
    const root = tmp();
    const r1 = runCli(['new', 'my-case', '--root', root, '--skill', 'greedy-turbine-select', '--json'], root);
    expect(r1.code).toBe(0);
    const created = JSON.parse(r1.stdout);
    const workdirDir = join(root, created.workdir as string);
    expect(created).toMatchObject({
      ok: true,
      committed: true,
      workdir: expect.stringMatching(/^\d{4}-\d{2}-\d{2}-my-case$/),
      axis: 'main',
      axis_path: 'axis-1-main',
      project: null,
    });
    expect(existsSync(join(workdirDir, 'axis-1-main'))).toBe(true);

    const s1 = runCli(['step', 'new', 'raw-data', '--axis', 'main', '--workdir', workdirDir, '--json'], root);
    const s2 = runCli(['step', 'new', 'extract', '--axis', 'main', '--workdir', workdirDir, '--skill', 'greedy-turbine-select', '--json'], root);
    expect([s1.code, s2.code]).toEqual([0, 0]);

    expect(readdirSync(join(workdirDir, 'axis-1-main')).sort()).toEqual(
      expect.arrayContaining(['step-00-raw-data', 'step-01-extract']),
    );

    const status = JSON.parse(runCli(['status', '--workdir', workdirDir, '--json'], root).stdout);
    expect(status.format).toBe('v4');
    expect(status.axes).toEqual([
      {
        id: 'main',
        purpose: '',
        path: 'axis-1-main',
        steps: [
          { id: 'step-00-raw-data', path: 'axis-1-main/step-00-raw-data', status: 'in-progress' },
          { id: 'step-01-extract', path: 'axis-1-main/step-01-extract', status: 'in-progress' },
        ],
      },
    ]);
    // --skill repeated across calls → tag deduplicated
    expect(status.tags).toEqual(['skill:greedy-turbine-select']);
  });

  test('human output is the default; --json selects the stable document with the operation id', () => {
    const root = tmp();
    const human = runCli(['new', 'hum-case', '--root', root], root);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('workdir created: ');
    expect(human.stdout).toContain('axis: main at axis-1-main');
    expect(human.stdout).toContain('operation: ');
    expect(human.stdout).not.toMatch(/^\{/);

    const wd = join(root, readdirSync(root)[0]);
    const j = runCli(['step', 'new', 'doc', '--axis', 'main', '--workdir', wd, '--json'], root);
    expect(j.code).toBe(0);
    const doc = JSON.parse(j.stdout);
    expect(doc).toMatchObject({ ok: true, committed: true, axis: 'main', step: 'step-00-doc', path: 'axis-1-main/step-00-doc' });
    expect(typeof doc.operation).toBe('string');
  });

  test('parallel step new invocations never collide on NN', () => {
    const root = tmp();
    runCli(['new', 'par-case', '--root', root, '--json'], root);
    const workdirDir = join(root, readdirSync(root)[0]);
    const results = Array.from({ length: 5 }, (_, i) =>
      spawnSync('bun', [CLI, 'step', 'new', `par-${i}`, '--axis', 'main', '--workdir', workdirDir, '--json'], {
        encoding: 'utf8',
        timeout: 30_000,
        cwd: root,
      }));
    for (const r of results) expect(r.status).toBe(0);
    const stepDirs = readdirSync(join(workdirDir, 'axis-1-main')).filter((d) => d.startsWith('step-'));
    expect(new Set(stepDirs).size).toBe(5);
  });

  test('step new infers workdir and axis by walking up from inside a step dir', () => {
    const root = tmp();
    runCli(['new', 'up-case', '--root', root, '--json'], root);
    const workdirDir = join(root, readdirSync(root)[0]);
    runCli(['step', 'new', 'first', '--axis', 'main', '--workdir', workdirDir, '--json'], root);
    const fromInsideStep = runCli(['step', 'new', 'second', '--json'], join(workdirDir, 'axis-1-main', 'step-00-first'));
    expect(fromInsideStep.code).toBe(0);
    expect(JSON.parse(fromInsideStep.stdout).step).toBe('step-01-second');
  });
});

describe('CLI parser (Commander)', () => {
  test('unknown option refuses with exit 2 and a JSON document under --json', () => {
    const root = tmp();
    runCli(['new', 'p-case', '--root', root, '--json'], root);
    const wd = join(root, readdirSync(root)[0]);
    const r = runCli(['step', 'new', 'x', '--axis', 'main', '--workdir', wd, '--bogus', '--json'], root);
    expect(r.code).toBe(2);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(doc.error as string).toContain('--bogus');
  });

  test('unknown option refuses with exit 2 and a human error without --json', () => {
    const root = tmp();
    const r = runCli(['status', '--bogus'], root);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--bogus');
    expect(r.stdout).toBe('');
  });

  test('missing required option and required argument refuse with exit 2', () => {
    const root = tmp();
    const noPurpose = runCli(['axis', 'new', 'alpha', '--json'], root);
    expect(noPurpose.code).toBe(2);
    expect(JSON.parse(noPurpose.stdout)).toMatchObject({ ok: false, committed: false, reason: 'refused' });

    const noCase = runCli(['new'], root);
    expect(noCase.code).toBe(2);
  });

  test('unknown command refuses with exit 2; bare invocation renders help with exit 0', () => {
    const root = tmp();
    const unknown = runCli(['bogus-group'], root);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('bogus-group');

    const bare = runCli([], root);
    expect(bare.code).toBe(0);
    expect(bare.stderr).toContain('workdir');
  });

  test('group-only invocation falls back to its usage action (exit 2 refused)', () => {
    const root = tmp();
    const axisOnly = runCli(['axis', '--json'], root);
    expect(axisOnly.code).toBe(2);
    expect(JSON.parse(axisOnly.stdout)).toMatchObject({ ok: false, committed: false, reason: 'refused' });

    const tagOnly = runCli(['tag'], root);
    expect(tagOnly.code).toBe(2);
    const doc = JSON.parse(tagOnly.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(doc.error).toContain('usage: workdir tag add|rm <tag>');
  });

  test('--help renders on stdout and exits 0', () => {
    const root = tmp();
    const h = runCli(['step', '--help'], root);
    expect(h.code).toBe(0);
    expect(h.stdout).toContain('new [options] <name>');
    expect(h.stderr).toBe('');
  });
});

describe('legacy workdir-dag.yaml roots', () => {
  // Steady state (ticket 13): v4 commands refuse legacy roots with the
  // conversion instruction (exit 2); the legacy formats themselves are parsed
  // by the converter (tests/convert.test.ts).

  test('status refuses a legacy v1-list root with the conversion instruction', () => {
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
    const r = runCli(['status', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(2);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(doc.error).toContain('workdir convert');
  });

  test('new-step (retained old-writer) appends on a legacy v1-map root without touching legacy ids and upgrades the file to v3', () => {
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
    const r = runCli(['new-step', 'analysis', '--workdir', wd], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).step).toBe('step-02-analysis'); // max(0,1)+1, zero-padded for NEW steps

    const after = readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8');
    expect(after).toContain('version: 3');
    // legacy non-padded id carried over verbatim — folders are never renamed
    expect(after).toContain('step-0-raw-data');
    expect(after).toContain('step-1-extract');
    expect(after).toContain('step-02-analysis');
  });

  test('corrupt workdir-dag.yaml refuses v4 reads and old-writer mutations as source drift', () => {
    const root = tmp();
    const wd = join(root, '2026-01-01-broken');
    mkdirSync(wd, { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), 'steps: [unclosed');
    // status is v4-only: unparseable bytes are not v4 → refused with the
    // conversion instruction (exit 2), never a legacy summary.
    const s = runCli(['status', '--workdir', wd, '--json'], root);
    expect(s.code).toBe(2);
    expect(JSON.parse(s.stdout)).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    const r = runCli(['new-step', 'x', '--workdir', wd], root);
    expect(r.code).toBe(3);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'source-drift' });
    expect(doc.error).toContain('drifted');
  });
});

// ---------------------------------------------------------------------------
// CLI output/exit contract (ticket 14, spec §8)
// ---------------------------------------------------------------------------

describe('CLI contract: human default and exit mapping', () => {
  /** A small v4 workdir with two steps, created through the CLI. */
  function newConvertedWorkdir(root: string, caseName: string): string {
    const created = runCli(['new', caseName, '--root', root, '--json'], root);
    if (created.code !== 0) throw new Error(created.stderr);
    const wd = join(root, String(JSON.parse(created.stdout).workdir));
    runCli(['step', 'new', 'raw-data', '--axis', 'main', '--workdir', wd, '--json'], root);
    runCli(['step', 'new', 'extract', '--axis', 'main', '--workdir', wd, '--json'], root);
    return wd;
  }

  test('status renders human output by default and one JSON document under --json', () => {
    const root = tmp();
    const wd = newConvertedWorkdir(root, 'status-human');
    const human = runCli(['status', '--workdir', wd], root);
    expect(human.code).toBe(0);
    expect(() => JSON.parse(human.stdout)).toThrow(); // human lines, not JSON
    expect(human.stdout).toContain('(format v4)');
    expect(human.stdout).toContain('step-00-raw-data');

    const json = runCli(['status', '--workdir', wd, '--json'], root);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ format: 'v4', ok: true, blockers: 0 });
  });

  test('status exits 1 on scope-blocking findings and 2 on a missing workdir', () => {
    const root = tmp();
    const wd = newConvertedWorkdir(root, 'status-blocked');
    // A typed input whose producer bytes were never captured is a
    // scope-blocking finding (unknown evidence, never fresh).
    expect(runCli(['step', 'io', 'main/step-01-extract', '--output', 'out',
      '--members', 'outputs/data.csv', '--workdir', wd, '--json'], root).code).toBe(0);
    expect(runCli(['step', 'io', 'main/step-00-raw-data', '--use', 'step-01-extract:out',
      '--workdir', wd, '--json'], root).code).toBe(0);
    const blocked = runCli(['status', '--axis', 'main', '--workdir', wd, '--json'], root);
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ ok: false, blockers: 1 });

    const missing = runCli(['status', '--workdir', join(root, 'no-such-workdir'), '--json'], root);
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, committed: false, reason: 'refused' });
  });

  test('convert maps its failures to the contract: missing dag and unparseable source refuse with 2', () => {
    const root = tmp();
    const missing = runCli(['convert', '--workdir', join(root, 'no-such-wd'), '--json'], root);
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, committed: false, reason: 'refused' });

    const wd = join(root, '2026-01-01-unparseable');
    mkdirSync(wd, { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), 'steps: [unclosed');
    const refused = runCli(['convert', '--workdir', wd, '--json'], root);
    // An unparseable legacy source is a validation refusal (nothing written):
    // drift exit 3 is reserved for the root changing mid-operation.
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(JSON.parse(refused.stdout).error).toContain('cannot be parsed');
  });
});
