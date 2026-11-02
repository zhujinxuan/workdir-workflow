import { describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { acquireWorkdirLock, classifyOwner, quarantineLock, readLockMetadata, type LockMetadata } from '../src/core/lock.ts';

// Portable filesystem-primitive conformance suite (ticket 11, spec §6 and the
// testing decisions). The protocol's crash-consistency claims rest on exactly
// three primitive behaviors, demonstrated here with real concurrent processes
// and real process death — no mocks, no simulated failures:
//
//   1. one-winner exclusive creation (the exclusive-create lock primitive),
//   2. failure-atomic root replacement / final-path installation (write to a
//      private name, then one same-directory rename),
//   3. safe stale-lock quarantine (rename aside, evidence bytes preserved).
//
// The suite is portable: it uses only node:fs + child processes, so each
// supported Windows/macOS/Linux filesystem/runtime target qualifies by
// running `bun test tests/conformance.test.ts` on it. A platform claims crash
// consistency only after this suite has PASSED there and the result is
// recorded in docs/qualification/platform-conformance.md. Unrecorded or
// failed targets make no claim, and network/shared filesystems are unsupported
// until separately validated for equivalent guarantees (spec §6).

const DEAD_PAYLOAD = 'old-root-state\n';
const NEW_PAYLOAD = 'x'.repeat(256 * 1024) + '\n'; // large enough that a torn write would be visible

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-conformance-'));
}

const sha = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');

interface ChildRun { code: number | null }

/** Run one child process to completion. The script body runs under the same
 *  runtime as the suite (`bun -e`) — the protocol's own runtime. */
function runChild(script: string, env: Record<string, string>): ChildRun {
  const r = spawnSync('bun', ['-e', script], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
  return { code: r.status };
}

/** Spawn N children at once and wait for all exits — genuine simultaneity,
 *  which is what exclusive creation must survive. */
async function runConcurrently(script: string, envs: Array<Record<string, string>>): Promise<ChildRun[]> {
  const children: ChildProcess[] = envs.map((env) =>
    spawn('bun', ['-e', script], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] }));
  const settles = children.map((c) => {
    const { promise, resolve } = Promise.withResolvers<ChildRun>();
    c.on('exit', (code) => resolve({ code }));
    return promise;
  });
  return Promise.all(settles);
}

// The exact exclusive-create primitive of the lock protocol: write complete
// diagnostics to a private staging file, then hard-link it into place. The
// link is the create-or-fail step; EEXIST means another owner won.
const LINK_RACE_SCRIPT = `
const { writeFileSync, unlinkSync } = require('node:fs');
const staging = process.env.STAGING;
const target = process.env.TARGET;
writeFileSync(staging, process.env.PAYLOAD);
try {
  require('node:fs').linkSync(staging, target);
  process.exit(0); // this invocation is the one winner
} catch (e) {
  unlinkSync(staging);
  process.exit(e.code === 'EEXIST' ? 1 : 2);
}
`;

// The 'wx' exclusive-create flag — the documented node:fs alternative
// (O_EXCL on POSIX, CREATE_NEW semantics on Windows).
const WX_RACE_SCRIPT = `
const { openSync, closeSync } = require('node:fs');
const target = process.env.TARGET;
try {
  const fd = openSync(target, 'wx');
  require('node:fs').writeSync(fd, process.env.PAYLOAD);
  closeSync(fd);
  process.exit(0);
} catch (e) {
  process.exit(e.code === 'EEXIST' ? 1 : 2);
}
`;

// Failure-atomic root replacement: write the complete new root to a private
// name, then rename over the authoritative path. Controlled death points
// bracket the rename exactly where a real crash would land.
const REPLACE_SCRIPT = `
const { writeFileSync, renameSync } = require('node:fs');
const dir = process.env.DIR;
const tmp = dir + '/.replacetmp-' + process.env.TAG;
writeFileSync(tmp, process.env.PAYLOAD);
if (process.env.CRASH === 'before') process.exit(90);
renameSync(tmp, dir + '/root');
if (process.env.CRASH === 'after') process.exit(90);
process.exit(0);
`;

// Failure-atomic final-path installation: stage a complete tree privately,
// then one same-directory rename to the final path. (\\n in this template
// literal is deliberate — the child source must see the escape sequence.)
const INSTALL_SCRIPT = `
const { writeFileSync, mkdirSync, renameSync } = require('node:fs');
const root = process.env.ROOT;
mkdirSync(root + '/.staging-x/members', { recursive: true });
writeFileSync(root + '/.staging-x/members/a.csv', 'AAA\\n');
writeFileSync(root + '/.staging-x/members/b.csv', 'BBB\\n');
writeFileSync(root + '/.staging-x/manifest.json', '{"version":1}\\n');
if (process.env.CRASH === 'before') process.exit(90);
renameSync(root + '/.staging-x', root + '/r1-sha256-x');
if (process.env.CRASH === 'after') process.exit(90);
process.exit(0);
`;

/** pid of a process that has conclusively exited — provably dead. */
function deadPid(): number {
  const r = spawnSync('bun', ['-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0 || typeof r.pid !== 'number') throw new Error('could not spawn a short-lived process');
  return r.pid;
}

/** A complete, parseable LockMetadata record for a simulated owner. */
function lockMetadata(overrides: Partial<LockMetadata> = {}, uuid = randomUUID()): LockMetadata {
  const now = new Date().toISOString();
  return {
    operation: 'conformance',
    operation_uuid: uuid,
    pid: process.pid,
    process_start_ms: Date.now(),
    hostname: hostname(),
    boot_ms: 0,
    created_at: now,
    lease_expires_at: now,
    ...overrides,
  };
}

describe('conformance environment', () => {
  test('records the platform/runtime/filesystem target this suite qualifies', () => {
    const record = {
      platform: process.platform,
      arch: process.arch,
      runtime: `bun ${Bun.version}`,
      filesystem: 'local volume under the OS temp directory',
      // Windows volumes under the system drive are NTFS; macOS APFS/HFS+ and
      // Linux ext4/xfs/btrfs qualify per recorded run. Network/shared mounts
      // never qualify through this suite.
    };
    // The qualification record quotes this line verbatim as the run evidence.
    console.log('conformance-environment:', JSON.stringify(record));
    expect(['win32', 'darwin', 'linux']).toContain(process.platform);
    expect(existsSync(tmpdir())).toBe(true);
  });
});

describe('primitive 1: one-winner exclusive creation', () => {
  test('eight simultaneous link contenders admit exactly one winner', async () => {
    const dir = tmp();
    const target = join(dir, 'workdir.lock');
    const envs = Array.from({ length: 8 }, (_, i) => ({
      STAGING: join(dir, `.staging-${i}`),
      TARGET: target,
      PAYLOAD: `owner-${i}\n`,
    }));
    const results = await runConcurrently(LINK_RACE_SCRIPT, envs);
    const winners = results.filter((r) => r.code === 0);
    const losers = results.filter((r) => r.code === 1);
    expect(winners).toHaveLength(1); // exactly one owner — never zero, never two
    expect(losers).toHaveLength(7);
    expect(results.every((r) => r.code !== null && r.code <= 1)).toBe(true); // no platform failures

    // The lock bytes are the winner's complete diagnostics, written before the
    // link — the lock path never becomes visible half-written.
    const winnerPayload = readFileSync(target, 'utf8');
    expect(winnerPayload).toMatch(/^owner-\d+\n$/);
    expect(readFileSync(join(dir, '.staging-' + winnerPayload.slice(6, 7)), 'utf8')).toBe(winnerPayload);
  }, 60_000);

  test("eight simultaneous 'wx' (O_EXCL/CREATE_NEW) contenders admit exactly one winner", async () => {
    const dir = tmp();
    const target = join(dir, 'exclusive.file');
    const envs = Array.from({ length: 8 }, (_, i) => ({
      TARGET: target,
      PAYLOAD: `winner-${i}\n`,
    }));
    const results = await runConcurrently(WX_RACE_SCRIPT, envs);
    expect(results.filter((r) => r.code === 0)).toHaveLength(1);
    expect(results.filter((r) => r.code === 1)).toHaveLength(7);
    expect(readFileSync(target, 'utf8')).toMatch(/^winner-\d+\n$/);
  }, 60_000);
});

describe('primitive 2: failure-atomic root replacement and installation', () => {
  test('death before the rename leaves the old root complete and untouched', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'root'), DEAD_PAYLOAD);
    const r = runChild(REPLACE_SCRIPT, { DIR: dir, TAG: 'a', PAYLOAD: NEW_PAYLOAD, CRASH: 'before' });
    expect(r.code).toBe(90);
    expect(readFileSync(join(dir, 'root'), 'utf8')).toBe(DEAD_PAYLOAD);
    expect(existsSync(join(dir, '.replacetmp-a'))).toBe(true); // private temp may remain
    expect(existsSync(join(dir, '.staging-x'))).toBe(false);
  });

  test('death after the rename leaves the new root complete — never torn', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'root'), DEAD_PAYLOAD);
    const r = runChild(REPLACE_SCRIPT, { DIR: dir, TAG: 'b', PAYLOAD: NEW_PAYLOAD, CRASH: 'after' });
    expect(r.code).toBe(90);
    const bytes = readFileSync(join(dir, 'root'));
    expect(sha(bytes)).toBe(sha(Buffer.from(NEW_PAYLOAD, 'utf8')));
    expect(existsSync(join(dir, '.replacetmp-b'))).toBe(false); // the rename consumed it
  });

  test('a completed rename over an existing root swaps the whole content atomically', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'root'), DEAD_PAYLOAD);
    const r = runChild(REPLACE_SCRIPT, { DIR: dir, TAG: 'c', PAYLOAD: NEW_PAYLOAD, CRASH: 'never' });
    expect(r.code).toBe(0);
    expect(sha(readFileSync(join(dir, 'root')))).toBe(sha(Buffer.from(NEW_PAYLOAD, 'utf8')));
  });

  test('interrupted directory installation yields an absent or complete final path', () => {
    // Death before the rename: the final path never exists — consumers observe
    // registry-last visibility (nothing installed, nothing registered).
    const before = tmp();
    expect(runChild(INSTALL_SCRIPT, { ROOT: before, CRASH: 'before' }).code).toBe(90);
    expect(existsSync(join(before, 'r1-sha256-x'))).toBe(false);
    expect(readFileSync(join(before, '.staging-x', 'members', 'a.csv'), 'utf8')).toBe('AAA\n');

    // Death after the rename: the final path holds the complete tree — every
    // byte a consumer could ever read is either all of it or none of it.
    const after = tmp();
    expect(runChild(INSTALL_SCRIPT, { ROOT: after, CRASH: 'after' }).code).toBe(90);
    expect(existsSync(join(after, '.staging-x'))).toBe(false);
    expect(readFileSync(join(after, 'r1-sha256-x', 'members', 'a.csv'), 'utf8')).toBe('AAA\n');
    expect(readFileSync(join(after, 'r1-sha256-x', 'members', 'b.csv'), 'utf8')).toBe('BBB\n');
    expect(readFileSync(join(after, 'r1-sha256-x', 'manifest.json'), 'utf8')).toBe('{"version":1}\n');
  });
});

describe('primitive 3: safe stale-lock quarantine', () => {
  test('quarantine preserves the evidence bytes, clears the path and never reuses names', () => {
    const dir = tmp();
    const lockPath = join(dir, 'workdir.lock');
    const evidenceUuid = randomUUID();
    const meta = lockMetadata({ pid: deadPid() }, evidenceUuid);
    const bytes = JSON.stringify(meta, null, 2);
    writeFileSync(lockPath, bytes);
    expect(readLockMetadata(lockPath)).not.toBeNull();

    expect(quarantineLock(lockPath, meta)).toBe(join(dir, `workdir.lock.quarantine-${evidenceUuid}`));
    expect(existsSync(lockPath)).toBe(false); // the lock path is free again
    const first = join(dir, `workdir.lock.quarantine-${evidenceUuid}`);
    expect(readFileSync(first, 'utf8')).toBe(bytes); // evidence preserved verbatim

    // A second dead owner with the SAME evidence uuid cannot overwrite the
    // first quarantine — names are never reused or cleaned up.
    const meta2 = lockMetadata({ pid: deadPid() }, evidenceUuid);
    writeFileSync(lockPath, JSON.stringify(meta2, null, 2));
    expect(quarantineLock(lockPath, meta2)).toBe(`${first}-2`);
    expect(readFileSync(first, 'utf8')).toBe(bytes);
    expect(existsSync(lockPath)).toBe(false);
    expect(readFileSync(`${first}-2`, 'utf8')).toBe(JSON.stringify(meta2, null, 2));
  });

  test('quarantine rechecks operation identity: a replaced lock is never stolen', () => {
    // The two-contender race (ticket 14): both contenders classify the same
    // dead lock; one quarantines it and ACQUIRES ITS OWN REPLACEMENT. The
    // second contender's quarantine must refuse — renaming by pathname alone
    // would steal the live replacement and put two writers in the critical
    // section.
    const dir = tmp();
    const lockPath = join(dir, 'workdir.lock');
    const dead = lockMetadata({ pid: deadPid() });
    writeFileSync(lockPath, JSON.stringify(dead, null, 2));
    // The replacement carries a live pid (this process) and its own uuid.
    const replacement = lockMetadata({ pid: process.pid });
    writeFileSync(lockPath, JSON.stringify(replacement, null, 2));

    expect(quarantineLock(lockPath, dead)).toBeNull(); // identity mismatch → refuse
    expect(existsSync(lockPath)).toBe(true); // the replacement is untouched
    expect(readLockMetadata(lockPath)?.operation_uuid).toBe(replacement.operation_uuid);
    expect(readdirSync(dir).filter((f) => f.startsWith('workdir.lock.quarantine-'))).toEqual([]);

    // Classifying fresh against the CURRENT bytes correctly identifies the
    // live replacement — the acquire loop then waits instead of recovering.
    expect(classifyOwner(readLockMetadata(lockPath))).toBe('alive');
    expect(quarantineLock(lockPath, replacement)).toBe(join(dir, `workdir.lock.quarantine-${replacement.operation_uuid}`));
    expect(existsSync(lockPath)).toBe(false);
  });

  test('rename-based quarantine is atomic: the lock path is never observable in both places', () => {
    const dir = tmp();
    const lockPath = join(dir, 'workdir.lock');
    const meta = lockMetadata({ pid: deadPid() });
    writeFileSync(lockPath, JSON.stringify(meta, null, 2));
    // One same-directory rename: after it, the source is gone and the target
    // carries the complete bytes (no copy window, no partial evidence).
    const target = quarantineLock(lockPath, meta)!;
    expect(existsSync(lockPath)).toBe(false);
    expect(target).toContain('workdir.lock.quarantine-');
    expect(readLockMetadata(target)).not.toBeNull();
    rmSync(target); // fixture cleanup only — quarantine files are never auto-cleaned
  });
});

describe('stale-lock recovery wiring (protocol-level)', () => {
  test('the acquisition path quarantines a conclusively dead owner and acquires', () => {
    // End-to-end primitive wiring: a planted dead-owner lock is quarantined by
    // the normal acquire loop, never by timed takeover.
    const dir = tmp();
    const lockPath = join(dir, 'workdir.lock');
    const meta = lockMetadata({ pid: deadPid(), created_at: new Date(Date.now() - 60_000).toISOString() });
    writeFileSync(lockPath, JSON.stringify(meta, null, 2));
    const lock = acquireWorkdirLock(dir, 'conformance-acquire');
    expect(existsSync(lockPath)).toBe(true); // our lock is in place
    expect(readLockMetadata(lockPath)?.operation_uuid).toBe(lock.operation_uuid);
    const quarantines = readdirSync(dir).filter((n) => n.startsWith('workdir.lock.quarantine-'));
    expect(quarantines).toHaveLength(1); // the stale owner was set aside atomically
    lock.release();
    expect(existsSync(lockPath)).toBe(false);
  });
});
