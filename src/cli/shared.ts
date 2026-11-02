/**
 * Shared CLI plumbing (spec §8): workdir resolution, archive-root gates,
 * option parsing helpers and the one output/exit contract — human output by
 * default, exactly one stable JSON document under `--json`, and the shared
 * exit codes:
 *
 *   0  committed / successful read / no scope-blocking finding
 *   1  doctor / managed-gate / verification blocker (no commit)
 *   2  usage, selection or validation refusal
 *   3  lock timeout, source drift or stale-precondition non-commit
 *   4  filesystem/platform failure, corrupt workflow state, internal error
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Command, CommanderError } from 'commander';
import { isUnderArchiveRoot, type WorkdirConfig } from '../core/config.ts';
import { UsageRefusedError } from '../core/contract.ts';
import { NonCommitError, type LockMetadata } from '../core/lock.ts';
import { ConvertRefusedError } from '../core/convert.ts';
import { CorruptStateError, type DiagnosisScope } from '../core/doctor.ts';
import { DAG_FILENAME } from '../core/schema.ts';

/** Options collected by Commander for a command (long names, camelCased). */
export type Opts = Record<string, string | boolean | undefined>;

/** Walk up from `from` until a directory containing workdir-dag.yaml is found.
 *  Missing root is a selection refusal (spec exit 2) for every command. */
export function findWorkdirUp(from: string): string {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, DAG_FILENAME))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new UsageRefusedError(`no workdir-dag.yaml found at or above ${from}`);
    dir = parent;
  }
}

/** Resolve the workdir target: explicit --workdir path wins, else walk up from cwd. */
export function resolveWorkdir(opts: Opts): string {
  return typeof opts.workdir === 'string' ? resolve(opts.workdir) : findWorkdirUp(process.cwd());
}

/** The archive-root refusal text shared by both contract surfaces. */
function archiveGateMessage(workdirDir: string, root: string): string {
  return `refusing to mutate: ${workdirDir} is inside archive root ${root} — pass --branch-coupled to override`;
}

/** Archive-root gate for the retained old-writer/convert surface: a plain
 *  refusal (exit 1) — the permanent legacy-island contract, unchanged from the
 *  pre-v4 behavior. */
export function guardArchiveRoot(cfg: WorkdirConfig, opts: Opts, workdirDir: string): void {
  const root = isUnderArchiveRoot(cfg, workdirDir);
  if (root !== undefined && opts.branchCoupled !== true) {
    throw new Error(archiveGateMessage(workdirDir, root));
  }
}

/** Archive-root gate for v4-surface commands: a spec-exit-2 validation refusal. */
export function guardArchiveRootV4(cfg: WorkdirConfig, opts: Opts, workdirDir: string): void {
  const root = isUnderArchiveRoot(cfg, workdirDir);
  if (root !== undefined && opts.branchCoupled !== true) {
    throw new UsageRefusedError(archiveGateMessage(workdirDir, root));
  }
}

/** Semicolon-separated list option → string[] ('a;b' → ['a','b']). */
export function splitList(v: string | boolean | undefined): string[] | undefined {
  return typeof v === 'string' ? v.split(';').filter(Boolean) : undefined;
}

// --- shared output/exit contract -------------------------------------------

/** Emit a v4 result: one stable JSON document under --json, human lines otherwise. */
export function emitV4(doc: Record<string, unknown>, human: string[], json: boolean): void {
  console.log(json ? JSON.stringify(doc, null, 2) : human.join('\n'));
}

/** v4 failure path: contract JSON under --json (stdout), one human error line
 *  on stderr otherwise, and the shared exit code. Sets exitCode, never throws. */
export function failV4(e: unknown, json: boolean): void {
  const emitFailure = (doc: Record<string, unknown>, code: number) => {
    if (json) console.log(JSON.stringify(doc, null, 2));
    else process.stderr.write(`error: ${String(doc.error)}\n`);
    process.exitCode = code;
  };
  if (e instanceof UsageRefusedError || e instanceof ConvertRefusedError) {
    emitFailure({ ok: false, committed: false, reason: 'refused', error: e.message }, 2);
    return;
  }
  if (e instanceof NonCommitError) {
    emitFailure({
      ok: false,
      committed: false,
      reason: e.reason,
      error: e.message,
      ...(e.holder !== null ? { holder: holderSummary(e.holder) } : {}),
    }, 3);
    return;
  }
  if (e instanceof CorruptStateError) {
    // Unreadable/corrupt workflow state: a platform-class exit 4 (spec §8),
    // never a domain finding — diagnosis cannot trust state it cannot parse.
    emitFailure({ ok: false, committed: false, reason: 'corrupt-state', error: e.message }, 4);
    return;
  }
  emitFailure({ ok: false, committed: false, reason: 'error', error: (e as Error).message }, 4);
}

/** Commander parse/usage errors adapted to the contract: help renders with exit 0,
 *  every other parse refusal is a spec-exit-2 validation refusal. Commander's own
 *  `error:` line was dropped by configureOutput, so this owns failure output. */
export function handleParseError(e: CommanderError): void {
  if (e.code === 'commander.help' || e.code === 'commander.helpDisplayed' || e.code === 'commander.version') {
    process.exitCode = 0; // help text already rendered by Commander
    return;
  }
  const message = e.message.replace(/^error: /, '');
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: false, committed: false, reason: 'refused', error: message }, null, 2));
  } else {
    process.stderr.write(`error: ${message}\n`);
  }
  process.exitCode = 2;
}

/** Consumer-safe lock-holder diagnostics: operation/process/lease facts only. */
export function holderSummary(meta: LockMetadata | null) {
  if (meta === null) return null;
  return {
    operation: meta.operation,
    pid: meta.pid,
    hostname: meta.hostname,
    created_at: meta.created_at,
    lease_expires_at: meta.lease_expires_at,
  };
}

/** Shared scope selection for the read-only `status`/`doctor` forms (ticket
 *  09, spec §8): root by default, `--axis` for one axis closure, `--axis`
 *  plus `--result` for one selected result (the ticket-09 selected-result
 *  surface), `--delivery-target` for one named delivery target. The forms are
 *  mutually exclusive. A bare `--result` refuses. */
export function diagnosisScopeOf(opts: Opts): DiagnosisScope {
  const axis = typeof opts.axis === 'string' ? opts.axis : undefined;
  const result = typeof opts.result === 'string' ? opts.result : undefined;
  const target = typeof opts.deliveryTarget === 'string' ? opts.deliveryTarget : undefined;
  if (target !== undefined) {
    if (axis !== undefined || result !== undefined) {
      throw new UsageRefusedError(
        '--delivery-target cannot be combined with --axis/--result — a target scopes its own closure',
      );
    }
    return { kind: 'delivery-target', target };
  }
  if (result !== undefined && axis === undefined) {
    throw new UsageRefusedError('--result requires --axis — results are scoped within one axis');
  }
  if (axis !== undefined) {
    return result !== undefined ? { kind: 'result', axis, result } : { kind: 'axis', axis };
  }
  return { kind: 'root' };
}

// --- Commander option scaffolding ------------------------------------------

/** Options shared by workdir-targeted commands: --workdir plus the machine
 *  document flag (legacy commands always emit JSON, so --json is a no-op there). */
export function withTarget(c: Command): Command {
  return c
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)')
    .option('--json', 'emit one stable JSON document instead of human output');
}

/** Mutation commands additionally honor the archive-root override. */
export function withArchiveOverride(c: Command): Command {
  return c.option('--branch-coupled', 'allow mutating a workdir inside an archive root');
}
