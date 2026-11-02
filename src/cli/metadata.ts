/**
 * v4-only root metadata operations (tickets 03/13): `title`, `tag add|rm`,
 * `archive` — beside the root-mutation helpers in src/core/v4.ts. A legacy
 * root refuses with the conversion instruction (exit 2). Guards sit OUTSIDE
 * the action try, like the original surface: a refusal reaches the
 * entrypoint catch and emits its JSON document on stdout regardless of
 * --json (config-gates contract).
 */
import { basename } from 'node:path';
import type { Command } from 'commander';
import type { WorkdirConfig } from '../core/config.ts';
import { UsageRefusedError } from '../core/contract.ts';
import { addTagV4, rmTagV4, setArchivedV4, setTitleV4 } from '../core/v4.ts';
import { emitV4, failV4, guardArchiveRootV4, resolveWorkdir, withArchiveOverride, withTarget, type Opts } from './shared.ts';

export function registerMetadataCommands(program: Command, _cfg: WorkdirConfig): void {
  withArchiveOverride(withTarget(program
    .command('title <text...>')
    .description('set the workdir title on a v4 root')))
    .action(async (text: string[], opts: Opts) => {
      const json = opts.json === true;
      if (text.length === 0) throw new UsageRefusedError('usage: workdir title <text>');
      const title = text.join(' ');
      const workdirDir = resolveWorkdir(opts);
      guardArchiveRootV4(_cfg, opts, workdirDir);
      try {
        const res = setTitleV4(workdirDir, title);
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          title: res.title,
        }, [
          `title: ${res.title}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  const tag = program
    .command('tag')
    .description('add or remove root tags on a v4 root')
    .action(() => {
      throw new UsageRefusedError('usage: workdir tag add|rm <tag>');
    });

  for (const [sub, op] of [['add', addTagV4], ['rm', rmTagV4]] as const) {
    withArchiveOverride(withTarget(tag
      .command(`${sub} <tag>`)
      .description(`${sub === 'add' ? 'append' : 'remove'} a root tag (deduplicated)`)))
      .action(async (tagValue: string, opts: Opts) => {
        const json = opts.json === true;
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(_cfg, opts, workdirDir);
        try {
          const res = op(workdirDir, tagValue);
          emitV4({
            ok: true,
            committed: true,
            operation: res.operation,
            workdir: basename(workdirDir),
            action: sub,
            tag: res.tag,
          }, [
            `tag ${sub}: ${res.tag}`,
            `operation: ${res.operation}`,
          ], json);
        } catch (e) {
          failV4(e, json);
        }
      });
  }

  withArchiveOverride(withTarget(program
    .command('archive')
    .description('mark the workdir archived (or --off to clear) on a v4 root')))
    .option('--off', 'clear the archived flag')
    .action(async (opts: Opts) => {
      const json = opts.json === true;
      const workdirDir = resolveWorkdir(opts);
      guardArchiveRootV4(_cfg, opts, workdirDir);
      const archived = opts.off ? false : true;
      try {
        const res = setArchivedV4(workdirDir, archived);
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          archived: res.archived,
        }, [
          `archived: ${res.archived}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });
}
