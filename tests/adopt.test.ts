import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');

function runCli(args: string[], cwd: string, env: Record<string, string> = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env } });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-adopt-'));
}

const readDag = (wd: string) => parse(readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8'));
const dagText = (wd: string) => readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8');

/** Legacy v2 workdir with two steps, no environment blocks (a pre-capture migrant). */
function legacyWorkdir(root: string, name: string): string {
  const wd = join(root, name);
  mkdirSync(join(wd, 'step-00-draft'), { recursive: true });
  mkdirSync(join(wd, 'step-01-extra'), { recursive: true });
  writeFileSync(join(wd, 'workdir-dag.yaml'), `version: 2
workdir: ${name}
title: legacy case
tags: []
created: 2026-09-08
steps:
  - id: step-00-draft
    description: draft
    status: done
    updated: 2026-09-08
    inputs: []
    outputs:
      - step-00-draft/publish/out.md
    adhoc_outputs: []
  - id: step-01-extra
    status: done
    inputs: []
    outputs: []
    adhoc_outputs: []
`);
  return wd;
}

/** A committed git checkout with a uv.lock — captureEnvironment's fact source. */
function gitCheckout(parent: string): string {
  const checkout = join(parent, 'kp-fake-checkout');
  mkdirSync(checkout);
  writeFileSync(join(checkout, 'uv.lock'), 'lockbody');
  const git = (args: string[]) => spawnSync('git', args, { cwd: checkout, encoding: 'utf8' });
  git(['init', '-b', 'main']);
  git(['add', '.']);
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init']);
  return checkout;
}

describe('workdir adopt', () => {
  test('--env-source unknown: v2 → v3 rewrite, project stamped, minimal env on every step', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-08-legacy');

    const r = runCli(['adopt', wd, '--project', 'guangxi-zhangmu', '--env-source', 'unknown'], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      ok: true,
      workdir: '2026-09-08-legacy',
      project: 'guangxi-zhangmu',
      envSource: 'unknown',
      stamped: ['step-00-draft', 'step-01-extra'],
    });

    const dag = readDag(wd);
    expect(dag.version).toBe(3);
    expect(dag.project).toBe('guangxi-zhangmu');
    expect(dag.title).toBe('legacy case'); // v2 fields survive the rewrite
    expect(dag.steps[0].outputs).toEqual(['step-00-draft/publish/out.md']);
    for (const s of dag.steps) {
      expect(s.environment).toEqual({ source: 'unknown', tools: [] });
    }
  });

  test('--env-source assumed: checkout facts captured, source labelled assumed', () => {
    const parent = tmp();
    const checkout = gitCheckout(parent);
    const root = join(parent, 'workdirs');
    mkdirSync(root);
    const wd = legacyWorkdir(root, '2026-09-08-migrant');

    const r = runCli([
      'adopt', wd, '--project', 'kangping', '--env-source', 'assumed',
      '--from-checkout', checkout, '--tools', 'snippet-docx',
    ], root);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.envSource).toBe('assumed');
    expect(out.stamped).toHaveLength(2);

    const dag = readDag(wd);
    expect(dag.project).toBe('kangping');
    for (const s of dag.steps) {
      expect(s.environment.source).toBe('assumed'); // the label new-step capture cannot write
      expect(s.environment.repo.split('\\').join('/')).toBe(checkout.split('\\').join('/'));
      expect(s.environment.branch).toBe('main');
      expect(s.environment.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(s.environment.dirty).toBe(false);
      expect(s.environment.uv_lock_sha).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(s.environment.tools).toEqual(['snippet-docx']);
      expect(Number.isNaN(Date.parse(s.environment.captured_at))).toBe(false);
    }
  });

  test('assumed without any checkout fails hard and leaves the dag untouched', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-08-migrant');
    const before = dagText(wd);

    const r = runCli(['adopt', wd, '--project', 'kangping', '--env-source', 'assumed'], root);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stderr).error).toContain('no git checkout found');
    expect(dagText(wd)).toBe(before); // nothing half-adopted
  });

  test('steps that already carry an environment block keep it', () => {
    const root = tmp();
    const wd = join(root, '2026-09-08-mixed');
    mkdirSync(join(wd, 'step-00-a'), { recursive: true });
    mkdirSync(join(wd, 'step-01-b'), { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), `version: 3
workdir: 2026-09-08-mixed
steps:
  - id: step-00-a
    status: done
    environment:
      source: captured
      repo: C:/somewhere/old
      tools: []
    inputs: []
    outputs: []
    adhoc_outputs: []
  - id: step-01-b
    status: done
    inputs: []
    outputs: []
    adhoc_outputs: []
`);

    const r = runCli(['adopt', wd, '--project', 'kangping', '--env-source', 'unknown'], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).stamped).toEqual(['step-01-b']); // only the unlabelled step

    const steps = readDag(wd).steps;
    expect(steps[0].environment).toEqual({ source: 'captured', repo: 'C:/somewhere/old', tools: [] });
    expect(steps[1].environment).toEqual({ source: 'unknown', tools: [] });
  });

  test('flags are mandatory', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-08-legacy');
    const noProject = runCli(['adopt', wd, '--env-source', 'unknown'], root);
    expect(noProject.code).toBe(1);
    expect(JSON.parse(noProject.stderr).error).toContain('--project');

    const noSource = runCli(['adopt', wd, '--project', 'kangping'], root);
    expect(noSource.code).toBe(1);
    expect(JSON.parse(noSource.stderr).error).toContain('--env-source');
  });

  test('refuses an unparseable dag like every mutation', () => {
    const root = tmp();
    const wd = join(root, '2026-09-08-drifted');
    mkdirSync(wd);
    writeFileSync(join(wd, 'workdir-dag.yaml'), 'version: [unclosed\n');
    const r = runCli(['adopt', wd, '--project', 'kangping', '--env-source', 'unknown'], root);
    expect(r.code).toBe(3);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'source-drift' });
    expect(doc.error).toContain('refusing to mutate');
  });

  test('adopt under an archive root requires --branch-coupled', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-08-legacy');
    const cfgPath = join(root, 'workdir.config.json');
    writeFileSync(cfgPath, JSON.stringify({ roots: {}, archiveRoots: [root] }));
    const env = { WORKDIR_CONFIG: cfgPath };

    const blocked = runCli(['adopt', wd, '--project', 'kangping', '--env-source', 'unknown'], root, env);
    // adopt is retained old-writer surface (final steady state): legacy roots
    // keep the exit-1 archive gate; a v4 root refuses adopt with the upgrade
    // instruction (exit 3 source drift).
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.stderr).error).toContain('--branch-coupled');

    const allowed = runCli(['adopt', wd, '--project', 'kangping', '--env-source', 'unknown', '--branch-coupled'], root, env);
    expect(allowed.code).toBe(0);
  });
});
