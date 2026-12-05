/**
 * `workdir axis` family: create, split, move, rename and inspect
 * purpose-specific axes, including explicit post-move replayability acknowledgements.
 */
import { basename } from 'node:path';
import type { Command } from 'commander';
import type { WorkdirConfig } from '../core/config.ts';
import { UsageRefusedError } from '../core/contract.ts';
import {
  axisProposal,
  createAxis,
  describeAxisV4,
  readDagV4OrThrow,
  relocateAxisV4,
  resolveAxisRef,
  v4StepSummary,
} from '../core/v4.ts';
import { showIntakesV4 } from '../core/intakes.ts';
import { renameAxisV4 } from '../core/axis-rename.ts';
import { splitAxisV4 } from '../core/axis-split.ts';
import { markAxisReplayableV4 } from '../core/axis-replayability.ts';
import { emitV4, failV4, guardArchiveRootV4, resolveWorkdir, splitList, withArchiveOverride, withTarget, type Opts } from './shared.ts';
import { intakeHumanLines, lineageSummaries, resultSummaries } from './render.ts';

export function registerAxisCommands(program: Command, cfg: WorkdirConfig): void {
  const axis = program
    .command('axis')
    .description('create, split, describe, rename, repair and inspect purpose-specific axes')
    .action(() => {
      throw new UsageRefusedError('usage: workdir axis new <id> --purpose <text> | axis describe <id> [--title <text>] [--purpose <text>] | axis split <source> <destination> --steps <ids> [--dry-run] | axis relocate <id> --path <directory> | axis rename <old> <new> | axis replayable <id> --note <evidence> | axis list | axis show <id>');
    });

  withTarget(axis
    .command('new <id>')
    .description('create an axis: ordinary, branch (--branch-from AXIS/STEP, inclusive anchor) or continuation (--continues-from AXIS);'
      + ' explicit follower intakes via --intakes name=AXIS/RESULT — never automatic selection or rewiring')
    .requiredOption('--purpose <text>', 'the axis consumer-facing purpose')
    .option('--title <title>', 'axis display title')
    .option('--branch-from <selector>', 'branch origin AXIS/STEP — the anchor step is included in the eligible source range')
    .option('--continues-from <axis>', 'peer axis id this continuation continues (acyclic lineage only)')
    .option('--intakes <items>', 'semicolon-separated explicit follower intakes: name=AXIS/RESULT (pins via: intake pin --revision --reason)'))
    .action(async (id: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = createAxis(workdirDir, {
          id,
          purpose: typeof opts.purpose === 'string' ? opts.purpose : '',
          title: typeof opts.title === 'string' ? opts.title : undefined,
          branchFrom: typeof opts.branchFrom === 'string' ? opts.branchFrom : undefined,
          continuesFrom: typeof opts.continuesFrom === 'string' ? opts.continuesFrom : undefined,
          intakes: splitList(opts.intakes),
        });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          ...(res.title !== undefined ? { title: res.title } : {}),
          path: res.path,
          purpose: res.purpose,
          ...(res.branch_origin !== undefined ? { branch_origin: res.branch_origin } : {}),
          ...(res.continues_from !== undefined ? { continues_from: res.continues_from } : {}),
          ...(res.intakes !== undefined ? { intakes: res.intakes } : {}),
        }, [
          `axis created: ${res.axis}`,
          `path: ${res.path}`,
          ...(res.title !== undefined ? [`title: ${res.title}`] : []),
          `purpose: ${res.purpose}`,
          ...(res.branch_origin !== undefined
            ? [`branch origin: ${res.branch_origin.axis}/${res.branch_origin.anchor} (anchor included in the eligible source range)`]
            : []),
          ...(res.continues_from !== undefined ? [`continues from: ${res.continues_from}`] : []),
          ...(res.intakes !== undefined ? [`intakes: ${res.intakes.join('; ')}`] : []),
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withArchiveOverride(withTarget(axis
    .command('describe <id>')
    .description('update the axis title or purpose without changing its id, lineage or working paths')
    .option('--title <text>', 'replace the axis display title')
    .option('--purpose <text>', 'replace the axis consumer-facing purpose')))
    .action(async (id: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = describeAxisV4(workdirDir, id, {
          title: typeof opts.title === 'string' ? opts.title : undefined,
          purpose: typeof opts.purpose === 'string' ? opts.purpose : undefined,
        });
        emitV4({
          ok: true,
          committed: true,
          workdir: basename(workdirDir),
          ...res,
        }, [
          `axis description updated: ${res.axis}`,
          ...(res.title !== undefined ? [`title: ${res.title}`] : []),
          `purpose: ${res.purpose}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withArchiveOverride(withTarget(axis
    .command('split <source> <destination>')
    .description('reassign registered steps to an empty ordinary axis without moving their working files')
    .requiredOption('--steps <ids>', 'semicolon-separated step ids from the source axis')
    .option('--dry-run', 'preview the split without writing changes')))
    .action(async (sourceId: string, targetId: string, opts: Opts) => {
      const json = opts.json === true;
      const dryRun = opts.dryRun === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = splitAxisV4(workdirDir, sourceId, targetId, { steps: splitList(opts.steps) ?? [], dryRun });
        emitV4({
          ok: true,
          committed: !dryRun,
          workdir: basename(workdirDir),
          ...res,
        }, [
          `axis split${dryRun ? ' preview (not committed)' : ''}: ${res.source_axis} -> ${res.target_axis}`,
          `steps ${dryRun ? 'to reassign' : 'reassigned'} (${res.moved.length}): ${res.moved.join('; ')}`,
          `step counts after split: ${res.source_axis} ${res.source_steps}; ${res.target_axis} ${res.target_steps}`,
          `cross-axis links: ${res.cross_axis_handoffs} handoffs; ${res.cross_axis_supersessions} supersessions`,
          ...(res.operation !== undefined ? [`operation: ${res.operation}`] : []),
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withArchiveOverride(withTarget(axis
    .command('relocate <id>')
    .description('physically relocate a converted root-backed axis and explicit companion directories')
    .requiredOption('--path <directory>', 'canonical root-level destination: axis-N-<id> (must not exist)')
    .option('--include <paths>', 'semicolon-separated unregistered companion directories to move unchanged')))
    .action(async (id: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = relocateAxisV4(workdirDir, id, {
          path: typeof opts.path === 'string' ? opts.path : '',
          include: splitList(opts.include),
        });
        emitV4({
          ok: true,
          committed: res.changed,
          workdir: basename(workdirDir),
          ...res,
        }, [
          `axis ${res.changed ? 'relocated' : 'already relocated'}: ${res.axis_id}`,
          `path: ${res.old_path} -> ${res.new_path}`,
          ...res.moved.map((move) => `moved: ${move.old_path} -> ${move.new_path}`),
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withArchiveOverride(withTarget(axis
    .command('rename <old> <new>')
    .description('rename an axis and physically move its working folder; marks replayability dirty, never creates a fresh main')))
    .action(async (oldId: string, newId: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = renameAxisV4(workdirDir, oldId, newId);
        emitV4({
          ok: true,
          committed: true,
          workdir: basename(workdirDir),
          ...res,
        }, [
          `axis renamed: ${res.old_axis} -> ${res.axis}`,
          `path: ${res.old_path} -> ${res.path}`,
          `replayability: dirty — ${res.replayability.reason}`,
          `repair and verify moved scripts and callers, then acknowledge with: axis replayable ${res.axis} --note <evidence>`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withArchiveOverride(withTarget(axis
    .command('replayable <id>')
    .description('acknowledge post-move replay verification evidence; does not execute scripts or prove freshness')
    .requiredOption('--note <text>', 'nonblank evidence of repaired paths and successful replay/verification')))
    .action(async (id: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = markAxisReplayableV4(workdirDir, id, typeof opts.note === 'string' ? opts.note : '');
        emitV4({
          ok: true,
          committed: true,
          workdir: basename(workdirDir),
          ...res,
        }, [
          `axis replay verification acknowledged: ${res.axis}`,
          `verification note: ${res.replayability.verification_note}`,
          `move reason: ${res.replayability.reason}`,
          'replayability: verified (caller acknowledgement; CLI did not execute scripts)',
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withTarget(axis
    .command('list')
    .description('list every axis with its path and steps'))
    .action(async (opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const dag = readDagV4OrThrow(workdirDir);
        const axes = dag.axes.map((a) => {
          const results = resultSummaries(a);
          return {
            id: a.id,
            ...(a.title !== undefined ? { title: a.title } : {}),
            purpose: a.purpose,
            path: a.path,
            ...(a.replayability !== undefined ? { replayability: a.replayability } : {}),
            steps: a.steps.map(v4StepSummary),
            ...(results.length > 0 ? { results } : {}),
            ...lineageSummaries(a),
            ...(axisProposal(a) !== undefined ? { proposal: axisProposal(a) } : {}),
          };
        });
        emitV4({ ok: true, workdir: basename(workdirDir), axes }, [
          `axes in ${basename(workdirDir)}:`,
          ...dag.axes.map((a) => {
            const results = resultSummaries(a);
            const lineage = a.branch_origin !== undefined
              ? `  branch←${a.branch_origin.axis}/${a.branch_origin.anchor}`
              : a.continues_from !== undefined
                ? `  continues←${a.continues_from}`
                : '';
            const intakes = (a.intakes ?? []).length > 0
              ? `  ${a.intakes!.length} intake${a.intakes!.length === 1 ? '' : 's'}`
              : '';
            return `  ${a.id}  ${a.path}  ${a.steps.length} step${a.steps.length === 1 ? '' : 's'}`
              + (results.length > 0 ? `  ${results.length} result${results.length === 1 ? '' : 's'}` : '')
              + intakes
              + lineage
              + (a.replayability !== undefined
                ? a.replayability.dirty
                  ? '  replayability: dirty (repair required)'
                  : `  replayability: verified (acknowledged): ${a.replayability.verification_note}`
                : '')
              + (a.title !== undefined ? `  ${a.title}` : `  ${a.purpose}`);
          }),
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  withTarget(axis
    .command('show [id]')
    .description('show one axis (id argument or --axis) with its steps')
    .option('--axis <id>', 'axis id (alternative to the positional id)'))
    .action(async (id: string | undefined, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const axisId = id ?? (typeof opts.axis === 'string' ? opts.axis : undefined);
        if (!axisId) throw new UsageRefusedError('usage: workdir axis show <id> (or --axis <id>)');
        const dag = readDagV4OrThrow(workdirDir);
        const r = resolveAxisRef(dag, workdirDir, { axis: axisId });
        const a = r.axis;
        const proposal = axisProposal(a);
        const results = resultSummaries(a);
        const lineage = lineageSummaries(a);
        const intakeDocs = (a.intakes ?? []).length > 0
          ? showIntakesV4(workdirDir, { axis: a.id }).intakes
          : undefined;
        emitV4({
          ok: true,
          workdir: basename(workdirDir),
          axis: {
            id: a.id,
            ...(a.title !== undefined ? { title: a.title } : {}),
            purpose: a.purpose,
            path: a.path,
            ...(a.replayability !== undefined ? { replayability: a.replayability } : {}),
          },
          steps: a.steps.map(v4StepSummary),
          ...(results.length > 0 ? { results } : {}),
          ...(Object.keys(lineage).length > 0 ? { lineage } : {}),
          ...(intakeDocs !== undefined
            ? { intakes: intakeDocs.map((d) => ({ name: d.name, source: d.source, mode: d.mode, ...(d.pin ? { pin: d.pin } : {}), ...(d.resolved_revision !== undefined ? { resolved_revision: d.resolved_revision } : {}) })) }
            : {}),
          ...(proposal !== undefined ? { proposal } : {}),
        }, [
          `axis: ${a.id}`,
          ...(a.title !== undefined ? [`title: ${a.title}`] : []),
          `path: ${a.path}`,
          `purpose: ${a.purpose}`,
          ...(a.replayability !== undefined
            ? [
                `replayability: ${a.replayability.dirty ? 'dirty (repair required)' : 'verified (caller acknowledgement)'}`,
                `move reason: ${a.replayability.reason}`,
                ...(a.replayability.verification_note !== undefined
                  ? [`verification note: ${a.replayability.verification_note}`]
                  : []),
              ]
            : []),
          ...(a.branch_origin !== undefined ? [`branch origin: ${a.branch_origin.axis}/${a.branch_origin.anchor} (anchor inclusive)`] : []),
          ...(a.continues_from !== undefined ? [`continues from: ${a.continues_from}`] : []),
          'steps:',
          ...(a.steps.length === 0
            ? ['  (none)']
            : a.steps.map((s) => `  ${s.id}  ${s.status}${s.superseded_by ? `  superseded by ${s.superseded_by}` : ''}  ${s.path}`)),
          ...(results.length > 0
            ? [
                'results:',
                ...results.map((res) =>
                  `  ${String(res.name)}  ${res.current_revision !== undefined ? String(res.current_revision) : 'no revisions'}  ${String(res.revisions)} revision(s)`),
              ]
            : []),
          ...((a.intakes ?? []).length > 0
            ? [
                'intakes:',
                ...(intakeDocs ?? []).flatMap((d) => intakeHumanLines(d).map((l) => `  ${l}`)),
              ]
            : []),
          ...(proposal !== undefined ? [`proposal: ${proposal.hint}`] : []),
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });
}
