import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');

function runCli(args: string[], cwd: string, env: Record<string, string> = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env } });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-imp-'));
}

/** Temp config file + the env that points the CLI at it. */
function writeConfig(cfg: Record<string, unknown>): { path: string; env: Record<string, string> } {
  const path = join(tmp(), 'workdir.config.json');
  writeFileSync(path, JSON.stringify(cfg));
  return { path, env: { WORKDIR_CONFIG: path } };
}

/** v4 target workdir via `workdir new` (targets are v4-only). */
function cliWorkdir(root: string, caseName: string, env: Record<string, string>): string {
  const r = runCli(['new', caseName, '--root', root, '--json'], root, env);
  if (r.code !== 0) throw new Error(`new failed: ${r.stderr}`);
  return JSON.parse(r.stdout).dir as string;
}

/** Register a main-axis step via the v4 `step new`; returns the step id. */
function cliStep(workdir: string, name: string, cwd: string, env: Record<string, string>): string {
  const r = runCli(['step', 'new', name, '--axis', 'main', '--workdir', workdir, '--json'], cwd, env);
  if (r.code !== 0) throw new Error(`step new failed: ${r.stderr}`);
  return JSON.parse(r.stdout).step as string;
}

/** Hand-made flat source workdir: <parent>/<name> with a done step holding one
 *  output file. Sources are read straight from the filesystem; only a bare-id
 *  miss against a v4 source peeks the source root (read-only), so a planted
 *  v3 dag is fine here. */
function manualWorkdir(parent: string, name: string, stepId = 'step-00-raw'): string {
  const wd = join(parent, name);
  mkdirSync(join(wd, stepId, 'outputs'), { recursive: true });
  writeFileSync(join(wd, stepId, 'outputs', 'data.csv'), `${name}-data`);
  writeFileSync(join(wd, 'workdir-dag.yaml'), `version: 3\nworkdir: ${name}\nsteps:\n  - id: ${stepId}\n    status: done\n`);
  return wd;
}

const readDag = (wd: string) => parse(readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8'));
const stepOf = (wd: string, stepId: string) =>
  readDag(wd).axes.flatMap((a: { steps: { id: string }[] }) => a.steps).find((s: { id: string }) => s.id === stepId);

describe('workdir import', () => {
  test('happy path: copies outputs/ into the v4 step and writes imported_from edges', () => {
    const rootA = tmp();
    const rootB = tmp();
    const { env } = writeConfig({ roots: { ra: rootA, rb: rootB } });

    const wdA = manualWorkdir(rootA, 'src-flat');
    mkdirSync(join(wdA, 'step-00-raw', 'outputs', 'sub'), { recursive: true });
    writeFileSync(join(wdA, 'step-00-raw', 'outputs', 'sub', 'nested.json'), '{"n":1}');

    const wdB = cliWorkdir(rootB, 'dst-case', env);
    const dstStep = cliStep(wdB, 'consume', rootB, env);
    // explicit filesystem path as source argument wins directly
    const r = runCli(['import', wdA, 'step-00-raw', '--workdir', wdB, '--into', dstStep, '--json'], rootB, env);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({
      ok: true,
      committed: true,
      source: basename(wdA),
      sourceStep: 'step-00-raw',
      axis: 'main',
      step: dstStep,
      path: `axis-1-main/${dstStep}`,
      files: 2,
    });
    expect(typeof doc.operation).toBe('string');

    const base = join(wdB, 'axis-1-main', dstStep, 'imported', basename(wdA), 'step-00-raw');
    expect(readFileSync(join(base, 'outputs', 'data.csv'), 'utf8')).toBe(`${basename(wdA)}-data`);
    expect(readFileSync(join(base, 'outputs', 'sub', 'nested.json'), 'utf8')).toBe('{"n":1}');

    const step = stepOf(wdB, dstStep);
    expect(step.imported_from).toHaveLength(2);
    for (const e of step.imported_from) {
      expect(e.workdir).toBe(basename(wdA));
      expect(e.step).toBe('step-00-raw');
      expect(Number.isNaN(Date.parse(e.copied_at))).toBe(false); // ISO timestamp
    }
    const paths = step.imported_from.map((e: { path: string }) => e.path).sort();
    expect(paths).toEqual(['outputs/data.csv', 'outputs/sub/nested.json']);
    // import never touches step inputs — the io command owns them
    expect(step.inputs).toEqual([]);
  });
});

describe('import target-step default', () => {
  const setup = () => {
    const root = tmp();
    const srcRoot = tmp();
    const { env } = writeConfig({ roots: { s: srcRoot, t: root } });
    manualWorkdir(srcRoot, 'shared-src');
    return { root, srcRoot, env };
  };

  test('step-00-raw wins over later steps; single step used; two-step workdir refuses listing steps', () => {
    const { root, env } = setup();

    const wd1 = cliWorkdir(root, 't1', env);
    cliStep(wd1, 'raw-load', root, env);
    cliStep(wd1, 'extract', root, env);
    const r1 = runCli(['import', 'shared-src', 'step-00-raw', '--workdir', wd1, '--json'], root, env);
    expect(r1.code).toBe(0);
    expect(JSON.parse(r1.stdout)).toMatchObject({ axis: 'main', step: 'step-00-raw-load', path: 'axis-1-main/step-00-raw-load' });
    expect(existsSync(join(wd1, 'axis-1-main', 'step-00-raw-load', 'imported', 'shared-src', 'step-00-raw', 'outputs', 'data.csv'))).toBe(true);

    const wd2 = cliWorkdir(root, 't2', env);
    cliStep(wd2, 'model', root, env);
    const r2 = runCli(['import', 'shared-src', 'step-00-raw', '--workdir', wd2, '--json'], root, env);
    expect(r2.code).toBe(0);
    expect(JSON.parse(r2.stdout)).toMatchObject({ axis: 'main', step: 'step-00-model' });

    const wd3 = cliWorkdir(root, 't3', env);
    cliStep(wd3, 'alpha', root, env);
    cliStep(wd3, 'beta', root, env);
    const r3 = runCli(['import', 'shared-src', 'step-00-raw', '--workdir', wd3, '--json'], root, env);
    expect(r3.code).toBe(2);
    const err = JSON.parse(r3.stdout).error;
    expect(err).toContain('main/step-00-alpha');
    expect(err).toContain('main/step-01-beta');
  }, 20000);

  test('--into a step that does not exist in the target refuses', () => {
    const { root, env } = setup();
    const wd = cliWorkdir(root, 'into-missing', env);
    cliStep(wd, 'only', root, env);
    const r = runCli(['import', 'shared-src', 'step-00-raw', '--workdir', wd, '--into', 'step-09-nope', '--json'], root, env);
    expect(r.code).toBe(2);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(doc.error).toContain('no such step');
  });
});

describe('import --paths', () => {
  test('copies only the listed paths, preserving source-step-relative structure', () => {
    const root = tmp();
    const srcRoot = tmp();
    const { env } = writeConfig({ roots: { s: srcRoot, t: root } });
    const src = manualWorkdir(srcRoot, 'pick-src');
    writeFileSync(join(src, 'step-00-raw', 'outputs', 'b.csv'), 'bee');
    writeFileSync(join(src, 'step-00-raw', 'notes.txt'), 'notes');

    const wd = cliWorkdir(root, 'pick-dst', env);
    const step = cliStep(wd, 'consume', root, env);

    const r = runCli(
      ['import', 'pick-src', 'step-00-raw', '--workdir', wd, '--into', step, '--paths', 'outputs/data.csv;notes.txt', '--json'],
      root,
      env,
    );
    expect(r.code).toBe(0);
    const base = join(wd, 'axis-1-main', step, 'imported', 'pick-src', 'step-00-raw');
    expect(readFileSync(join(base, 'outputs', 'data.csv'), 'utf8')).toBe('pick-src-data');
    expect(readFileSync(join(base, 'notes.txt'), 'utf8')).toBe('notes');
    expect(existsSync(join(base, 'outputs', 'b.csv'))).toBe(false);
    expect(stepOf(wd, step).imported_from.map((e: { path: string }) => e.path).sort())
      .toEqual(['notes.txt', 'outputs/data.csv']);
  });

  test('missing paths hard-fail listing all of them, nothing copied', () => {
    const root = tmp();
    const srcRoot = tmp();
    const { env } = writeConfig({ roots: { s: srcRoot, t: root } });
    manualWorkdir(srcRoot, 'miss-src');

    const wd = cliWorkdir(root, 'miss-dst', env);
    const step = cliStep(wd, 'consume', root, env);

    const r = runCli(
      ['import', 'miss-src', 'step-00-raw', '--workdir', wd, '--into', step, '--paths', 'outputs/data.csv;outputs/nope1.csv;outputs/nope2.csv', '--json'],
      root,
      env,
    );
    expect(r.code).toBe(4);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'error' });
    expect(doc.error).toContain('outputs/nope1.csv');
    expect(doc.error).toContain('outputs/nope2.csv');
    expect(doc.error).not.toContain('outputs/data.csv');
    expect(existsSync(join(wd, 'axis-1-main', step, 'imported'))).toBe(false);
    expect(stepOf(wd, step).imported_from).toBeUndefined();
  });

  test('a source step with no outputs/ hard-fails by default', () => {
    const root = tmp();
    const srcRoot = tmp();
    const { env } = writeConfig({ roots: { s: srcRoot, t: root } });
    const src = join(srcRoot, 'empty-src');
    mkdirSync(join(src, 'step-00-raw'), { recursive: true });
    writeFileSync(join(src, 'workdir-dag.yaml'), `version: 3\nworkdir: empty-src\nsteps:\n  - id: step-00-raw\n    status: done\n`);

    const wd = cliWorkdir(root, 'empty-dst', env);
    cliStep(wd, 'consume', root, env);
    const r = runCli(['import', 'empty-src', 'step-00-raw', '--workdir', wd, '--json'], root, env);
    expect(r.code).toBe(4);
    expect(JSON.parse(r.stdout).error).toContain('outputs');
  });
});

describe('import source resolution', () => {
  test('dirname resolved at depth 2 under a configured root', () => {
    const root = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ roots: { s: root, t: dstRoot } });
    manualWorkdir(join(root, 'kangping'), 'nested-src');

    const wd = cliWorkdir(dstRoot, 'nested-dst', env);
    cliStep(wd, 'consume', dstRoot, env);
    const r = runCli(['import', 'nested-src', 'step-00-raw', '--workdir', wd, '--json'], dstRoot, env);
    expect(r.code).toBe(0);
    expect(existsSync(join(wd, 'axis-1-main', 'step-00-consume', 'imported', 'nested-src', 'step-00-raw', 'outputs', 'data.csv'))).toBe(true);
  });

  test('ambiguous dirname hard-fails listing every candidate', () => {
    const rootA = tmp();
    const rootB = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ roots: { a: rootA, b: rootB, t: dstRoot } });
    const c1 = manualWorkdir(rootA, 'amb-src'); // depth 1
    const c2 = manualWorkdir(join(rootB, 'proj'), 'amb-src'); // depth 2

    const wd = cliWorkdir(dstRoot, 'amb-dst', env);
    cliStep(wd, 'consume', dstRoot, env);
    const r = runCli(['import', 'amb-src', 'step-00-raw', '--workdir', wd, '--json'], dstRoot, env);
    expect(r.code).toBe(4);
    const err = JSON.parse(r.stdout).error;
    expect(err).toContain(c1);
    expect(err).toContain(c2);
    expect(existsSync(join(wd, 'axis-1-main', 'step-00-consume', 'imported'))).toBe(false);
  });

  test('unknown dirname names the searched roots', () => {
    const root = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ roots: { s: root, t: dstRoot } });
    const wd = cliWorkdir(dstRoot, 'nf-dst', env);
    cliStep(wd, 'consume', dstRoot, env);
    const r = runCli(['import', 'no-such-wd', 'step-00-raw', '--workdir', wd, '--json'], dstRoot, env);
    expect(r.code).toBe(4);
    expect(JSON.parse(r.stdout).error).toContain('not found');
  });
});

describe('import --note', () => {
  test('note lands on every edge written by the call', () => {
    const root = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ roots: { s: root, t: dstRoot } });
    manualWorkdir(root, 'note-src');

    const wd = cliWorkdir(dstRoot, 'note-dst', env);
    cliStep(wd, 'consume', root, env);
    const r = runCli(
      ['import', 'note-src', 'step-00-raw', '--workdir', wd, '--into', 'step-00-consume', '--note', 'read by agent, no script ref', '--json'],
      dstRoot,
      env,
    );
    expect(r.code).toBe(0);

    const step = stepOf(wd, 'step-00-consume');
    expect(step.imported_from).toHaveLength(1);
    expect(step.imported_from[0].note).toBe('read by agent, no script ref');
  });
});

describe('import target format (v4-only)', () => {
  test('import into a legacy root refuses with the conversion instruction; the source stays untouched', () => {
    const root = tmp();
    const srcRoot = tmp();
    const { env } = writeConfig({ roots: { s: srcRoot, t: root } });
    const src = manualWorkdir(srcRoot, 'legacy-target-src');
    const srcDagBytes = readFileSync(join(src, 'workdir-dag.yaml'));

    const legacy = join(root, '2026-01-01-still-legacy');
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, 'workdir-dag.yaml'), `version: 3\nworkdir: 2026-01-01-still-legacy\nsteps: []\n`);

    const r = runCli(['import', src, 'step-00-raw', '--workdir', legacy, '--json'], root, env);
    expect(r.code).toBe(2);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(doc.error).toContain('workdir convert');

    // nothing moved: the source and the refused target are byte-for-byte intact
    expect(readFileSync(join(src, 'workdir-dag.yaml')).equals(srcDagBytes)).toBe(true);
    expect(existsSync(join(src, 'step-00-raw', 'imported'))).toBe(false);
    expect(existsSync(join(legacy, 'imported'))).toBe(false);
    expect(readdirSync(legacy)).toEqual(['workdir-dag.yaml']);
  });
});

describe('import source step resolution (v4 sources)', () => {
  /** Real steady-state v4 source: `workdir new` + `step new`, so the physical
   *  step lives at axis-1-main/<stepId> — never at the workdir root. */
  function v4Source(root: string, caseName: string, env: Record<string, string>): { wd: string; stepId: string } {
    const wd = cliWorkdir(root, caseName, env);
    const stepId = cliStep(wd, 'raw', root, env);
    mkdirSync(join(wd, 'axis-1-main', stepId, 'outputs'), { recursive: true });
    writeFileSync(join(wd, 'axis-1-main', stepId, 'outputs', 'data.csv'), `${caseName}-data`);
    return { wd, stepId };
  }

  test('a bare source step id resolves through a v4 source\'s registered paths', () => {
    const srcRoot = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ roots: { s: srcRoot, t: dstRoot } });
    const { wd: src, stepId } = v4Source(srcRoot, 'v4-src', env);
    const dst = cliWorkdir(dstRoot, 'v4-dst', env);
    const dstStep = cliStep(dst, 'consume', dstRoot, env);

    const r = runCli(['import', src, stepId, '--workdir', dst, '--into', dstStep, '--json'], dstRoot, env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, committed: true, axis: 'main', step: dstStep });
    expect(readFileSync(join(dst, 'axis-1-main', dstStep, 'imported', basename(src), stepId, 'outputs', 'data.csv'), 'utf8'))
      .toBe('v4-src-data');
    // the provenance edge records the step id, never the physical axis path
    const step = stepOf(dst, dstStep) as { imported_from: Array<{ workdir: string; step: string; path: string }> };
    expect(step.imported_from).toHaveLength(1);
    expect(step.imported_from[0].workdir).toBe(basename(src));
    expect(step.imported_from[0].step).toBe(stepId);
  });

  test('an explicit source-root-relative path is taken verbatim (no registry lookup)', () => {
    const srcRoot = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ roots: { s: srcRoot, t: dstRoot } });
    const { wd: src, stepId } = v4Source(srcRoot, 'v4-src-explicit', env);
    const dst = cliWorkdir(dstRoot, 'v4-dst-explicit', env);
    const dstStep = cliStep(dst, 'consume', dstRoot, env);

    const r = runCli(
      ['import', src, `axis-1-main/${stepId}`, '--workdir', dst, '--into', dstStep, '--json'],
      dstRoot,
      env,
    );
    expect(r.code).toBe(0);
    // the raw argument namespaces the install location verbatim
    expect(existsSync(join(dst, 'axis-1-main', dstStep, 'imported', basename(src), 'axis-1-main', stepId, 'outputs', 'data.csv'))).toBe(true);
  });

  test('an ambiguous bare source id on a v4 source refuses listing every axis candidate', () => {
    const srcRoot = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ roots: { s: srcRoot, t: dstRoot } });
    const { wd: src } = v4Source(srcRoot, 'v4-src-amb', env);
    // a second axis holding the same step id makes the bare id ambiguous
    expect(runCli(['axis', 'new', 'side', '--purpose', 'side investigation', '--workdir', src, '--json'], srcRoot, env).code).toBe(0);
    expect(runCli(['step', 'new', 'raw', '--axis', 'side', '--workdir', src, '--json'], srcRoot, env).code).toBe(0);

    const dst = cliWorkdir(dstRoot, 'v4-dst-amb', env);
    const dstStep = cliStep(dst, 'consume', dstRoot, env);
    const r = runCli(['import', src, 'step-00-raw', '--workdir', dst, '--into', dstStep, '--json'], dstRoot, env);
    expect(r.code).toBe(2);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(doc.error).toContain('ambiguous source step id');
    expect(doc.error).toContain('main/step-00-raw');
    expect(doc.error).toContain('side/step-00-raw');
    // nothing was copied anywhere
    expect(existsSync(join(dst, 'axis-1-main', dstStep, 'imported'))).toBe(false);
    expect(existsSync(join(src, 'axis-2-side', 'step-00-raw', 'imported'))).toBe(false);
  });
});
