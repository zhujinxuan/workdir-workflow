/**
 * `workdir new` (ticket 03): v4 workdir creation through the public CLI.
 */
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Command } from 'commander';
import { isAtOrUnder, resolveDefaultRoot, resolveRoot, type WorkdirConfig } from '../core/config.ts';
import { UsageRefusedError } from '../core/contract.ts';
import { createWorkdirV4, MAIN_AXIS_ID } from '../core/v4.ts';
import { findGitCheckout } from '../core/mutate.ts';
import { emitV4, failV4, type Opts } from './shared.ts';

export function registerCreationCommands(program: Command, _cfg: WorkdirConfig): void {
  program
    .command('new <case>')
    .description('create a v4 workdir whose main axis owns the physical axis-1-main folder')
    .option('--root <name|path>', 'root directory (config name or path)')
    .option('--project <name>', 'project slug (also creates <root>/<project>)')
    .option('--skill <skill>', 'record a skill:<name> tag')
    .option('--title <title>', 'workdir title (also the main axis purpose)')
    .option('--branch-coupled', 'allow creating inside a git checkout (records a branch-coupled tag)')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)')
    .action(async (caseName: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        let rootDir: string;
        let project: string | undefined;
        if (typeof opts.root !== 'string') {
          const def = resolveDefaultRoot(_cfg);
          if (def === undefined) {
            throw new UsageRefusedError(
              'no --root given and workdir.config.json has no "defaultRoot" entry — add "defaultRoot": "<roots entry name>" or pass --root',
            );
          }
          if (typeof opts.project !== 'string' || !opts.project) {
            throw new UsageRefusedError(`--project <name> is required when creating under the default root (${def})`);
          }
          rootDir = join(def, opts.project);
          project = opts.project;
        } else {
          rootDir = resolveRoot(_cfg, opts.root);
          project = typeof opts.project === 'string' && opts.project ? opts.project : undefined;
        }
        const usingDefault = typeof opts.root !== 'string';

        // Branch-coupling gate: a root inside a git checkout couples the workdir to a
        // branch — refuse unless the root is the configured default (at or under it).
        const checkout = findGitCheckout(rootDir);
        if (checkout && opts.branchCoupled !== true) {
          const def = resolveDefaultRoot(_cfg);
          if (def === undefined || !isAtOrUnder(def, rootDir)) {
            throw new UsageRefusedError(
              `refusing to create in a git checkout: ${rootDir} is inside ${checkout} and not the configured default root`
              + (def ? ` (${def})` : ' (workdir.config.json has no "defaultRoot")')
              + ' — pass --branch-coupled to create anyway',
            );
          }
        }

        if (usingDefault && !existsSync(rootDir)) {
          process.stderr.write(`note: project dir created: ${rootDir}\n`);
        }
        const res = createWorkdirV4(rootDir, caseName, {
          skill: typeof opts.skill === 'string' ? opts.skill : undefined,
          title: typeof opts.title === 'string' ? opts.title : undefined,
          project,
          tags: opts.branchCoupled === true ? ['branch-coupled'] : undefined,
        });
        const mainPath = res.dag.axes[0].path;
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: res.dirName,
          dir: res.dir,
          project: project ?? null,
          axis: MAIN_AXIS_ID,
          axis_path: mainPath,
        }, [
          `workdir created: ${res.dirName}`,
          `dir: ${res.dir}`,
          `axis: ${MAIN_AXIS_ID} at ${mainPath}`,
          ...(project !== undefined ? [`project: ${project}`] : []),
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });
}
