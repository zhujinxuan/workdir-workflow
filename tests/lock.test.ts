import { describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir, uptime } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse } from 'yaml';

// Consumer-visible soft-lock protocol tests (ticket 01, steady state per
// ticket 13): every scenario runs the public workdir CLI against synthetic
// isolated v4 workdirs and asserts exit codes, the single JSON document and
// persisted filesystem effects. The historical lost-update incident is never
// rerun — concurrency here is synthetic.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const LOCK = 'workdir.lock';

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string, env: Record<string, string> = {}): CliResult {
  const r = spawnSync('bun', [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-lock-'));
}

/** Fresh v4 steady-state root: `workdir new` creates the dag with an empty
 *  main axis; mutations in these tests go through the v4 commands. */
function newWorkdir(root: string, caseName = 'lock-case'): string {
  const r = runCli(['new', caseName, '--root', root, '--json'], root);
  if (r.code !== 0) throw new Error(`workdir new failed: ${r.stderr}`);
  const name = JSON.parse(r.stdout).workdir as string;
  return join(root, name);
}

const stepNewArgs = (wd: string, name: string): string[] =>
  ['step', 'new', name, '--axis', 'main', '--workdir', wd, '--json'];

const v4Step = (wd: string, name: string, root: string, env: Record<string, string> = {}) =>
  runCli(stepNewArgs(wd, name), root, env);

/** pid of a process that has conclusively exited — provably dead. */
function deadPid(): number {
  const r = spawnSync('bun', ['-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0 || typeof r.pid !== 'number') throw new Error('could not spawn a short-lived process');
  return r.pid;
}

/** Plant a lock file as a simulated foreign owner (persisted-state seam).
 *  Defaults: expired lease, same host, this boot, recently created. */
interface LockOverride {
  operation_uuid?: string;
  pid?: number;
  hostname?: string;
  created_at?: string;
  lease_expires_at?: string;
  boot_ms?: number;
  process_start_ms?: number;
}

function craftLock(wd: string, over: LockOverride = {}): string {
  const now = Date.now();
  const meta = {
    operation: 'external',
    operation_uuid: over.operation_uuid ?? randomUUID(),
    pid: over.pid ?? deadPid(),
    process_start_ms: over.process_start_ms ?? now - 60_000,
    hostname: over.hostname ?? hostname(),
    boot_ms: over.boot_ms ?? now - uptime() * 1000,
    created_at: over.created_at ?? new Date(now - 5_000).toISOString(),
    lease_expires_at: over.lease_expires_at ?? new Date(now - 1_000).toISOString(),
  };
  writeFileSync(join(wd, LOCK), JSON.stringify(meta, null, 2));
  return meta.operation_uuid;
}

const readLock = (wd: string) => JSON.parse(readFileSync(join(wd, LOCK), 'utf8'));
const dag = (wd: string) => parse(readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8'));
const mainSteps = (wd: string) => dag(wd).axes[0].steps;
const quarantineNames = (wd: string) => readdirSync(wd).filter((f) => f.startsWith('workdir.lock.quarantine-'));

async function waitUntil(fn: () => boolean, timeoutMs = 10_000): Promise<void> {
  // Real-clock condition poll (rule exception): the awaited condition lives in
  // separate OS processes — child CLI invocations creating/holding lock files —
  // so fake timers cannot drive it. No fixed sleeps: it resolves the moment the
  // filesystem shows the state under test.
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const deadline = Date.now() + timeoutMs;
  const poll = (): void => {
    if (fn()) {
      resolve();
      return;
    }
    if (Date.now() > deadline) {
      reject(new Error('condition not reached in time'));
      return;
    }
    setTimeout(poll, 40);
  };
  poll();
  await promise;
}

function spawnCli(args: string[], cwd: string, env: Record<string, string> = {}): ChildProcess {
  return spawn('bun', [CLI, ...args], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A CLI mutation that holds the lock for holdMs after acquiring (test
 *  instrumentation via WORKDIR_LOCK_HOLD_MS) — makes the held state observable. */
function spawnHolder(args: string[], cwd: string, holdMs: number, env: Record<string, string> = {}): ChildProcess {
  return spawnCli(args, cwd, { WORKDIR_LOCK_HOLD_MS: String(holdMs), ...env });
}

function settle(child: ChildProcess): Promise<CliResult> {
  const { promise, resolve } = Promise.withResolvers<CliResult>();
  let out = '';
  let err = '';
  child.stdout?.on('data', (d: string) => { out += d; });
  child.stderr?.on('data', (d: string) => { err += d; });
  child.on('exit', (code) => resolve({ code, stdout: out.trim(), stderr: err.trim() }));
  return promise;
}

describe('soft lock: acquisition, diagnostics, release', () => {
  test('mutation acquires the fixed lock with operation/process/lease diagnostics and releases after commit', async () => {
    const root = tmp();
    const wd = newWorkdir(root);
    expect(existsSync(join(wd, LOCK))).toBe(false); // nothing held between mutations

    const holder = spawnHolder(stepNewArgs(wd, 'alpha'), root, 2500);
    await waitUntil(() => existsSync(join(wd, LOCK)));
    const held = readLock(wd);
    expect(held.operation).toBe('step-new');
    expect(typeof held.operation_uuid).toBe('string');
    expect(held.pid).toBe(holder.pid);
    expect(held.hostname).toBe(hostname());
    // Initial lease is twenty seconds (spec): expiry − creation ≈ 20s.
    const leaseSpan = Date.parse(held.lease_expires_at) - Date.parse(held.created_at);
    expect(leaseSpan).toBeGreaterThan(19_000);
    expect(leaseSpan).toBeLessThanOrEqual(20_500);

    // A contender during the hold: bounded wait, then the structured
    // not-committed result on exit 3 — and no filesystem trace of a commit.
    const t0 = Date.now();
    const contender = runCli(['step', 'new', 'beta', '--axis', 'main', '--workdir', wd, '--json'], root, { WORKDIR_LOCK_WAIT_MS: '1200' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1100);
    expect(contender.code).toBe(3);
    const doc = JSON.parse(contender.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'lock-timeout' });
    expect(doc.error).toContain('not committed — workdir busy');
    expect(doc.holder).toMatchObject({ pid: holder.pid, operation: 'step-new' });
    expect(existsSync(join(wd, 'axis-1-main', 'step-01-beta'))).toBe(false);

    const done = await settle(holder);
    expect(done.code).toBe(0);
    expect(JSON.parse(done.stdout)).toMatchObject({ ok: true, committed: true, axis: 'main', step: 'step-00-alpha' });
    expect(existsSync(join(wd, LOCK))).toBe(false); // released in the finally path
    expect(quarantineNames(wd)).toEqual([]); // live contention never quarantines
    expect(mainSteps(wd).map((s: { id: string }) => s.id)).toEqual(['step-00-alpha']);
  }, 30_000);
});

describe('soft lock: expiry never permits timed takeover', () => {
  test('a live owner keeps the workdir even with an expired lease', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    craftLock(wd, { pid: process.pid, lease_expires_at: new Date(Date.now() - 60_000).toISOString() });

    const r = runCli(['step', 'new', 'beta', '--axis', 'main', '--workdir', wd, '--json'], root, { WORKDIR_LOCK_WAIT_MS: '1000' });
    expect(r.code).toBe(3);
    const doc = JSON.parse(r.stdout);
    expect(doc.reason).toBe('lock-timeout');
    expect(doc.holder.pid).toBe(process.pid);
    // The lock is untouched: no takeover, no quarantine, no commit.
    expect(readLock(wd).pid).toBe(process.pid);
    expect(quarantineNames(wd)).toEqual([]);
    expect(mainSteps(wd)).toEqual([]);
  }, 20_000);

  test('a live owner renews before expiry and is never taken over while held', async () => {
    const root = tmp();
    const wd = newWorkdir(root);
    const holder = spawnHolder(stepNewArgs(wd, 'alpha'), root, 3500, { WORKDIR_LOCK_LEASE_MS: '1500' });
    await waitUntil(() => existsSync(join(wd, LOCK)));
    // Renewal moves expiry beyond the original created+1.5s window.
    await waitUntil(() => {
      const held = readLock(wd);
      return Date.parse(held.lease_expires_at) - Date.parse(held.created_at) > 2000;
    });

    const contender = spawnCli(['step', 'new', 'beta', '--axis', 'main', '--workdir', wd, '--json'], root, { WORKDIR_LOCK_WAIT_MS: '6000' });
    const holderDone = await settle(holder);
    expect(holderDone.code).toBe(0);
    const contenderDone = await settle(contender);
    // The contender succeeded only AFTER release — never by takeover.
    expect(contenderDone.code).toBe(0);
    expect(quarantineNames(wd)).toEqual([]);
    expect(mainSteps(wd).map((s: { id: string }) => s.id)).toEqual(['step-00-alpha', 'step-01-beta']);
    expect(existsSync(join(wd, LOCK))).toBe(false);
  }, 30_000);
});

describe('soft lock: recovery of dead, rebooted and unknown owners', () => {
  test('a conclusively dead owner auto-recovers through atomic quarantine', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    const ownerUuid = craftLock(wd, { pid: deadPid() }); // expired lease, same host, pid gone

    const r = v4Step(wd, 'beta', root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).step).toBe('step-00-beta');
    expect(existsSync(join(wd, LOCK))).toBe(false);
    // The original bytes survive atomically under the owner's uuid.
    expect(quarantineNames(wd)).toEqual([`workdir.lock.quarantine-${ownerUuid}`]);
    expect(JSON.parse(readFileSync(join(wd, quarantineNames(wd)[0]), 'utf8')).operation_uuid).toBe(ownerUuid);
    expect(mainSteps(wd).map((s: { id: string }) => s.id)).toEqual(['step-00-beta']);
  }, 20_000);

  test('a rebooted owner auto-recovers even with a coincidentally live pid', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    const created = new Date(Date.now() - 400 * 24 * 3600 * 1000).toISOString();
    const ownerUuid = craftLock(wd, { pid: process.pid, created_at: created, boot_ms: Date.parse(created) });

    const r = v4Step(wd, 'beta', root);
    expect(r.code).toBe(0);
    expect(quarantineNames(wd)).toEqual([`workdir.lock.quarantine-${ownerUuid}`]);
    expect(JSON.parse(readFileSync(join(wd, quarantineNames(wd)[0]), 'utf8')).pid).toBe(process.pid);
    expect(mainSteps(wd).map((s: { id: string }) => s.id)).toEqual(['step-00-beta']);
  }, 20_000);

  test('a cross-host owner is never auto-recovered; explicit recover quarantines it', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    const ownerUuid = craftLock(wd, { hostname: 'some-other-host', pid: deadPid() });

    const r = runCli(['step', 'new', 'beta', '--axis', 'main', '--workdir', wd, '--json'], root, { WORKDIR_LOCK_WAIT_MS: '800' });
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stdout).reason).toBe('lock-timeout');
    expect(readLock(wd).operation_uuid).toBe(ownerUuid); // untouched — never guessed
    expect(quarantineNames(wd)).toEqual([]);

    const rec = runCli(['recover', '--workdir', wd, '--json'], root);
    expect(rec.code).toBe(0);
    expect(JSON.parse(rec.stdout)).toMatchObject({
      ok: true,
      recovered: true,
      verdict: 'cross-host',
      quarantine: `workdir.lock.quarantine-${ownerUuid}`,
    });
    expect(existsSync(join(wd, LOCK))).toBe(false);

    const r2 = v4Step(wd, 'beta', root);
    expect(r2.code).toBe(0);
    expect(JSON.parse(r2.stdout).step).toBe('step-00-beta');
  }, 30_000);

  test('unparseable lock ownership requires explicit recover', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    writeFileSync(join(wd, LOCK), 'this is not json');

    const r = runCli(['step', 'new', 'beta', '--axis', 'main', '--workdir', wd, '--json'], root, { WORKDIR_LOCK_WAIT_MS: '800' });
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stdout).reason).toBe('lock-timeout');
    expect(readFileSync(join(wd, LOCK), 'utf8')).toBe('this is not json'); // never guessed away

    const rec = runCli(['recover', '--workdir', wd, '--json'], root);
    expect(rec.code).toBe(0);
    expect(JSON.parse(rec.stdout)).toMatchObject({ ok: true, recovered: true, verdict: 'unknown' });

    const r2 = v4Step(wd, 'beta', root);
    expect(r2.code).toBe(0);
    expect(JSON.parse(r2.stdout).step).toBe('step-00-beta');
  }, 30_000);

  test('recover without a lock is a no-op; a live owner is refused with exit 2', () => {
    const root = tmp();
    const wd = newWorkdir(root);

    const none = runCli(['recover', '--workdir', wd, '--json'], root);
    expect(none.code).toBe(0);
    expect(JSON.parse(none.stdout)).toMatchObject({ ok: true, recovered: false, reason: 'no-lock' });

    craftLock(wd, {
      pid: process.pid,
      created_at: new Date().toISOString(),
      lease_expires_at: new Date(Date.now() + 20_000).toISOString(),
    });
    const rec = runCli(['recover', '--workdir', wd, '--json'], root);
    expect(rec.code).toBe(2);
    const doc = JSON.parse(rec.stdout);
    expect(doc).toMatchObject({ ok: false, recovered: false, reason: 'owner-alive' });
    expect(doc.holder.pid).toBe(process.pid);
    expect(existsSync(join(wd, LOCK))).toBe(true);
    expect(quarantineNames(wd)).toEqual([]);
    rmSync(join(wd, LOCK));
  }, 20_000);
});

describe('soft lock: concurrent synthetic mutations', () => {
  test('independent concurrent mutations all commit — no lost updates, no id collisions', async () => {
    const root = tmp();
    const wd = newWorkdir(root);
    v4Step(wd, 'seed', root);

    const kids = [
      ...Array.from({ length: 4 }, (_, i) => spawnCli(['tag', 'add', `race-${i}`, '--workdir', wd, '--json'], root)),
      ...Array.from({ length: 4 }, (_, i) => spawnCli(['step', 'new', `par-${i}`, '--axis', 'main', '--workdir', wd, '--json'], root)),
    ];
    const results = await Promise.all(kids.map(settle));
    expect(results.map((r) => r.code)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);

    const d = dag(wd);
    const stepIds = d.axes[0].steps.map((s: { id: string }) => s.id);
    expect(new Set(stepIds).size).toBe(5); // seed + 4 unique locked allocations
    for (let i = 0; i < 4; i++) expect(d.tags).toContain(`race-${i}`); // every commit preserved
    expect(existsSync(join(wd, LOCK))).toBe(false);
    expect(quarantineNames(wd)).toEqual([]);
  }, 60_000);

  test('release is uuid-guarded: a superseded owner cannot remove the replacement lock', async () => {
    const root = tmp();
    const wd = newWorkdir(root);
    const slow = spawnHolder(stepNewArgs(wd, 'alpha'), root, 2500);
    await waitUntil(() => existsSync(join(wd, LOCK)));
    const slowUuid = readLock(wd).operation_uuid as string;

    // Synthetic rogue quarantine of a still-alive owner — exactly what the
    // protocol itself refuses; the replacement owner must be protected.
    renameSync(join(wd, LOCK), join(wd, `workdir.lock.quarantine-${slowUuid}`));

    const replacement = spawnHolder(stepNewArgs(wd, 'beta'), root, 5000);
    await waitUntil(() => {
      if (!existsSync(join(wd, LOCK))) return false;
      const held = readLock(wd);
      return held.operation === 'step-new' && held.operation_uuid !== slowUuid;
    });
    const replacementUuid = readLock(wd).operation_uuid as string;

    const slowDone = await settle(slow); // commits while the replacement still holds
    expect(slowDone.code).toBe(0);
    expect(existsSync(join(wd, LOCK))).toBe(true); // NOT removed by the stale owner
    expect(readLock(wd).operation_uuid).toBe(replacementUuid);

    const replDone = await settle(replacement);
    expect(replDone.code).toBe(0);
    expect(existsSync(join(wd, LOCK))).toBe(false);
    // The replacement re-read the latest root under the lock: both steps survive.
    expect(mainSteps(wd).map((s: { id: string }) => s.id)).toEqual(['step-00-alpha', 'step-01-beta']);
  }, 30_000);
});

describe('soft lock: stale preconditions and source drift', () => {
  test('superseding an already-superseded step aborts without overwriting newer state', () => {
    const root = tmp();
    const wd = newWorkdir(root);
    for (const n of ['a', 'b', 'c']) v4Step(wd, n, root);
    expect(runCli(['step', 'supersede', 'step-00-a', 'step-01-b', '--workdir', wd, '--json'], root).code).toBe(0);

    const r = runCli(['step', 'supersede', 'step-00-a', 'step-02-c', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, committed: false, reason: 'stale-precondition' });
    expect(mainSteps(wd).find((s: { id: string }) => s.id === 'step-00-a').superseded_by).toBe('step-01-b');
  }, 30_000);

  test('competing concurrent supersedes: exactly one commits, the loser exits 3', async () => {
    const root = tmp();
    const wd = newWorkdir(root);
    for (const n of ['a', 'b', 'c']) v4Step(wd, n, root);

    const results = await Promise.all([
      settle(spawnCli(['step', 'supersede', 'step-00-a', 'step-01-b', '--workdir', wd, '--json'], root)),
      settle(spawnCli(['step', 'supersede', 'step-00-a', 'step-02-c', '--workdir', wd, '--json'], root)),
    ]);
    expect(results.map((r) => r.code).sort()).toEqual([0, 3]);
    expect(JSON.parse(results.find((r) => r.code === 3)!.stdout).reason).toBe('stale-precondition');
    // v4 docs carry the canonical AXIS/STEP selector: main/step-01-b
    const winner = JSON.parse(results.find((r) => r.code === 0)!.stdout).new_step as string;
    expect(mainSteps(wd).find((s: { id: string }) => s.id === 'step-00-a').superseded_by).toBe(winner.split('/')[1]);
  }, 30_000);

  test('a drifted root aborts the retained old-writer as structured source-drift with exit 3', () => {
    const root = tmp();
    const wd = join(root, '2026-01-01-broken');
    mkdirSync(wd, { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), 'steps: [unclosed');

    const r = runCli(['step-status', 'step-00-x', 'done', '--workdir', wd], root);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, committed: false, reason: 'source-drift' });
    expect(existsSync(join(wd, LOCK))).toBe(false); // released even on non-commit
  }, 30_000);
});

describe('soft lock: import stages outside the lock', () => {
  function setupSourceAndTarget(root: string): { srcWd: string; dstWd: string; importedDir: string } {
    const srcWd = newWorkdir(root, 'lock-src');
    v4Step(srcWd, 'raw', root);
    const outFile = join(srcWd, 'axis-1-main', 'step-00-raw', 'outputs', 'result.csv');
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, 'col\n1\n');
    const dstWd = newWorkdir(root, 'lock-dst');
    v4Step(dstWd, 'raw', root);
    return { srcWd, dstWd, importedDir: join(dstWd, 'axis-1-main', 'step-00-raw', 'imported') };
  }

  test('import copies to private staging while the lock is foreign-held, commits only after acquisition', async () => {
    const root = tmp();
    const { srcWd, dstWd, importedDir } = setupSourceAndTarget(root);
    craftLock(dstWd, { pid: process.pid, created_at: new Date().toISOString() });

    const kid = spawnCli(['import', srcWd, 'step-00-raw', '--workdir', dstWd, '--json'], root);
    // Staging must appear while the lock is still foreign — the copy is
    // outside the critical section.
    await waitUntil(() => existsSync(importedDir) && readdirSync(importedDir).some((f) => f.startsWith('.staging-')));
    const staging = readdirSync(importedDir).filter((f) => f.startsWith('.staging-'));
    expect(staging.length).toBe(1);
    await waitUntil(() => {
      try {
        JSON.parse(readFileSync(join(importedDir, staging[0], 'import-manifest.json'), 'utf8'));
        return true;
      } catch {
        return false;
      }
    });
    expect(readLock(dstWd).pid).toBe(process.pid);
    // Settled staging contract (ticket 14): `tree/` mirrors the source-step-
    // relative layout (outputs/result.csv) and a completeness manifest binds
    // the staged bytes — the imported/<src-workdir>/<src-step>/ namespacing
    // is applied at install time by one atomic rename of the whole tree. The
    // staged copy must already be complete while the lock is still foreign.
    expect(readFileSync(join(importedDir, staging[0], 'tree', 'outputs', 'result.csv'), 'utf8')).toBe('col\n1\n');
    const stagedManifest = JSON.parse(readFileSync(join(importedDir, staging[0], 'import-manifest.json'), 'utf8')) as {
      operation: string;
      dest: string;
      files: Array<{ path: string; sha256: string }>;
    };
    expect(stagedManifest.operation).toBe('import');
    expect(stagedManifest.dest).toBe(`axis-1-main/step-00-raw/imported/${basename(srcWd)}/step-00-raw`);
    expect(stagedManifest.files).toEqual([expect.objectContaining({ path: 'outputs/result.csv' })]);
    expect(mainSteps(dstWd).find((s: { id: string }) => s.id === 'step-00-raw').imported_from).toBeUndefined();

    rmSync(join(dstWd, LOCK)); // release — the import now acquires and commits
    const done = await settle(kid);
    expect(done.code).toBe(0);
    expect(JSON.parse(done.stdout)).toMatchObject({ ok: true, committed: true, axis: 'main', step: 'step-00-raw', files: 1 });
    expect(existsSync(join(dstWd, 'axis-1-main', 'step-00-raw', 'imported', basename(srcWd), 'step-00-raw', 'outputs', 'result.csv'))).toBe(true);
    expect(mainSteps(dstWd).find((s: { id: string }) => s.id === 'step-00-raw').imported_from.length).toBe(1);
    expect(readdirSync(importedDir).filter((f) => f.startsWith('.staging-'))).toEqual([]);
    expect(existsSync(join(dstWd, LOCK))).toBe(false);
  }, 30_000);

  test('lock timeout during import leaves staging cleaned and the root untouched', () => {
    const root = tmp();
    const { srcWd, dstWd, importedDir } = setupSourceAndTarget(root);
    craftLock(dstWd, { pid: process.pid });

    const r = runCli(['import', srcWd, 'step-00-raw', '--workdir', dstWd, '--json'], root, { WORKDIR_LOCK_WAIT_MS: '900' });
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stdout).reason).toBe('lock-timeout');
    expect(existsSync(importedDir) ? readdirSync(importedDir) : []).toEqual([]);
    expect(mainSteps(dstWd).find((s: { id: string }) => s.id === 'step-00-raw').imported_from).toBeUndefined();
    rmSync(join(dstWd, LOCK));
  }, 30_000);
});
