import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const TOOLSHED = 'C:/Users/zhu_j/workspace/jz-toolshed'; // real git checkout with uv.lock

function runCli(args: string[], cwd: string, env: Record<string, string> = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env } });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-gates-'));
}

function writeConfig(cfg: Record<string, unknown>): Record<string, string> {
  const path = join(tmp(), 'workdir.config.json');
  writeFileSync(path, JSON.stringify(cfg));
  return { WORKDIR_CONFIG: path };
}

/** Bare git checkout fixture (gate (a) detection is .git walk-up, not dir names). */
function gitCheckout(): string {
  const dir = tmp();
  spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  mkdirSync(join(dir, 'temp'), { recursive: true });
  return dir;
}

const readDag = (wd: string) => parse(readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8'));

describe('new: defaultRoot + --project', () => {
  test('no defaultRoot configured → refusal names the config key (exit 2, stdout document)', () => {
    const env = writeConfig({ roots: { r: tmp() } });
    const r = runCli(['new', 'x', '--project', 'p', '--json'], tmp(), env);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).error).toContain('defaultRoot');
  });

  test('defaultRoot set but --project missing → refusal demands --project (exit 2)', () => {
    const def = tmp();
    const env = writeConfig({ roots: { workdirs: def }, defaultRoot: 'workdirs' });
    const r = runCli(['new', 'x', '--json'], tmp(), env);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout).error).toContain('--project');
    expect(JSON.parse(r.stdout).error).toContain(def);
  });

  test('creates <defaultRoot>/<project>/<date>-<case>, dag carries project, stderr notes first project dir', () => {
    const def = tmp();
    const env = writeConfig({ roots: { workdirs: def }, defaultRoot: 'workdirs' });
    const cwd = tmp();

    const r1 = runCli(['new', 'alpha-case', '--project', 'kangping', '--json'], cwd, env);
    expect(r1.code).toBe(0);
    expect(r1.stderr).toContain('project dir created');
    const projDir = join(def, 'kangping');
    expect(existsSync(projDir)).toBe(true);
    const wd = join(projDir, readdirSync(projDir)[0]);
    expect(existsSync(join(wd, 'workdir-dag.yaml'))).toBe(true);
    expect(readDag(wd).project).toBe('kangping');

    // second workdir under the same project: no creation note
    const r2 = runCli(['new', 'beta-case', '--project', 'kangping', '--json'], cwd, env);
    expect(r2.code).toBe(0);
    expect(r2.stderr).not.toContain('project dir created');
    expect(JSON.parse(r2.stdout).project).toBe('kangping');
  });

  test('new --root keeps working; --project optional but recorded when given', () => {
    const root = tmp();
    const env = writeConfig({ roots: { r: root } });
    const r1 = runCli(['new', 'plain', '--root', root, '--json'], root, env);
    expect(r1.code).toBe(0);
    expect(JSON.parse(r1.stdout).project).toBeNull();
    expect(readDag(join(root, readdirSync(root)[0])).project).toBeUndefined();

    const r2 = runCli(['new', 'tagged', '--root', root, '--project', 'daan', '--json'], root, env);
    expect(r2.code).toBe(0);
    expect(readDag(join(root, readdirSync(root).filter((d) => d.endsWith('tagged'))[0])).project).toBe('daan');
  });
});

describe('new: --branch-coupled gate', () => {
  test('root inside a git checkout and not the default root → refuse; flag records the tag', () => {
    const checkout = gitCheckout();
    const def = tmp();
    const env = writeConfig({ roots: { workdirs: def }, defaultRoot: 'workdirs' });
    const inside = join(checkout, 'temp');

    const r = runCli(['new', 'gated', '--root', inside, '--json'], checkout, env);
    expect(r.code).toBe(2);
    const err = JSON.parse(r.stdout).error;
    expect(err).toContain('--branch-coupled');
    expect(err).toContain(def); // error names the default root
    expect(readdirSync(inside).filter((d) => d.endsWith('-gated')).length).toBe(0);

    const ok = runCli(['new', 'gated', '--root', inside, '--branch-coupled', '--json'], checkout, env);
    expect(ok.code).toBe(0);
    const wd = join(inside, readdirSync(inside).filter((d) => d.endsWith('-gated'))[0]);
    expect(readDag(wd).tags).toContain('branch-coupled');
  });

  test('root at/under the configured default root is sanctioned even inside a checkout', () => {
    const checkout = gitCheckout();
    const def = join(checkout, 'wds'); // default root itself inside a checkout
    const env = writeConfig({ roots: { workdirs: def }, defaultRoot: 'workdirs' });
    const r = runCli(['new', 'sanctioned', '--project', 'songyuan', '--json'], checkout, env);
    expect(r.code).toBe(0);
    expect(readdirSync(join(def, 'songyuan')).some((d) => d.endsWith('-sanctioned'))).toBe(true);
  });
});

describe('archive-root gate on mutations', () => {
  test('step new/tag/import into an archived workdir refuse without --branch-coupled', () => {
    const main = tmp();
    const arch = tmp();
    const env = writeConfig({ roots: { main, arch, archive: arch }, archiveRoots: ['archive'] });

    // `new` itself is not gated (it picks placement; the archive posture guards mutations)
    const r0 = runCli(['new', 'legacy', '--root', arch, '--json'], arch, env);
    expect(r0.code).toBe(0);
    const archWd = join(arch, readdirSync(arch)[0]);

    const r1 = runCli(['step', 'new', 'x', '--axis', 'main', '--workdir', archWd, '--json'], arch, env);
    expect(r1.code).toBe(2);
    expect(JSON.parse(r1.stdout).error).toContain('archive root');

    const r2 = runCli(['step', 'new', 'x', '--axis', 'main', '--workdir', archWd, '--branch-coupled', '--json'], arch, env);
    expect(r2.code).toBe(0);

    const r3 = runCli(['tag', 'add', 't', '--workdir', archWd], arch, env);
    expect(r3.code).toBe(2);
    expect(JSON.parse(r3.stdout).error).toContain('--branch-coupled');

    // importing INTO an archived target is a mutation of it → gated
    const srcWd = join(main, '2026-01-01-src');
    mkdirSync(join(srcWd, 'step-00-raw', 'outputs'), { recursive: true });
    writeFileSync(join(srcWd, 'step-00-raw', 'outputs', 'd.csv'), 'd');
    writeFileSync(join(srcWd, 'workdir-dag.yaml'), 'version: 3\nworkdir: 2026-01-01-src\nsteps:\n  - id: step-00-raw\n    status: done\n');
    const r4 = runCli(['import', srcWd, 'step-00-raw', '--workdir', archWd, '--branch-coupled', '--json'], arch, env);
    expect(r4.code).toBe(0); // gives the archived workdir a step to target
    const r5 = runCli(['import', srcWd, 'step-00-raw', '--workdir', archWd], arch, env);
    expect(r5.code).toBe(2);
    expect(JSON.parse(r5.stdout).error).toContain('archive root');
  });

  test('importing FROM an archived workdir into a live one is allowed', () => {
    const main = tmp();
    const arch = tmp();
    const env = writeConfig({ roots: { main, archive: arch }, archiveRoots: ['archive'] });

    const srcWd = join(arch, '2026-01-01-cold');
    mkdirSync(join(srcWd, 'step-00-raw', 'outputs'), { recursive: true });
    writeFileSync(join(srcWd, 'step-00-raw', 'outputs', 'd.csv'), 'cold');
    writeFileSync(join(srcWd, 'workdir-dag.yaml'), 'version: 3\nworkdir: 2026-01-01-cold\nsteps:\n  - id: step-00-raw\n    status: done\n');

    const rNew = runCli(['new', 'live', '--root', main, '--json'], main, env);
    expect(rNew.code).toBe(0);
    const liveWd = join(main, readdirSync(main)[0]);
    runCli(['step', 'new', 'consume', '--axis', 'main', '--workdir', liveWd, '--json'], main, env);

    const r = runCli(['import', srcWd, 'step-00-raw', '--workdir', liveWd], main, env);
    expect(r.code).toBe(0);
    // the install location is the step's registered root-relative path
    expect(existsSync(join(liveWd, 'axis-1-main', 'step-00-consume', 'imported', '2026-01-01-cold', 'step-00-raw', 'outputs', 'd.csv'))).toBe(true);
  });
});

describe('environment capture in step new', () => {
  const makeWorkdir = (env: Record<string, string>, root = tmp()) => {
    const r = runCli(['new', 'env-case', '--root', root, '--json'], root, env);
    if (r.code !== 0) throw new Error(`new failed: ${r.stderr}`);
    return { root, wd: join(root, readdirSync(root)[0]) };
  };

  test('inside the real jz-toolshed checkout: all fields captured with source captured', () => {
    const env = writeConfig({ roots: { r: tmp() } });
    const { wd } = makeWorkdir(env);
    const r = runCli(['step', 'new', 'probe', '--axis', 'main', '--workdir', wd], TOOLSHED, env);
    expect(r.code).toBe(0);

    const step = readDag(wd).axes[0].steps.find((s: { id: string }) => s.id === 'step-00-probe');
    const e = step.environment;
    expect(e.source).toBe('captured');
    expect(e.repo.replace(/\\/g, '/').toLowerCase()).toBe(TOOLSHED.toLowerCase());
    expect(e.branch.length).toBeGreaterThan(0);
    expect(e.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof e.dirty).toBe('boolean');
    expect(Number.isNaN(Date.parse(e.captured_at))).toBe(false);
    const uvHash = createHash('sha256').update(readFileSync(join(TOOLSHED, 'uv.lock'))).digest('hex');
    expect(e.uv_lock_sha).toBe(`sha256:${uvHash}`);
    expect(e.tools).toEqual([]);
  });

  test('checkoutless cwd: environment block omitted with a stderr note', () => {
    const root = tmp(); // temp tree sits outside any git checkout
    const env = writeConfig({ roots: { r: root } });
    const r0 = runCli(['new', 'noenv-case', '--root', root, '--json'], root, env);
    expect(r0.code).toBe(0);
    const wd = join(root, readdirSync(root)[0]);

    const r = runCli(['step', 'new', 'bare', '--axis', 'main', '--workdir', wd], root, env);
    expect(r.code).toBe(0);
    const step = readDag(wd).axes[0].steps.find((s: { id: string }) => s.id === 'step-00-bare');
    expect(step.environment).toBeUndefined();
    expect(r.stderr).toContain('environment block omitted');
  });

  test('--from-checkout overrides cwd; --tools records the agent hint', () => {
    const root = tmp();
    const env = writeConfig({ roots: { r: root } });
    const r0 = runCli(['new', 'fc-case', '--root', root, '--json'], root, env);
    expect(r0.code).toBe(0);
    const wd = join(root, readdirSync(root)[0]);

    const r = runCli(
      ['step', 'new', 'fc', '--axis', 'main', '--workdir', wd, '--from-checkout', TOOLSHED, '--tools', 'greedy-turbine-select;bun'],
      root,
      env,
    );
    expect(r.code).toBe(0);
    const step = readDag(wd).axes[0].steps.find((s: { id: string }) => s.id === 'step-00-fc');
    expect(step.environment.source).toBe('captured');
    expect(step.environment.repo.replace(/\\/g, '/').toLowerCase()).toBe(TOOLSHED.toLowerCase());
    expect(step.environment.tools).toEqual(['greedy-turbine-select', 'bun']);
  });
});
