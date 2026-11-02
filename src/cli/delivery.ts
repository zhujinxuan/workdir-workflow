/**
 * `workdir integrate` and the `workdir delivery` family (ticket 10): exact
 * integrations, explicit delivery targets and staged gated managed delivery —
 * beside src/core/delivery.ts.
 */
import { basename } from 'node:path';
import type { Command } from 'commander';
import type { WorkdirConfig } from '../core/config.ts';
import { UsageRefusedError, EXIT_BLOCKER, EXIT_OK } from '../core/contract.ts';
import {
  GateBlockedError,
  createDeliveryTargetV4,
  deliverTargetV4,
  integrateStepV4,
  showDeliveryTargetsV4,
} from '../core/delivery.ts';
import { emitV4, failV4, guardArchiveRootV4, resolveWorkdir, withArchiveOverride, withTarget, type Opts } from './shared.ts';
import { deliveryTargetHumanLines, findingHumanLines } from './render.ts';

/** The --axis scope option shared with step-scoped commands. */
const stepScopeOption = (c: Command) => c.option('--axis <id>', 'explicit axis scope (overrides cwd inference)');

export function registerDeliveryCommands(program: Command, cfg: WorkdirConfig): void {
  withArchiveOverride(stepScopeOption(withTarget(program
    .command('integrate [selector]')
    .description('register an immutable exact-input→output integration for an explicit integration step:'
      + ' binds the step\'s exact resolved intake revisions and/or unpublished handoff fingerprints'
      + ' to one exact published output revision (historical integrations are never rewritten)'))))
    .requiredOption('--output <name>', 'declared output whose published revision is integrated')
    .option('--result <name>', 'result name when the output was published with --as (default: the output name)')
    .option('--revision <rev>', 'exact output revision (default: the result current revision, produced by this step)')
    .action(async (selector: string | undefined, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = integrateStepV4(workdirDir, {
          step: { selector, axis: typeof opts.axis === 'string' ? opts.axis : undefined },
          output: String(opts.output),
          ...(typeof opts.result === 'string' ? { result: opts.result } : {}),
          ...(typeof opts.revision === 'string' ? { revision: opts.revision } : {}),
        });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          step: res.step,
          result: res.result,
          revision: res.revision,
          inputs: res.inputs,
          created: res.created,
        }, [
          `integrated: ${res.axis}/${res.result}@${res.revision} (by ${res.axis}/${res.step})`,
          ...res.inputs.map((i) => i.kind === 'intake'
            ? `input: intake ${i.intake} -> ${i.source.axis}/${i.source.result}@${i.revision}`
            : `input: handoff ${i.step}:${i.output} (${i.fingerprints.length} fingerprint(s))`),
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  const delivery = program
    .command('delivery')
    .description('register explicit delivery targets and run staged gated managed deliveries')
    .action(() => {
      throw new UsageRefusedError('usage: workdir delivery target | show | deliver ...');
    });

  withArchiveOverride(withTarget(delivery
    .command('target <name>')
    .description('register a named delivery target: --result AXIS/RESULT follows the result current revision;'
      + ' --revision <full id> --reason <text> pins the exact revision; --review-required demands a'
      + ' review bound to every newly selected revision (targets are never inferred from newest state)'))
    .requiredOption('--result <selector>', 'the delivered result, canonical AXIS/RESULT (append @r<index>:sha256:<hash> to pin)')
    .option('--revision <rev>', 'pin the target to an exact registered revision')
    .option('--reason <text>', 'mandatory pin reason')
    .option('--review-required', 'require a review bound to the exact selected revision with every captured intake resolved'))
    .action(async (name: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = createDeliveryTargetV4(workdirDir, {
          name,
          selector: String(opts.result),
          ...(typeof opts.revision === 'string' ? { revision: opts.revision } : {}),
          ...(typeof opts.reason === 'string' ? { reason: opts.reason } : {}),
          reviewRequired: opts.reviewRequired === true,
        });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          target: res.target,
        }, [
          `target: ${res.target.name} -> ${res.target.axis}/${res.target.result}`,
          ...(res.target.pin
            ? [`pinned: ${res.target.pin.revision} — ${res.target.pin.reason}`]
            : ['follows: the result current revision']),
          `review required: ${res.target.review_required ? 'yes' : 'no'}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withTarget(delivery
    .command('show [name]')
    .description('show delivery targets with their derived readiness (never persisted) and their'
      + ' immutable delivery records — exit 1 when any shown target has gate blockers'))
    .action(async (name: string | undefined, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const doc = showDeliveryTargetsV4(workdirDir, name);
        const blockers = doc.targets.reduce((max, t) => Math.max(max, t.blockers), 0);
        const lines: string[] = doc.targets.length === 0
          ? ['no delivery targets — register one: workdir delivery target <name> --result AXIS/RESULT']
          : [];
        for (const t of doc.targets) lines.push(...deliveryTargetHumanLines(t));
        emitV4({
          ok: blockers === 0,
          workdir: doc.workdir,
          targets: doc.targets,
        }, [
          ...lines,
          `delivery show: ${doc.targets.length} target(s), ${blockers} blocker(s)`,
        ], json);
        process.exitCode = blockers > 0 ? EXIT_BLOCKER : EXIT_OK;
      } catch (e) {
        failV4(e, json);
      }
    });

  withArchiveOverride(withTarget(delivery
    .command('deliver <name>')
    .description('managed delivery for a named target: run the shared gate, stage complete artifacts,'
      + ' recheck every expectation under the lock, install before registry-last visibility and record'
      + ' the exact integration and delivered member hashes (gate refusal exits 1 without commit;'
      + ' expectation drift exits 3)')))
    .action(async (name: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = deliverTargetV4(workdirDir, name);
        emitV4({ ...res }, [
          `delivered: ${res.target} delivery-${res.delivery}`,
          `revision: ${res.axis}/${res.result}@${res.revision} (${res.basis})`,
          `integration: ${res.integration.step} → ${res.integration.output.result}@${res.integration.output.revision}`
            + ` (${res.integration.inputs.length} exact input(s))`,
          `path: ${res.path}`,
          `members: ${res.members.map((m) => `${m.path} (sha256:${m.sha256.slice(0, 12)}…)`).join('; ')}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        // Gate refusal (spec exit 1): no delivery commit, findings attached.
        if (e instanceof GateBlockedError) {
          const doc = {
            ok: false,
            committed: false,
            reason: 'gate-blocked',
            error: e.message,
            target: name,
            blockers: e.blockers,
            findings: e.findings,
          };
          if (json) console.log(JSON.stringify(doc, null, 2));
          else {
            process.stderr.write(`error: ${e.message}\n`);
            for (const f of e.findings.filter((x) => x.severity === 'blocker')) {
              process.stderr.write(findingHumanLines(f).map((l) => `  ${l}`).join('\n') + '\n');
            }
          }
          process.exitCode = EXIT_BLOCKER;
          return;
        }
        failV4(e, json);
      }
    });
}
