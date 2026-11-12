/**
 * `workdir convert`, `workdir recover` and `workdir import` (tickets 02/11/13
 * plus ticket 14's v4-only recovery contract): the only migration entry
 * point, explicit orphan recovery and hard-copy imports — beside
 * src/core/convert.ts, src/core/recover.ts and src/core/import.ts.
 *
 * Recover is v4-only (ADR-0008): a legacy root refuses with the conversion
 * instruction, and conversion journals are never read or listed here.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Command } from 'commander';
import type { WorkdirConfig } from '../core/config.ts';
import { LOCK_FILENAME, classifyOwner, quarantineLock, readLockMetadata } from '../core/lock.ts';
import { convertWorkdir } from '../core/convert.ts';
import { discardOrphanV4, inventoryOrphansV4, resumeOrphanV4 } from '../core/recover.ts';
import { peekIsV4 } from '../core/parse-v4.ts';
import { DAG_FILENAME } from '../core/schema.ts';
import { refuseLegacyRoot } from '../core/refusals.ts';
import { UsageRefusedError } from '../core/contract.ts';
import { runImport } from '../core/import.ts';
import {
  emitV4,
  failV4,
  guardArchiveRoot,
  guardArchiveRootV4,
  holderSummary,
  resolveWorkdir,
  splitList,
  withArchiveOverride,
  withTarget,
  type Opts,
} from './shared.ts';

export function registerMaintenanceCommands(program: Command, cfg: WorkdirConfig): void {
  // -- import: hard-copy cross-workdir data with provenance -------------------

  withArchiveOverride(withTarget(program
    .command('import <src-workdir> <src-step>')
    .description('hard copy cross-workdir data into a v4 root with provenance edges (inputs never modified;'
      + ' a legacy target root refuses with the conversion instruction). The source step is a'
      + ' source-root-relative directory path, or a bare step id resolved through a v4 source\'s'
      + ' registered paths. The complete tree stages privately and installs with one atomic move —'
      + ' an interruption leaves a recoverable staging/final-path orphan, never partial bytes')
    .option('--into <step>', 'target step (canonical AXIS/STEP, or a globally unique bare step id)')
    .option('--paths <items>', 'semicolon-separated source-step-relative paths (default: outputs)')
    .option('--note <text>', 'annotate every provenance edge written')))
    .action(async (srcArg: string, srcStep: string, opts: Opts) => {
      const json = opts.json === true;
      // Guards sit outside the action try (same pre-action channel as the v4
      // metadata commands): the refusal reaches the entrypoint catch and
      // emits its JSON document on stdout regardless of --json.
      const target = resolveWorkdir(opts);
      guardArchiveRootV4(cfg, opts, target);
      try {
        const res = await runImport(cfg, srcArg, srcStep, target, {
          into: typeof opts.into === 'string' ? opts.into : undefined,
          paths: splitList(opts.paths),
          note: typeof opts.note === 'string' ? opts.note : undefined,
        });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(target),
          source: res.source,
          sourceStep: res.sourceStep,
          axis: res.axis,
          step: res.step,
          path: res.path,
          files: res.files.length,
        }, [
          `imported: ${res.files.length} file${res.files.length === 1 ? '' : 's'} from ${res.source}/${res.sourceStep}`,
          `step: ${res.axis}/${res.step}`,
          `path: ${res.path}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  // -- convert: the only migration entry point (spec §8) ----------------------

  withArchiveOverride(withTarget(program
    .command('convert')
    .description('one-time journaled conversion of a legacy/v2/v3 root to deterministic v4'
      + ' (the candidate is validated as v4 before anything is committed)')
    .option('--axis <id>', 'assign legacy steps to this axis without moving their directories (default: main)')
    .option('--axis-purpose <text>', 'purpose of the selected axis (required for a named axis)')))
    .action(async (opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        // The retained legacy-island archive gate: a plain refusal (exit 1),
        // unchanged from the pre-v4 contract.
        try {
          guardArchiveRoot(cfg, opts, workdirDir);
        } catch (gateError) {
          const message = (gateError as Error).message;
          if (json) console.log(JSON.stringify({ ok: false, committed: false, reason: 'refused', error: message }, null, 2));
          else process.stderr.write(`error: ${message}\n`);
          process.exitCode = 1;
          return;
        }
        const res = convertWorkdir(workdirDir, {
          axis: typeof opts.axis === 'string' ? opts.axis : undefined,
          axisPurpose: typeof opts.axisPurpose === 'string' ? opts.axisPurpose : undefined,
        });
        emitV4({ ...res }, [
          `${res.action}: ${res.workdir} (${res.axis} axis, ${res.steps} step(s) on ${res.axis})`,
          `source sha256: ${res.source_sha256}`,
          `output sha256: ${res.output_sha256}`,
          `journal: ${res.journal}/`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  // -- recover: v4-only lock recovery and explicit orphan resume/discard ------

  // `recover` carries both its own action (lock quarantine) and the orphan
  // subcommands. Its --workdir/--json are declared on parent and children
  // alike, so positional options must be enabled: options after the
  // subcommand belong to the subcommand, never to the parent's parsing.
  const recover = withTarget(program
    .command('recover')
    .enablePositionalOptions()
    .description('quarantine the workdir lock of a dead, rebooted, cross-host or unknown owner;'
      + ' `recover orphans` inventories consumer-invisible unregistered operation artifacts,'
      + ' `recover resume <path>` completes one after full byte/precondition revalidation,'
      + ' `recover discard <path>` removes one explicitly (spec §6 — registered state is never'
      + ' modified, nothing is age-based, doctor never repairs)'));
  recover.action(async (opts: Opts) => {
    const json = opts.json === true;
    try {
      const workdirDir = resolveWorkdir(opts);
      const dagPath = join(workdirDir, DAG_FILENAME);
      if (!existsSync(dagPath)) {
        throw new UsageRefusedError(`no workdir-dag.yaml found in ${workdirDir}`);
      }
      // v4-only steady state (ADR-0008): recovery refuses legacy roots with
      // the conversion instruction — the old-writer island auto-recovers its
      // own dead locks during acquisition, so explicit recovery never needs to
      // cross the format boundary.
      if (!peekIsV4(readFileSync(dagPath, 'utf8'))) refuseLegacyRoot(workdirDir);
      const lockPath = join(workdirDir, LOCK_FILENAME);
      // Quarantine rechecks operation identity (ticket 14): a concurrent
      // contender may recover the same dead lock between classification and
      // rename — when the file no longer records the classified owner, the
      // quarantine refuses and we re-examine the (new) current holder instead
      // of stealing a live lock.
      for (let attempt = 0; attempt < 5; attempt++) {
        if (!existsSync(lockPath)) {
          emitV4({ ok: true, workdir: basename(workdirDir), recovered: false, reason: 'no-lock' }, [
            `no ${LOCK_FILENAME} in ${basename(workdirDir)} — nothing to recover`,
          ], json);
          return;
        }
        const meta = readLockMetadata(lockPath);
        const verdict = classifyOwner(meta);
        if (verdict === 'alive') {
          // Never evict a live owner — exclusivity is the whole contract.
          const doc = {
            ok: false,
            workdir: basename(workdirDir),
            recovered: false,
            reason: 'owner-alive',
            holder: holderSummary(meta),
            hint: 'owner process is live — the workdir stays exclusively theirs; if this is pid reuse on a host that has not rebooted, remove workdir.lock manually',
          };
          if (json) console.log(JSON.stringify(doc, null, 2));
          else process.stderr.write(`error: the lock owner is live (pid ${meta?.pid}) — the workdir stays exclusively theirs\n`);
          process.exitCode = 2; // validation refusal — the workdir stays with its live owner
          return;
        }
        const quarantinePath = quarantineLock(lockPath, meta);
        if (quarantinePath !== null) {
          emitV4({
            ok: true,
            workdir: basename(workdirDir),
            recovered: true,
            verdict,
            quarantine: basename(quarantinePath),
            holder: holderSummary(meta),
          }, [
            `recovered: ${verdict} lock owner in ${basename(workdirDir)} quarantined as ${basename(quarantinePath)} (evidence retained)`,
            `holder: operation ${meta?.operation ?? 'unknown'} pid ${meta?.pid ?? '?'} on ${meta?.hostname ?? '?'}`,
          ], json);
          return;
        }
        // The lock changed underneath us — loop and re-examine the new holder.
      }
      throw new UsageRefusedError(
        `the lock file kept changing while recovering — concurrent recovery lost the race repeatedly; re-run: workdir recover --workdir ${workdirDir}`,
      );
    } catch (e) {
      failV4(e, json);
    }
  });

  withTarget(recover
    .command('orphans')
    .description('inventory consumer-invisible unregistered operation artifacts — private staging'
      + ' directories, installed-but-unregistered publication/review/intake/delivery paths and'
      + ' interrupted import trees (read-only; v4-only per ADR-0008; orphans never block'
      + ' unrelated operations)'))
    .action(async (opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const inv = inventoryOrphansV4(workdirDir, basename(workdirDir));
        const lines = [`recover orphans (${inv.count}): unregistered interrupted-operation artifacts —`
          + ' consumer-invisible, nonblocking, never age-cleaned'];
        for (const o of inv.orphans) {
          lines.push(`- [${o.kind}] ${o.path}`);
          lines.push(`    ${o.resumable ? 'resumable' : 'not resumable'} / ${o.discardable ? 'discardable' : 'retained'} — ${o.note}`);
        }
        if (inv.count === 0) lines.push('no unregistered orphans — every operation artifact is registered');
        emitV4(inv, lines, json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withTarget(recover
    .command('resume <path>')
    .description('complete the interrupted operation behind one installed-but-unregistered artifact'
      + ' after full byte/precondition revalidation (private staging refuses unless its completeness'
      + ' manifest proves the bytes; provenance bytes cannot carry comes from --producer/--revision)'))
    .option('--producer <axis/step>', 'publication resume: the producing step (AXIS/STEP)')
    .option('--output <name>', 'publication resume: the producer declared output name (default: the result name)')
    .option('--revision <id>', 'review resume: the exact source revision id r<index>:sha256:<hash>')
    .action(async (path: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const res = resumeOrphanV4(workdirDir, path, {
          producer: typeof opts.producer === 'string' ? opts.producer : undefined,
          output: typeof opts.output === 'string' ? opts.output : undefined,
          revision: typeof opts.revision === 'string' ? opts.revision : undefined,
        });
        const reg = res.registration;
        emitV4(res, [`resumed ${res.resumed} (${res.kind}) — registered after full revalidation;`
          + ` operation ${res.operation} ${typeof reg.revision === 'string' ? `revision ${reg.revision}` : ''}`], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withTarget(recover
    .command('discard <path>')
    .description('explicitly remove one unregistered orphan path — classified fresh under the lock;'
      + ' registered publications/integrations/intakes/deliveries always refuse'))
    .action(async (path: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const res = discardOrphanV4(workdirDir, path);
        emitV4(res, [`discarded ${res.path} (${res.kind}) — operation ${res.operation}`], json);
      } catch (e) {
        failV4(e, json);
      }
    });
}
