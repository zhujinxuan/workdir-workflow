/**
 * The retained old-writer island (ADR-0008): `new-step`, `step-status`,
 * `supersede`, `io`, `adopt` still serve un-converted v1/v2/v3 archives and
 * refuse a v4 root with the upgrade instruction — beside src/core/mutate.ts.
 * These commands keep their historical JSON-only output and their historical
 * error surface (plain errors reach the entrypoint's catch: exit 1 with one
 * JSON document on stderr; drift non-commits exit 3) — the island is retained
 * legacy tooling, not part of the v4 §8 contract.
 */
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Command } from 'commander';
import type { WorkdirConfig } from '../core/config.ts';
import { StepStatusSchema } from '../core/schema.ts';
import { addStep, adoptWorkdir, setStepStatus, supersede, updateIo } from '../core/mutate.ts';
import { guardArchiveRoot, resolveWorkdir, splitList, withArchiveOverride, withTarget, type Opts } from './shared.ts';

export function registerLegacyCommands(program: Command, _cfg: WorkdirConfig): void {
  withArchiveOverride(withTarget(program
    .command('new-step <name>')
    .description('legacy: create step-NN-<name> on a v1/v2/v3 root')
    .option('--skill <skill>', 'record a skill:<name> tag')
    .option('--description <text>', 'step description')
    .option('--inputs <items>', 'semicolon-separated initial inputs')
    .option('--from-checkout <path>', 'capture the environment from this git checkout')
    .option('--tools <items>', 'semicolon-separated agent tool hints')))
    .action(async (name: string, opts: Opts) => {
      const workdirDir = resolveWorkdir(opts);
      guardArchiveRoot(_cfg, opts, workdirDir);
      const { stepId } = addStep(workdirDir, name, {
        skill: typeof opts.skill === 'string' ? opts.skill : undefined,
        description: typeof opts.description === 'string' ? opts.description : undefined,
        inputs: splitList(opts.inputs),
        fromCheckout: typeof opts.fromCheckout === 'string' ? opts.fromCheckout : undefined,
        tools: splitList(opts.tools),
      });
      console.log(JSON.stringify({ ok: true, step: stepId, workdir: basename(workdirDir) }));
    });

  withArchiveOverride(withTarget(program
    .command('step-status <step> <status>')
    .description('legacy: set a step status on a v1/v2/v3 root')))
    .action(async (stepId: string, statusRaw: string, opts: Opts) => {
      const parsed = StepStatusSchema.safeParse(statusRaw);
      if (!parsed.success) throw new Error(`invalid step status: ${statusRaw}`);
      const workdirDir = resolveWorkdir(opts);
      guardArchiveRoot(_cfg, opts, workdirDir);
      const res = setStepStatus(workdirDir, stepId, parsed.data);
      console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), ...res }));
    });

  withArchiveOverride(withTarget(program
    .command('supersede <old-step> <new-step>')
    .description('legacy: supersede one step with another on a v1/v2/v3 root')))
    .action(async (oldStep: string, newStep: string, opts: Opts) => {
      const workdirDir = resolveWorkdir(opts);
      guardArchiveRoot(_cfg, opts, workdirDir);
      const res = supersede(workdirDir, oldStep, newStep);
      console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), ...res }));
    });

  withArchiveOverride(withTarget(program
    .command('io <step>')
    .description('legacy: append/remove declared inputs/outputs/adhoc outputs on a v1/v2/v3 root')
    .option('--inputs <items>', 'semicolon-separated inputs to add')
    .option('--outputs <items>', 'semicolon-separated outputs to add')
    .option('--adhoc <items>', 'semicolon-separated adhoc outputs to add')
    .option('--rm <items>', 'semicolon-separated paths to remove from all lists')))
    .action(async (stepId: string, opts: Opts) => {
      const workdirDir = resolveWorkdir(opts);
      guardArchiveRoot(_cfg, opts, workdirDir);
      const res = updateIo(workdirDir, stepId, {
        inputs: splitList(opts.inputs),
        outputs: splitList(opts.outputs),
        adhoc: splitList(opts.adhoc),
        rm: splitList(opts.rm),
      });
      console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), ...res }));
    });

  withArchiveOverride(withTarget(program
    .command('adopt <path>')
    .description('legacy: stamp a physically-moved v1/v2/v3 workdir (project + environment blocks)')
    .option('--project <name>', 'project slug to stamp')
    .option('--env-source <source>', 'assumed (capture checkout env) | unknown (minimal marker)')
    .option('--from-checkout <path>', 'capture the environment from this git checkout')
    .option('--tools <items>', 'semicolon-separated agent tool hints')))
    .action(async (path: string, opts: Opts) => {
      const project = typeof opts.project === 'string' ? opts.project : '';
      if (!project) throw new Error('adopt: --project <name> is required');
      const envSource = opts.envSource;
      if (envSource !== 'assumed' && envSource !== 'unknown') {
        throw new Error('adopt: --env-source assumed|unknown is required');
      }
      const workdirDir = resolve(path);
      if (!existsSync(join(workdirDir, 'workdir-dag.yaml'))) throw new Error(`adopt: no workdir-dag.yaml found in ${workdirDir}`);
      guardArchiveRoot(_cfg, opts, workdirDir);
      const res = adoptWorkdir(workdirDir, project, envSource, {
        fromCheckout: typeof opts.fromCheckout === 'string' ? opts.fromCheckout : undefined,
        tools: splitList(opts.tools),
      });
      console.log(JSON.stringify({ ok: true, workdir: basename(workdirDir), project: res.project, envSource, stamped: res.stamped }));
    });
}
