/**
 * `workdir step` family (tickets 03/04/08): create and operate physical
 * per-axis steps and their declared handoffs — beside src/core/v4.ts and
 * src/core/handoffs.ts.
 */
import { basename } from 'node:path';
import type { Command } from 'commander';
import type { WorkdirConfig } from '../core/config.ts';
import { UsageRefusedError } from '../core/contract.ts';
import { STEP_STATUSES, StepStatusSchema } from '../core/schema.ts';
import { createStepV4, readDagV4OrThrow, resolveStepRef, setStepStatusV4, supersedeV4 } from '../core/v4.ts';
import { captureTypedInputsV4, stepIoV4 } from '../core/handoffs.ts';
import { emitV4, failV4, guardArchiveRootV4, resolveWorkdir, splitList, withArchiveOverride, withTarget, type Opts } from './shared.ts';
import { handoffHumanLines, v4StepDetail } from './render.ts';

/** The --axis scope option shared by step-scoped commands. */
const stepScopeOption = (c: Command) => c.option('--axis <id>', 'explicit axis scope (overrides cwd inference)');

export function registerStepCommands(program: Command, cfg: WorkdirConfig): void {
  const step = program
    .command('step')
    .description('create and operate physical per-axis steps')
    .action(() => {
      throw new UsageRefusedError('usage: workdir step new|show|status|io|supersede ...');
    });

  withArchiveOverride(stepScopeOption(step
    .command('new <name>')
    .description('create a physical step inside an axis (per-axis creation-order numbering)')
    .option('--description <text>', 'step description')
    .option('--inputs <items>', 'semicolon-separated initial inputs')
    .option('--skill <skill>', 'record a skill:<name> tag')
    .option('--from-checkout <path>', 'capture the environment from this git checkout')
    .option('--tools <items>', 'semicolon-separated agent tool hints')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)')))
    .action(async (name: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = createStepV4(workdirDir, name, {
          axis: typeof opts.axis === 'string' ? opts.axis : undefined,
          cwd: process.cwd(),
          description: typeof opts.description === 'string' ? opts.description : undefined,
          inputs: splitList(opts.inputs),
          skill: typeof opts.skill === 'string' ? opts.skill : undefined,
          fromCheckout: typeof opts.fromCheckout === 'string' ? opts.fromCheckout : undefined,
          tools: splitList(opts.tools),
        });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          step: res.step,
          path: res.path,
          ...(res.proposal !== undefined ? { proposal: res.proposal } : {}),
        }, [
          `step created: ${res.step}`,
          `axis: ${res.axis}`,
          `path: ${res.path}`,
          `operation: ${res.operation}`,
          ...(res.proposal !== undefined ? [`proposal: ${res.proposal.hint}`] : []),
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  stepScopeOption(step
    .command('show [selector]')
    .description('show one step (AXIS/STEP selector, bare id, or cwd inference)')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)'))
    .action(async (selector: string | undefined, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const dag = readDagV4OrThrow(workdirDir);
        const r = resolveStepRef(dag, workdirDir, {
          axis: typeof opts.axis === 'string' ? opts.axis : undefined,
          selector,
        });
        if (!r.step) {
          throw new UsageRefusedError(
            'no step in scope: run inside the step directory, pass a canonical AXIS/STEP selector, or pass --axis <id>',
          );
        }
        const s = r.step;
        emitV4({
          ok: true,
          workdir: basename(workdirDir),
          axis: r.axis.id,
          step: v4StepDetail(s),
        }, [
          `step: ${s.id}`,
          `axis: ${r.axis.id}`,
          `path: ${s.path}`,
          `status: ${s.status}`,
          ...(s.description !== undefined ? [`description: ${s.description}`] : []),
          ...(s.superseded_by ? [`superseded by: ${s.superseded_by}`] : []),
          `inputs: ${s.inputs.length ? s.inputs.join('; ') : '(none)'}`,
          `outputs: ${s.outputs.length ? s.outputs.join('; ') : '(none)'}`,
          `adhoc outputs: ${s.adhoc_outputs.length ? s.adhoc_outputs.join('; ') : '(none)'}`,
          ...handoffHumanLines(s),
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  stepScopeOption(step
    .command('status [selector] [status]')
    .description('set a step lifecycle status (append-only: no delete, supersede instead)')
    .option('--branch-coupled', 'allow mutating a workdir inside an archive root')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)'))
    .action(async (first: string | undefined, second: string | undefined, opts: Opts) => {
      const json = opts.json === true;
      const usage = 'usage: workdir step status [<AXIS/STEP>|<step-id>] <pending|in-progress|done|failed|abandoned>'
        + ' (inside a step directory: workdir step status <status>)';
      try {
        // Two arguments are selector + status. A single argument is the status
        // only when it names a lifecycle status — the step then comes from cwd
        // inference; anything else is a selector missing its status.
        let selector: string | undefined = first;
        let statusRaw: string | undefined = second;
        if (statusRaw === undefined && first !== undefined) {
          if ((STEP_STATUSES as readonly string[]).includes(first)) {
            statusRaw = first;
            selector = undefined;
          } else {
            throw new UsageRefusedError(usage);
          }
        }
        if (!statusRaw) throw new UsageRefusedError(usage);
        const parsed = StepStatusSchema.safeParse(statusRaw);
        if (!parsed.success) {
          throw new UsageRefusedError(`invalid step status: ${statusRaw} (one of: ${STEP_STATUSES.join(', ')})`);
        }
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = setStepStatusV4(workdirDir, { selector, axis: typeof opts.axis === 'string' ? opts.axis : undefined }, parsed.data);
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          step: res.step,
          path: res.path,
          status: res.status,
        }, [
          `step: ${res.axis}/${res.step}`,
          `status: ${res.status}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  stepScopeOption(step
    .command('io [selector]')
    .description('append or remove declared inputs/outputs/adhoc outputs, declared outputs and typed same-axis inputs')
    .option('--inputs <items>', 'semicolon-separated string inputs to add (preserved verbatim, never typed)')
    .option('--outputs <items>', 'semicolon-separated string outputs to add')
    .option('--adhoc <items>', 'semicolon-separated adhoc outputs to add')
    .option('--rm <items>', 'semicolon-separated paths to remove from the string lists')
    .option('--output <name>', 'declare (or replace) a named declared output on this step')
    .option('--members <items>', 'semicolon-separated step-relative member paths for --output')
    .option('--rm-output <name>', 'remove a declared output (refused while a typed input references it)')
    .option('--use <items>', 'semicolon-separated <producer-step>:<output-name> typed same-axis inputs to add')
    .option('--rm-use <items>', 'semicolon-separated <producer-step>:<output-name> typed inputs to remove')
    .option('--use-intake <items>', 'semicolon-separated intake names (of this step\'s axis) this step consumes — cross-axis inputs (ticket 08)')
    .option('--rm-use-intake <items>', 'semicolon-separated intake names to stop consuming')
    .option('--capture', 'record producer path/length/SHA-256 fingerprints for every typed input (exclusive action)')
    .option('--branch-coupled', 'allow mutating a workdir inside an archive root')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)'))
    .action(async (selector: string | undefined, opts: Opts) => {
      const json = opts.json === true;
      const usage = 'usage: workdir step io [<AXIS/STEP>] [--inputs|--outputs|--adhoc|--rm <items>]'
        + ' [--output <name> --members <paths>] [--rm-output <name>]'
        + ' [--use <producer-step>:<output>] [--rm-use <producer-step>:<output>]'
        + ' [--use-intake <name>] [--rm-use-intake <name>] [--capture]';
      try {
        const capture = opts.capture === true;
        const hasStrings = opts.inputs !== undefined || opts.outputs !== undefined
          || opts.adhoc !== undefined || opts.rm !== undefined;
        const uses = splitList(opts.use);
        const rmUses = splitList(opts.rmUse);
        const useIntakes = splitList(opts.useIntake);
        const rmUseIntakes = splitList(opts.rmUseIntake);
        const hasTyped = opts.output !== undefined || opts.members !== undefined
          || opts.rmOutput !== undefined
          || (uses !== undefined && uses.length > 0)
          || (rmUses !== undefined && rmUses.length > 0)
          || (useIntakes !== undefined && useIntakes.length > 0)
          || (rmUseIntakes !== undefined && rmUseIntakes.length > 0);
        if (typeof opts.output === 'string' && splitList(opts.members) === undefined) {
          throw new UsageRefusedError('--output <name> requires --members <paths> (semicolon-separated step-relative member paths)');
        }
        if (opts.members !== undefined && typeof opts.output !== 'string') {
          throw new UsageRefusedError('--members requires --output <name>');
        }
        if (capture && (hasStrings || hasTyped)) {
          throw new UsageRefusedError('--capture records fingerprints only — it cannot be combined with declaration options');
        }
        if (!capture && !hasStrings && !hasTyped) {
          throw new UsageRefusedError(usage);
        }
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const q = { selector, axis: typeof opts.axis === 'string' ? opts.axis : undefined };
        if (capture) {
          const res = captureTypedInputsV4(workdirDir, q);
          emitV4({
            ok: true,
            committed: true,
            operation: res.operation,
            workdir: basename(workdirDir),
            axis: res.axis,
            step: res.step,
            path: res.path,
            captured: res.captured,
            typed_inputs: res.typed_inputs,
          }, [
            `step: ${res.axis}/${res.step}`,
            `captured: ${res.captured} fingerprint(s) across ${res.typed_inputs.length} typed input(s)`,
            ...res.typed_inputs.map((t) =>
              `typed input: ${t.step}:${t.output} fingerprints: ${t.fingerprints.length}`),
            `operation: ${res.operation}`,
          ], json);
          return;
        }
        const res = stepIoV4(workdirDir, q, {
          inputs: splitList(opts.inputs),
          outputs: splitList(opts.outputs),
          adhoc: splitList(opts.adhoc),
          rm: splitList(opts.rm),
          declareOutput: typeof opts.output === 'string'
            ? { name: opts.output, members: splitList(opts.members) ?? [] }
            : undefined,
          rmOutput: typeof opts.rmOutput === 'string' ? opts.rmOutput : undefined,
          uses,
          rmUses,
          useIntakes,
          rmUseIntakes,
        });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          step: res.step,
          path: res.path,
          inputs: res.inputs,
          outputs: res.outputs,
          adhoc_outputs: res.adhoc_outputs,
          ...(res.declared_outputs !== undefined ? { declared_outputs: res.declared_outputs } : {}),
          ...(res.typed_inputs !== undefined ? { typed_inputs: res.typed_inputs } : {}),
          ...(res.intake_inputs !== undefined ? { intake_inputs: res.intake_inputs } : {}),
        }, [
          `step: ${res.axis}/${res.step}`,
          `inputs: ${res.inputs.length ? res.inputs.join('; ') : '(none)'}`,
          `outputs: ${res.outputs.length ? res.outputs.join('; ') : '(none)'}`,
          `adhoc outputs: ${res.adhoc_outputs.length ? res.adhoc_outputs.join('; ') : '(none)'}`,
          ...handoffHumanLines(res),
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  stepScopeOption(step
    .command('supersede <old-selector> <new-selector>')
    .description('mark an old step superseded by its replacement (append-only lifecycle)')
    .option('--branch-coupled', 'allow mutating a workdir inside an archive root')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)'))
    .action(async (oldSel: string, newSel: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const axis = typeof opts.axis === 'string' ? opts.axis : undefined;
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = supersedeV4(workdirDir, { selector: oldSel, axis }, { selector: newSel, axis });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          step: res.step,
          path: res.path,
          old_step: res.old_step!,
          new_step: res.new_step!,
          new_axis: res.new_axis!,
        }, [
          `superseded: ${res.old_step} → ${res.new_step}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });
}
