/**
 * `workdir review` family (ticket 07): independent review copies, immutable
 * intake snapshots and reconciliation — beside src/core/reviews.ts.
 */
import { basename } from 'node:path';
import type { Command } from 'commander';
import type { WorkdirConfig } from '../core/config.ts';
import { UsageRefusedError } from '../core/contract.ts';
import {
  captureReviewIntakeV4,
  createReviewV4,
  resolveReviewIntakeV4,
  showReviewV4,
} from '../core/reviews.ts';
import { emitV4, failV4, guardArchiveRootV4, resolveWorkdir, splitList, withArchiveOverride, withTarget, type Opts } from './shared.ts';

export function registerReviewCommands(program: Command, cfg: WorkdirConfig): void {
  const review = program
    .command('review')
    .description('create independent review copies, capture saved feedback as immutable intakes and reconcile')
    .action(() => {
      throw new UsageRefusedError('usage: workdir review new | show | intake | resolve ...');
    });

  review
    .command('new <selector>')
    .description('create a review instance bound to an exact result revision'
      + ' (AXIS/RESULT follows the current revision; @r<index>:sha256:<hash> pins it)'
      + ' — copies the selected members into an independent editable live/ working copy')
    .option('--members <items>', 'semicolon-separated subset of the revision members (default: all published members)')
    .option('--branch-coupled', 'allow mutating a workdir inside an archive root')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)')
    .action(async (selector: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = createReviewV4(workdirDir, selector, { members: splitList(opts.members) });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          result: res.result,
          review: res.review,
          source_revision: res.source_revision,
          path: res.path,
          members: res.members,
          created: res.created,
        }, [
          `review: ${res.axis}/${res.result}/review-${res.review}`,
          `source: ${res.axis}/${res.result}@${res.source_revision}`,
          `path: ${res.path}`,
          `live members: ${res.members.map((m) => m.path).join('; ')}`,
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  review
    .command('show <selector>')
    .description('show the review registry of a result (AXIS/RESULT), one review'
      + ' (AXIS/RESULT/review-N, with derived live status) or one intake'
      + ' (AXIS/RESULT/review-N/intake-K)')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)')
    .action(async (selector: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const doc = showReviewV4(workdirDir, selector);
        const lines = [
          `result: ${doc.axis}/${doc.result}`,
          ...doc.reviews.map((r) =>
            `  review-${r.review}  source ${r.source_revision}  ${r.path}`
            + `  intakes: ${r.intakes.map((i) => `${i.intake}=${i.state}`).join(', ') || 'none'}`),
        ];
        if (doc.review !== undefined) {
          const rec = doc.review;
          lines.push(
            `review-${rec.review}: source ${rec.source_revision}`,
            `path: ${rec.path}`,
            `members: ${rec.members.map((m) => m.path).join('; ')}`,
            ...(doc.live !== undefined
              ? [
                  `live baseline: ${doc.live.baseline} — edits: ${doc.live.edits}`,
                  ...doc.live.members.map((m) => `  live ${m.path}: ${m.status}`),
                ]
              : []),
            ...rec.intakes.map((i) =>
              `  intake-${i.intake} ${i.reconciliation.state}  snapshot ${rec.path}/${i.snapshot}`
              + `  members: ${i.members.map((m) => m.path).join('; ')}`
              + (i.reconciliation.dispositions.length > 0
                ? `  dispositions: ${i.reconciliation.dispositions.map((d) => `${d.kind}:${d.member}`).join(', ')}`
                : '')),
          );
        }
        if (doc.intake !== undefined) {
          const i = doc.intake;
          lines.push(
            `intake-${i.intake}: ${i.reconciliation.state}`,
            `snapshot: ${i.snapshot}`,
            `source revision: ${i.source_revision}`,
            `members: ${i.members.map((m) => `${m.path} sha256:${m.sha256.slice(0, 12)}…`).join('; ')}`,
            ...(i.reconciliation.note !== undefined ? [`note: ${i.reconciliation.note}`] : []),
            ...(i.reconciliation.dispositions.length > 0
              ? i.reconciliation.dispositions.map((d) =>
                  `  ${d.kind}: ${d.member}${d.note !== undefined ? ` — ${d.note}` : ''}`)
              : []),
            ...(i.reconciliation.references.length > 0 ? [`references: ${i.reconciliation.references.join('; ')}`] : []),
          );
        }
        emitV4({
          ok: true,
          workdir: basename(workdirDir),
          axis: doc.axis,
          result: doc.result,
          reviews: doc.reviews,
          ...(doc.review !== undefined ? { review: doc.review } : {}),
          ...(doc.live !== undefined ? { live: doc.live } : {}),
          ...(doc.intake !== undefined ? { intake: doc.intake } : {}),
        }, lines, json);
      } catch (e) {
        failV4(e, json);
      }
    });

  review
    .command('intake <selector>')
    .description('capture the saved live members of a review (AXIS/RESULT/review-N) into a new immutable'
      + ' numbered intake snapshot — verifies hashes before and after; a sharing lock or mid-capture'
      + ' change aborts without touching live bytes (exit 3)')
    .option('--branch-coupled', 'allow mutating a workdir inside an archive root')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)')
    .action(async (selector: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = captureReviewIntakeV4(workdirDir, selector);
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          result: res.result,
          review: res.review,
          intake: res.intake,
          source_revision: res.source_revision,
          snapshot: res.snapshot,
          members: res.members,
          state: 'pending',
          created: res.created,
        }, [
          `intake: ${res.axis}/${res.result}/review-${res.review}/intake-${res.intake}`,
          `snapshot: ${res.snapshot}`,
          `source: ${res.source_revision}`,
          `members: ${res.members.map((m) => `${m.path} sha256:${m.sha256.slice(0, 12)}…`).join('; ')}`,
          'state: pending',
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });

  review
    .command('resolve <selector>')
    .description('reconcile one captured intake (AXIS/RESULT/review-N/intake-K): record explicit'
      + ' comment/conflict dispositions and resolve it — or --state in-progress to keep reconciling;'
      + ' later intakes are never resolved implicitly')
    .option('--comment <items>', 'semicolon-separated member or member=note comment dispositions')
    .option('--conflict <items>', 'semicolon-separated member or member=note conflict dispositions')
    .option('--note <text>', 'overall reconciliation note')
    .option('--reference <items>', 'semicolon-separated references to changed working sources or resulting publications')
    .option('--state <state>', "intermediate reconciliation state ('in-progress') instead of final resolution")
    .option('--branch-coupled', 'allow mutating a workdir inside an archive root')
    .option('--json', 'emit one stable JSON document instead of human output')
    .option('--workdir <path>', 'target workdir (default: walk up from cwd)')
    .action(async (selector: string, opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        guardArchiveRootV4(cfg, opts, workdirDir);
        const res = resolveReviewIntakeV4(workdirDir, selector, {
          comment: splitList(opts.comment),
          conflict: splitList(opts.conflict),
          note: typeof opts.note === 'string' ? opts.note : undefined,
          reference: splitList(opts.reference),
          state: typeof opts.state === 'string' ? opts.state : undefined,
        });
        emitV4({
          ok: true,
          committed: true,
          operation: res.operation,
          workdir: basename(workdirDir),
          axis: res.axis,
          result: res.result,
          review: res.review,
          intake: res.intake,
          state: res.state,
          dispositions: res.dispositions,
          ...(res.note !== undefined ? { note: res.note } : {}),
          references: res.references,
        }, [
          `intake: ${res.axis}/${res.result}/review-${res.review}/intake-${res.intake}`,
          `state: ${res.state}`,
          ...(res.dispositions.length > 0
            ? res.dispositions.map((d) => `${d.kind}: ${d.member}${d.note !== undefined ? ` — ${d.note}` : ''}`)
            : []),
          ...(res.note !== undefined ? [`note: ${res.note}`] : []),
          ...(res.references.length > 0 ? [`references: ${res.references.join('; ')}`] : []),
          `operation: ${res.operation}`,
        ], json);
      } catch (e) {
        failV4(e, json);
      }
    });
}
