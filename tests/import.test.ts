import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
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

/** Async variant for invocations that must reach the in-test touch server —
 *  spawnSync blocks the event loop, so the server could never answer the child. */
function runCliAsync(args: string[], cwd: string, env: Record<string, string> = {}) {
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; stdout: string; stderr: string }>();
  const p = spawn('bun', [CLI, ...args], { cwd, env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (c) => (stdout += c));
  p.stderr.on('data', (c) => (stderr += c));
  p.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  return promise;
}

function cliWorkdir(root: string, caseName: string, env: Record<string, string>): string {
  const r = runCli(['new', caseName, '--root', root], root, env);
  if (r.code !== 0) throw new Error(`new failed: ${r.stderr}`);
  return JSON.parse(r.stdout).dir as string;
}

function cliStep(workdir: string, name: string, cwd: string, env: Record<string, string>): string {
  const r = runCli(['new-step', name, '--workdir', workdir], cwd, env);
  if (r.code !== 0) throw new Error(`new-step failed: ${r.stderr}`);
  return JSON.parse(r.stdout).step as string;
}

/** Hand-made source workdir: <parent>/<name> with a done step holding one output file. */
function manualWorkdir(parent: string, name: string, stepId = 'step-00-raw'): string {
  const wd = join(parent, name);
  mkdirSync(join(wd, stepId, 'outputs'), { recursive: true });
  writeFileSync(join(wd, stepId, 'outputs', 'data.csv'), `${name}-data`);
  writeFileSync(join(wd, 'workdir-dag.yaml'), `version: 3\nworkdir: ${name}\nsteps:\n  - id: ${stepId}\n    status: done\n`);
  return wd;
}

const readDag = (wd: string) => parse(readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8'));

function listen(server: Server): Promise<number> {
  const { promise, resolve } = Promise.withResolvers<number>();
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    resolve(typeof addr === 'object' && addr !== null ? addr.port : 0);
  });
  return promise;
}

describe('workdir import', () => {
  test('happy path: copies outputs/, writes imported_from edges, fires imported touch', async () => {
    const rootA = tmp();
    const rootB = tmp();
    const posts: { url: string; body: { kind?: string; step?: string } }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        posts.push({ url: req.url ?? '', body: body ? JSON.parse(body) : {} });
        res.writeHead(200);
        res.end();
      });
    });
    const port = await listen(server);
    try {
      const { env } = writeConfig({ port, roots: { ra: rootA, rb: rootB } });

      const wdA = cliWorkdir(rootA, 'src-case', env);
      const srcStep = cliStep(wdA, 'raw', rootA, env);
      mkdirSync(join(wdA, srcStep, 'outputs'), { recursive: true });
      writeFileSync(join(wdA, srcStep, 'outputs', 'data.csv'), 'alpha');
      mkdirSync(join(wdA, srcStep, 'outputs', 'sub'));
      writeFileSync(join(wdA, srcStep, 'outputs', 'sub', 'nested.json'), '{"n":1}');

      const wdB = cliWorkdir(rootB, 'dst-case', env);
      const dstStep = cliStep(wdB, 'consume', rootB, env);
      // explicit filesystem path as source argument wins directly
      const r = await runCliAsync(['import', wdA, srcStep, '--workdir', wdB, '--into', dstStep], rootB, env);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({
        ok: true,
        source: basename(wdA),
        sourceStep: srcStep,
        step: dstStep,
        files: 2,
      });

      const base = join(wdB, dstStep, 'imported', basename(wdA), srcStep);
      expect(readFileSync(join(base, 'outputs', 'data.csv'), 'utf8')).toBe('alpha');
      expect(readFileSync(join(base, 'outputs', 'sub', 'nested.json'), 'utf8')).toBe('{"n":1}');

      const step = readDag(wdB).steps.find((s: { id: string }) => s.id === dstStep);
      expect(step.imported_from).toHaveLength(2);
      for (const e of step.imported_from) {
        expect(e.workdir).toBe(basename(wdA));
        expect(e.step).toBe(srcStep);
        expect(Number.isNaN(Date.parse(e.copied_at))).toBe(false); // ISO timestamp
      }
      const paths = step.imported_from.map((e: { path: string }) => e.path).sort();
      expect(paths).toEqual(['outputs/data.csv', 'outputs/sub/nested.json']);
      // import never touches step inputs — the io command owns them
      expect(step.inputs).toEqual([]);

      expect(posts).toContainEqual({
        url: `/api/workdirs/${basename(wdB)}/touch`,
        body: { kind: 'imported', step: dstStep },
      });
    } finally {
      server.close();
    }
  });
});

describe('import target-step default', () => {
  const setup = () => {
    const root = tmp();
    const srcRoot = tmp();
    const { env } = writeConfig({ port: 1, roots: { s: srcRoot, t: root } });
    manualWorkdir(srcRoot, 'shared-src');
    return { root, srcRoot, env };
  };

  test('step-00-raw wins over later steps; single step used; two-step workdir hard-errors listing steps', () => {
    const { root, env } = setup();

    const wd1 = cliWorkdir(root, 't1', env);
    cliStep(wd1, 'raw-load', root, env);
    cliStep(wd1, 'extract', root, env);
    const r1 = runCli(['import', 'shared-src', 'step-00-raw', '--workdir', wd1], root, env);
    expect(r1.code).toBe(0);
    expect(JSON.parse(r1.stdout).step).toBe('step-00-raw-load');
    expect(existsSync(join(wd1, 'step-00-raw-load', 'imported', 'shared-src', 'step-00-raw', 'outputs', 'data.csv'))).toBe(true);

    const wd2 = cliWorkdir(root, 't2', env);
    cliStep(wd2, 'model', root, env);
    const r2 = runCli(['import', 'shared-src', 'step-00-raw', '--workdir', wd2], root, env);
    expect(r2.code).toBe(0);
    expect(JSON.parse(r2.stdout).step).toBe('step-00-model');

    const wd3 = cliWorkdir(root, 't3', env);
    cliStep(wd3, 'alpha', root, env);
    cliStep(wd3, 'beta', root, env);
    const r3 = runCli(['import', 'shared-src', 'step-00-raw', '--workdir', wd3], root, env);
    expect(r3.code).toBe(1);
    const err = JSON.parse(r3.stderr).error;
    expect(err).toContain('step-00-alpha');
    expect(err).toContain('step-01-beta');
  });

  test('--into a step that does not exist in the target errors', () => {
    const { root, env } = setup();
    const wd = cliWorkdir(root, 'into-missing', env);
    cliStep(wd, 'only', root, env);
    const r = runCli(['import', 'shared-src', 'step-00-raw', '--workdir', wd, '--into', 'step-09-nope'], root, env);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stderr).error).toContain('no such step');
  });
});

describe('import --paths', () => {
  test('copies only the listed paths, preserving source-step-relative structure', () => {
    const root = tmp();
    const srcRoot = tmp();
    const { env } = writeConfig({ port: 1, roots: { s: srcRoot, t: root } });
    const src = manualWorkdir(srcRoot, 'pick-src');
    writeFileSync(join(src, 'step-00-raw', 'outputs', 'b.csv'), 'bee');
    writeFileSync(join(src, 'step-00-raw', 'notes.txt'), 'notes');

    const wd = cliWorkdir(root, 'pick-dst', env);
    const step = cliStep(wd, 'consume', root, env);

    const r = runCli(
      ['import', 'pick-src', 'step-00-raw', '--workdir', wd, '--into', step, '--paths', 'outputs/data.csv;notes.txt'],
      root,
      env,
    );
    expect(r.code).toBe(0);
    const base = join(wd, step, 'imported', 'pick-src', 'step-00-raw');
    expect(readFileSync(join(base, 'outputs', 'data.csv'), 'utf8')).toBe('pick-src-data');
    expect(readFileSync(join(base, 'notes.txt'), 'utf8')).toBe('notes');
    expect(existsSync(join(base, 'outputs', 'b.csv'))).toBe(false);
    expect(readDag(wd).steps.find((s: { id: string }) => s.id === step).imported_from.map((e: { path: string }) => e.path).sort())
      .toEqual(['notes.txt', 'outputs/data.csv']);
  });

  test('missing paths hard-fail listing all of them, nothing copied', () => {
    const root = tmp();
    const srcRoot = tmp();
    const { env } = writeConfig({ port: 1, roots: { s: srcRoot, t: root } });
    manualWorkdir(srcRoot, 'miss-src');

    const wd = cliWorkdir(root, 'miss-dst', env);
    const step = cliStep(wd, 'consume', root, env);

    const r = runCli(
      ['import', 'miss-src', 'step-00-raw', '--workdir', wd, '--into', step, '--paths', 'outputs/data.csv;outputs/nope1.csv;outputs/nope2.csv'],
      root,
      env,
    );
    expect(r.code).toBe(1);
    const err = JSON.parse(r.stderr).error;
    expect(err).toContain('outputs/nope1.csv');
    expect(err).toContain('outputs/nope2.csv');
    expect(err).not.toContain('outputs/data.csv');
    expect(existsSync(join(wd, step, 'imported'))).toBe(false);
    expect(readDag(wd).steps.find((s: { id: string }) => s.id === step).imported_from).toBeUndefined();
  });

  test('a source step with no outputs/ hard-fails by default', () => {
    const root = tmp();
    const srcRoot = tmp();
    const { env } = writeConfig({ port: 1, roots: { s: srcRoot, t: root } });
    const src = join(srcRoot, 'empty-src');
    mkdirSync(join(src, 'step-00-raw'), { recursive: true });
    writeFileSync(join(src, 'workdir-dag.yaml'), `version: 3\nworkdir: empty-src\nsteps:\n  - id: step-00-raw\n    status: done\n`);

    const wd = cliWorkdir(root, 'empty-dst', env);
    cliStep(wd, 'consume', root, env);
    const r = runCli(['import', 'empty-src', 'step-00-raw', '--workdir', wd], root, env);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stderr).error).toContain('outputs');
  });
});

describe('import source resolution', () => {
  test('dirname resolved at depth 2 under a configured root', () => {
    const root = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ port: 1, roots: { s: root, t: dstRoot } });
    manualWorkdir(join(root, 'kangping'), 'nested-src');

    const wd = cliWorkdir(dstRoot, 'nested-dst', env);
    cliStep(wd, 'consume', dstRoot, env);
    const r = runCli(['import', 'nested-src', 'step-00-raw', '--workdir', wd], dstRoot, env);
    expect(r.code).toBe(0);
    expect(existsSync(join(wd, 'step-00-consume', 'imported', 'nested-src', 'step-00-raw', 'outputs', 'data.csv'))).toBe(true);
  });

  test('ambiguous dirname hard-fails listing every candidate', () => {
    const rootA = tmp();
    const rootB = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ port: 1, roots: { a: rootA, b: rootB, t: dstRoot } });
    const c1 = manualWorkdir(rootA, 'amb-src'); // depth 1
    const c2 = manualWorkdir(join(rootB, 'proj'), 'amb-src'); // depth 2

    const wd = cliWorkdir(dstRoot, 'amb-dst', env);
    cliStep(wd, 'consume', dstRoot, env);
    const r = runCli(['import', 'amb-src', 'step-00-raw', '--workdir', wd], dstRoot, env);
    expect(r.code).toBe(1);
    const err = JSON.parse(r.stderr).error;
    expect(err).toContain(c1);
    expect(err).toContain(c2);
    expect(existsSync(join(wd, 'step-00-consume', 'imported'))).toBe(false);
  });

  test('unknown dirname names the searched roots', () => {
    const root = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ port: 1, roots: { s: root, t: dstRoot } });
    const wd = cliWorkdir(dstRoot, 'nf-dst', env);
    cliStep(wd, 'consume', dstRoot, env);
    const r = runCli(['import', 'no-such-wd', 'step-00-raw', '--workdir', wd], dstRoot, env);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stderr).error).toContain('not found');
  });
});

describe('import --note', () => {
  test('note lands on every edge written by the call', () => {
    const root = tmp();
    const dstRoot = tmp();
    const { env } = writeConfig({ port: 1, roots: { s: root, t: dstRoot } });
    manualWorkdir(root, 'note-src');

    const wd = cliWorkdir(dstRoot, 'note-dst', env);
    cliStep(wd, 'consume', dstRoot, env);
    const r = runCli(
      ['import', 'note-src', 'step-00-raw', '--workdir', wd, '--into', 'step-00-consume', '--note', 'read by agent, no script ref'],
      dstRoot,
      env,
    );
    expect(r.code).toBe(0);

    const step = readDag(wd).steps.find((s: { id: string }) => s.id === 'step-00-consume');
    expect(step.imported_from).toHaveLength(1);
    expect(step.imported_from[0].note).toBe('read by agent, no script ref');
  });
});
