/**
 * `workdir result` family (tickets 05/06): publish, inspect, select and
 * supersede immutable result revisions — beside src/core/results.ts.
 */
import { basename } from 'node:path';
import type { Command } from 'commander';
import type { WorkdirConfig } from '../core/config.ts';
import { UsageRefusedError } from '../core/contract.ts';
import {
  PublicationVerificationBlockedError,
  isPublicationManifest,
  publishResultV4,
  selectResultRevisionV4,
  showResultV4,
  supersedeResultV4,
} from '../core/results.ts';
import { emitV4, failV4, guardArchiveRootV4, resolveWorkdir, splitList, withArchiveOverride, withTarget, type Opts } from './shared.ts';

export function registerResultCommands(program: Command, cfg: WorkdirConfig): void {
  const result = program
    .command('result')
    .description('publish, inspect, select and supersede immutable manual and command-produced result revisions')
    .action(() => {
      throw new UsageRefusedError('usage: workdir result publish | show | select | supersede ...');
    });

  withArchiveOverride(result
    .command('publish')
    .description('publish selected declared step outputs as an immutable result revision'
      + ' (manual by default, --command to bind ordered producer argv; stages privately,'
      + ' runs contract checks against the staged bytes, refuses the whole publication when a'
      + ' required check fails, installs complete, then registers — advancing current by default)')
    .option('--step <selector>', 'producer step (AXIS/STEP selector, bare id, or cwd inference)')
    .option('--axis <id>', 'explicit axis scope for the producer step')
    .requiredOption('--output <name>', 'declared output of the producer step to publish from')
    .option('--as <name>', 'publish under this result name (default: the declared output name)')
    .option('--members <items>', 'semicolon-separated subset of the declared members (default: all declared members)')
    .requiredOption('--readme <path>', 'consumer README file, bound into the revision as README.md')
    .option('--contracts <files>', 'semicolon-separated contract files, stored under contracts/ by basename'
      + ' (v1 checks contracts declare required verification checks)')
    .option('--command <items>', 'semicolon-separated ordered producer argv — binds a command method descriptor'
      + ' (VCS commit/tree with hashed dirty overlays/deletions, or canonical non-VCS code files,'
      + ' plus runtime/platform/dependency-lock environment)')
    .option('--note <text>', 'manual-method provenance note (mutually exclusive with --command)')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)'))
    .action(async (opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = publishResultV4(workdirDir, {
          producer: {
            selector: typeof opts.step === 'string' ? opts.step : undefined,
            axis: typeof opts.axis === 'string' ? opts.axis : undefined,
            cwd: process.cwd(),
          },
          output: typeof opts.output === 'string' ? opts.output : '',
          as: typeof opts.as === 'string' ? opts.as : undefined,
          members: splitList(opts.members),
          readme: typeof opts.readme === 'string' ? opts.readme : '',
          contracts: splitList(opts.contracts),
          note: typeof opts.note === 'string' ? opts.note : undefined,
          command: splitList(opts.command),
        });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          result: res.result,
          step: res.step,
          revision: res.revision,
          path: res.path,
          manifest_sha256: res.manifest_sha256,
          current_revision: res.current_revision,
          members: res.members,
          ...(res.verification.length > 0 ? { verification: res.verification } : {}),
          created: res.created,
        }, [
          `published: ${res.axis}/${res.result}@${res.revision}`,
          `produced by: ${res.axis}/${res.step}`,
          `path: ${res.path}`,
          `members: ${res.members.map((m) => m.path).join('; ')}`,
          ...res.verification.map((v) => `verification: ${v.check} ${v.outcome}`),
          `current: ${res.current_revision}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        // Verification gate refusal (ticket 14, spec §3/§5): a required check
        // failed against the staged bytes — exit 1, nothing registered.
        if (e instanceof PublicationVerificationBlockedError) {
          const doc = {
            ok: false,
            committed: false,
            reason: 'verification-blocked',
            error: e.message,
            checks: e.checks,
          };
          if (json) console.log(JSON.stringify(doc, null, 2));
          else {
            process.stderr.write(`error: ${e.message}\n`);
            for (const c of e.checks) process.stderr.write(`  failed check: ${c.check} (exit code ${c.exit_code ?? 'null'})\n`);
          }
          process.exitCode = 1;
          return;
        }
        failV4(e, json);
      }
    });

  result
    .command('show <selector>')
    .description('show a result registry (AXIS/RESULT) or one exact revision (AXIS/RESULT@r<index>:sha256:<hash>)')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)')
    .action(async (selector: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const doc = showResultV4(workdirDir, selector);
        const reg = doc.result;
        const detail = doc.revision;
        const manifest = detail !== undefined && isPublicationManifest(detail.manifest)
          ? detail.manifest
          : undefined;
        emitV4({
          ok: true,
          workdir: basename(workdirDir),
          axis: doc.axis,
          result: {
            name: reg.name,
            ...(reg.superseded_by ? { superseded_by: reg.superseded_by } : {}),
            ...(reg.current_revision ? { current_revision: reg.current_revision } : {}),
            revisions: reg.revisions,
          },
          ...(detail !== undefined ? { revision: detail } : {}),
        }, [
          `result: ${doc.axis}/${reg.name}${reg.superseded_by ? ` (superseded by ${reg.superseded_by})` : ''}`,
          `current: ${reg.current_revision ?? '(none)'}`,
          `revisions: ${reg.revisions.length}`,
          ...reg.revisions.map((r) =>
            `  ${r.revision}${r.revision === reg.current_revision ? ' (current)' : ''}`
            + `  produced by ${r.produced_by.axis}/${r.produced_by.step}  ${r.created}`),
          ...(detail !== undefined
            ? [
                `revision ${String(detail.revision)} at ${String(detail.path)}`,
                ...(manifest !== undefined
                  ? [
                      `members: ${manifest.members.map((m) => m.path).join('; ')}`,
                      ...(manifest.inputs.length > 0
                        ? [`published inputs: ${manifest.inputs.map((i) => `${i.intake} -> ${i.source.axis}/${i.source.result}@${i.revision}`).join('; ')}`]
                        : []),
                    ]
                  : []),
                ...(Array.isArray(detail.verification)
                  ? (detail.verification as Array<{ check: string; outcome?: string }>).map((v) =>
                      `verification: ${v.check}${v.outcome !== undefined ? ` ${v.outcome}` : ' (record unreadable)'}`)
                  : []),
                ...(detail.manifest_error !== undefined
                  ? [`manifest error: ${String(detail.manifest_error)}`]
                  : []),
              ]
            : []),
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withArchiveOverride(withTarget(result
    .command('select <selector>')
    .description('select an existing revision as current (AXIS/RESULT@r<index>:sha256:<hash> — deliberate selection, never newest)')))
    .action(async (selector: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = selectResultRevisionV4(workdirDir, selector);
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          result: res.result,
          ...(res.previous_current !== undefined ? { previous_current: res.previous_current } : {}),
          current_revision: res.current_revision,
        }, [
          `selected: ${res.axis}/${res.result}@${res.current_revision}`,
          ...(res.previous_current !== undefined ? [`previous current: ${res.previous_current}`] : []),
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withArchiveOverride(withTarget(result
    .command('supersede <old-selector> <new-selector>')
    .description('mark an old result name superseded by an existing corrected result in the same axis'
      + ' (history and explicit selections stay valid; current pickers hide the old name)')))
    .action(async (oldSel: string, newSel: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = supersedeResultV4(workdirDir, oldSel, newSel);
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          result: res.result,
          superseded_by: res.superseded_by,
        }, [
          `superseded: ${res.axis}/${res.result} → ${res.superseded_by}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });
}
