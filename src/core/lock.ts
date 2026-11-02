import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostname, uptime } from 'node:os';
import { atomicWrite } from './fsutil.ts';

/**
 * Soft, lease-aware workdir lock (spec §6 — mutation/staging/recovery protocol).
 *
 * One fixed sidecar file per workdir root, acquired atomically: diagnostics
 * are written to a private temp file and hard-linked into place, so exclusive
 * creation and complete metadata land together — the lock path is never
 * visible half-written. It is never an OS-held file lock. The file carries
 * operation, process and lease diagnostics so a contending invocation can
 * decide recovery:
 *
 *  - conclusively dead (pid gone) or rebooted (machine boot identity is newer
 *    than the lock) owners are quarantined atomically and the lock is retried;
 *  - a live owner stays exclusive — lease expiry NEVER authorizes takeover
 *    (a paused writer must not lose ownership);
 *  - unknown ownership (cross-host, unparseable, incomplete) is never guessed:
 *    it requires explicit `workdir recover`.
 *
 * Authority comes from the operation UUID, not the clock: normal release
 * happens in a finally path and unlinks the file only when it still records
 * our own operation UUID.
 */

export const LOCK_FILENAME = 'workdir.lock';
const QUARANTINE_PREFIX = 'workdir.lock.quarantine-';

/** Bounded acquisition wait (spec: at most twenty seconds). */
const DEFAULT_WAIT_MS = 20_000;
/** Initial lease; renewed by a live owner before expiry when necessary. */
const DEFAULT_LEASE_MS = 20_000;
/** Contention poll interval while waiting. */
const POLL_MS = 50;

/** Test instrumentation only: shrink the bounded wait. Default stays 20s. */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export interface LockMetadata {
  /** CLI operation that owns the lock, e.g. `new-step`. */
  operation: string;
  operation_uuid: string;
  /** CLI process holding the lock. */
  pid: number;
  /** Process-start identity (approximate ms epoch from process.uptime). */
  process_start_ms: number;
  hostname: string;
  /** Machine/boot identity where available: approximate boot time (ms epoch). */
  boot_ms: number;
  created_at: string;
  lease_expires_at: string;
}

export type OwnerVerdict = 'alive' | 'dead' | 'rebooted' | 'cross-host' | 'unknown';

/** Domain non-commit outcomes: the operation did not commit (spec exit 3). */
export type NonCommitReason = 'lock-timeout' | 'stale-precondition' | 'source-drift' | 'capture-aborted';
export class NonCommitError extends Error {
  constructor(
    readonly reason: NonCommitReason,
    message: string,
    readonly holder: LockMetadata | null = null,
  ) {
    super(message);
  }
}
export class LockTimeoutError extends NonCommitError {
  constructor(holder: LockMetadata | null) {
    super('lock-timeout', 'not committed — workdir busy', holder);
  }
}
export class StalePreconditionError extends NonCommitError {
  constructor(message: string) {
    super('stale-precondition', message);
  }
}
export class SourceDriftError extends NonCommitError {
  constructor(message: string) {
    super('source-drift', message);
  }
}

export function lockPathFor(workdirDir: string): string {
  return join(workdirDir, LOCK_FILENAME);
}

/** Parse the lock file; null on absence, unparseable or incomplete metadata
 *  (that is exactly the "unknown ownership" case requiring explicit recovery). */
export function readLockMetadata(path: string): LockMetadata | null {
  try {
    const meta = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockMetadata>;
    if (
      typeof meta.operation === 'string'
      && typeof meta.operation_uuid === 'string'
      && typeof meta.pid === 'number'
      && typeof meta.hostname === 'string'
      && typeof meta.created_at === 'string'
      && typeof meta.lease_expires_at === 'string'
    ) return meta as LockMetadata;
    return null;
  } catch {
    return null;
  }
}

/** Approximate boot time of this machine (ms epoch) — the boot identity used
 *  to detect a rebooted lock owner. */
function bootTimeMs(): number {
  return Date.now() - uptime() * 1000;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'; // exists, owned by someone else
  }
}

/**
 * Decide recovery for a lock holder. Cross-host and unknown are never judged
 * from here (explicit `workdir recover` territory). A rebooted owner is
 * conclusively dead even when the pid coincidentally belongs to a live
 * process. Lease expiry deliberately plays no part: expiry triggers these
 * recovery checks but never authorizes takeover by itself.
 *
 * Known limit (documented evidence, not hidden): on Windows a within-boot pid
 * reuse reads as `alive` — the safe direction (wait / explicit recover), since
 * no documented cheap API yields another process's start time.
 */
export function classifyOwner(meta: LockMetadata | null): OwnerVerdict {
  if (meta === null) return 'unknown';
  if (meta.hostname !== hostname()) return 'cross-host';
  const created = Date.parse(meta.created_at);
  if (Number.isFinite(created) && bootTimeMs() > created) return 'rebooted';
  if (!pidAlive(meta.pid)) return 'dead';
  return 'alive';
}

/** Atomically set a lock file aside (same-directory rename), preserving the
 *  original bytes as recovery evidence. Quarantine files are never reused or
 *  cleaned up by age — there is no automatic cleanup.
 *
 *  Operation identity is rechecked immediately before the rename (spec §6:
 *  "a live owner remains exclusive"): `meta` is the classification snapshot,
 *  and a concurrent contender may already have quarantined that dead lock and
 *  acquired its own replacement between the classification and this call.
 *  Renaming by pathname alone would quarantine the replacement and let two
 *  contenders enter critical sections. When the file no longer records the
 *  classified operation UUID, nothing is renamed and null is returned — the
 *  caller re-examines the (new) current holder. On success the deterministic
 *  evidence path is returned (`workdir.lock.quarantine-<holder uuid>`, with a
 *  `-<n>` suffix only when that exact name was already taken). */
export function quarantineLock(lockPath: string, meta: LockMetadata | null): string | null {
  const expected = meta?.operation_uuid ?? null;
  const current = readLockMetadata(lockPath);
  if ((current?.operation_uuid ?? null) !== expected) return null;
  const evidence = expected ?? randomUUID();
  let target = join(dirname(lockPath), QUARANTINE_PREFIX + evidence);
  for (let i = 2; existsSync(target); i++) target = `${target}-${i}`;
  renameSync(lockPath, target);
  return target;
}

export interface WorkdirLock {
  readonly operation_uuid: string;
  readonly path: string;
  /** Extend the lease before expiry; a no-op once ownership is lost. Best-effort:
   *  authority comes from the uuid-guarded release, never from the clock. */
  renewIfNeeded(): void;
  /** Finally-path release: unlink only when the file still records OUR uuid. */
  release(): void;
}

/**
 * Acquire the fixed exclusive-create lock, waiting at most WORKDIR_LOCK_WAIT_MS
 * (default 20s). Throws LockTimeoutError (→ structured not-committed, exit 3)
 * when the workdir stays busy.
 */
export function acquireWorkdirLock(workdirDir: string, operation: string): WorkdirLock {
  const lockPath = lockPathFor(workdirDir);
  const operation_uuid = randomUUID();
  // Bounded acquisition: at most twenty seconds by default.
  const deadline = Date.now() + envInt('WORKDIR_LOCK_WAIT_MS', DEFAULT_WAIT_MS);
  for (;;) {
    // Publish the lock with its complete metadata in one step: write the
    // diagnostics to a private temp file, then hard-link it into place. The
    // link is the exclusive-create primitive (fails with EEXIST when the lock
    // exists), so the lock path never becomes visible without its full
    // content — concurrent metadata readers can never see a half-written
    // file. Hard links require a local same-directory filesystem (NTFS/ext4).
    const now = Date.now();
    const lease = envInt('WORKDIR_LOCK_LEASE_MS', DEFAULT_LEASE_MS);
    const meta: LockMetadata = {
      operation,
      operation_uuid,
      pid: process.pid,
      process_start_ms: now - process.uptime() * 1000,
      hostname: hostname(),
      boot_ms: bootTimeMs(),
      created_at: new Date(now).toISOString(),
      lease_expires_at: new Date(now + lease).toISOString(),
    };
    const staging = join(dirname(lockPath), `.${LOCK_FILENAME}-${operation_uuid}.tmp`);
    writeFileSync(staging, JSON.stringify(meta, null, 2));
    let acquired = false;
    try {
      linkSync(staging, lockPath);
      acquired = true;
    } catch (e) {
      unlinkSync(staging);
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; // platform failure — untouched
    }
    if (acquired) {
      unlinkSync(staging);
      return {
        operation_uuid,
        path: lockPath,
        renewIfNeeded: () => renewLease(lockPath, operation_uuid),
        release: () => releaseLock(lockPath, operation_uuid),
      };
    }
    // Held: examine the holder. Dead/rebooted → quarantine + immediate retry.
    // The quarantine rechecks operation identity: when a concurrent contender
    // recovered the dead lock first, nothing is renamed and we re-examine the
    // (now live) replacement holder instead of stealing its lock.
    const holder = readLockMetadata(lockPath);
    const verdict = classifyOwner(holder);
    if (verdict === 'dead' || verdict === 'rebooted') {
      try {
        quarantineLock(lockPath, holder);
      } catch {
        // quarantine lost a rename race — treat as still busy and re-examine
      }
      continue;
    }
    if (Date.now() >= deadline) throw new LockTimeoutError(holder);
    Bun.sleepSync(POLL_MS);
  }
}

function renewLease(lockPath: string, operation_uuid: string): void {
  try {
    const meta = readLockMetadata(lockPath);
    if (meta?.operation_uuid !== operation_uuid) return; // lost ownership — never touch
    const lease = envInt('WORKDIR_LOCK_LEASE_MS', DEFAULT_LEASE_MS);
    const remaining = Date.parse(meta.lease_expires_at) - Date.now();
    if (remaining > lease / 4) return; // plenty left; renewal is only "when necessary"
    meta.lease_expires_at = new Date(Date.now() + lease).toISOString();
    atomicWrite(lockPath, JSON.stringify(meta, null, 2));
  } catch {
    // best-effort: a failed renewal must never break the owner's commit
  }
}

function releaseLock(lockPath: string, operation_uuid: string): void {
  try {
    const meta = readLockMetadata(lockPath);
    if (meta?.operation_uuid !== operation_uuid) return; // quarantined/replaced — never remove another invocation's lock
    unlinkSync(lockPath);
  } catch {
    // already gone or momentarily held; a stray is auto-recovered later (dead pid)
  }
}

/**
 * Run `fn` inside the workdir lock: acquire (bounded), optionally hold-and-renew
 * (test instrumentation), then release in a finally path — uuid-guarded, so one
 * invocation can never release another's ownership. `fn` receives the lock
 * (mutation output reports its operation UUID only after commit). Never nest:
 * the acquire self-blocks (EEXIST on our own file reads as a live foreign owner).
 */
export function withWorkdirLock<T>(workdirDir: string, operation: string, fn: (lock: WorkdirLock) => T): T {
  const lock = acquireWorkdirLock(workdirDir, operation);
  try {
    // WORKDIR_LOCK_HOLD_MS is test instrumentation: a long critical-section
    // simulation during which a live owner renews before expiry.
    const until = Date.now() + envInt('WORKDIR_LOCK_HOLD_MS', 0);
    for (;;) {
      const now = Date.now();
      if (now >= until) break;
      lock.renewIfNeeded();
      // Scheduler delay between the check above and now can overshoot `until`;
      // never sleep a negative amount.
      const remaining = until - Date.now();
      if (remaining <= 0) break;
      Bun.sleepSync(Math.min(POLL_MS, remaining));
    }
    return fn(lock);
  } finally {
    lock.release();
  }
}
