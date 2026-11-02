/**
 * `workdir intake` family (ticket 08): consumer dependencies on published
 * results across axes — beside src/core/intakes.ts.
 */
import { basename } from 'node:path';
import type { Command } from 'commander';
import type { WorkdirConfig } from '../core/config.ts';
import { UsageRefusedError } from '../core/contract.ts';
import {
  addIntakeV4,
  followIntakeV4,
  pinIntakeV4,
  refreshIntakeV4,
  showIntakesV4,
} from '../core/intakes.ts';
import { emitV4, failV4, guardArchiveRootV4, resolveWorkdir, withArchiveOverride, withTarget, type Opts } from './shared.ts';
import { intakeHumanLines } from './render.ts';

/** The --axis scope option shared by intake mutations (main is never selected
 *  by default at the workdir root). */
const intakeScope = (c: Command) => c.option('--axis <id>', 'consumer axis (overrides cwd inference; main is never selected by default)');

export function registerIntakeCommands(program: Command, cfg: WorkdirConfig): void {
  const intake = program
    .command('intake')
    .description('consume published results across axes through named followed or pinned intakes')
    .action(() => {
      throw new UsageRefusedError('usage: workdir intake add | show | pin | follow | refresh ...');
    });

  withArchiveOverride(intakeScope(withTarget(intake
    .command('add <name>')
    .description('add a named intake: --from AXIS/RESULT follows the source current revision;'
      + ' --revision <full id> --reason <text> pins the exact revision')
    .requiredOption('--from <selector>', 'source result, canonical AXIS/RESULT')
    .option('--revision <rev>', 'pin this exact full revision id (r<index>:sha256:<hash>) instead of following current')
    .option('--reason <text>', 'pin reason (required with --revision)')))
    .action(async (name: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = addIntakeV4(workdirDir, {
          axis: typeof opts.axis === 'string' ? opts.axis : undefined,
          cwd: process.cwd(),
        }, {
          name,
          from: typeof opts.from === 'string' ? opts.from : '',
          revision: typeof opts.revision === 'string' ? opts.revision : undefined,
          reason: typeof opts.reason === 'string' ? opts.reason : undefined,
        });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          intake: res.intake,
        }, [
          `intake added on ${res.axis}:`,
          ...intakeHumanLines(res.intake),
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    }));

  withTarget(intake
    .command('show [name]')
    .description('show one intake (or every intake of the axis) with its live resolution')
    .option('--axis <id>', 'consumer axis (overrides cwd inference; main is never selected by default)'))
    .action(async (name: string | undefined, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const res = showIntakesV4(workdirDir, {
          axis: typeof opts.axis === 'string' ? opts.axis : undefined,
          cwd: process.cwd(),
        }, name);
        emitV4({
          ok: true,
          workdir: basename(workdirDir),
          axis: res.axis,
          ...(name !== undefined && res.intakes.length === 1 ? { intake: res.intakes[0] } : { intakes: res.intakes }),
        }, [
          `intakes on ${res.axis}:`,
          ...(res.intakes.length === 0 ? ['  (none)'] : res.intakes.flatMap((r) => intakeHumanLines(r).map((l) => `  ${l}`))),
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withArchiveOverride(intakeScope(withTarget(intake
    .command('pin <name>')
    .description('pin an intake to an exact registered revision with a reason (others keep following current)')
    .requiredOption('--revision <rev>', 'full canonical revision id (r<index>:sha256:<hash>)')
    .requiredOption('--reason <text>', 'why this intake is pinned')))
    .action(async (name: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = pinIntakeV4(workdirDir, {
          axis: typeof opts.axis === 'string' ? opts.axis : undefined,
          cwd: process.cwd(),
        }, name,
          typeof opts.revision === 'string' ? opts.revision : undefined,
          typeof opts.reason === 'string' ? opts.reason : undefined);
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          intake: res.intake,
        }, [
          `intake pinned on ${res.axis}:`,
          ...intakeHumanLines(res.intake),
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    }));

  withArchiveOverride(intakeScope(withTarget(intake
    .command('follow <name>')
    .description('remove the pin explicitly — the intake resolves the source current revision again')))
    .action(async (name: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = followIntakeV4(workdirDir, {
          axis: typeof opts.axis === 'string' ? opts.axis : undefined,
          cwd: process.cwd(),
        }, name);
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          intake: res.intake,
        }, [
          `intake now follows current on ${res.axis}:`,
          ...intakeHumanLines(res.intake),
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    }));

  withArchiveOverride(intakeScope(withTarget(intake
    .command('refresh <name>')
    .description('explicitly move a pin to the source current revision (the recorded reason carries over)')))
    .action(async (name: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = refreshIntakeV4(workdirDir, {
          axis: typeof opts.axis === 'string' ? opts.axis : undefined,
          cwd: process.cwd(),
        }, name);
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          intake: res.intake,
        }, [
          `intake refreshed on ${res.axis}:`,
          ...intakeHumanLines(res.intake),
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    }));
}
