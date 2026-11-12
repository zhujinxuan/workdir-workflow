/**
 * `workdir doctor` and `workdir status` (tickets 09/10): the read-only
 * scoped diagnosis surface — beside src/core/doctor.ts.
 *
 * Contract (spec §8, ticket 09): both forms render the same structured
 * findings through human (default) and `--json` output; scope-blocking
 * findings exit 1; a legacy root refuses with the conversion instruction
 * (exit 2); missing root refuses with exit 2; unparseable/corrupt v4 state
 * is a platform failure (exit 4) — the CONTEXT.md drift row documents this
 * v4 boundary: drift notes are for parseable-but-contradicting state, never
 * for state the strict v4 parser cannot read at all.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Command } from 'commander';
import type { WorkdirConfig } from '../core/config.ts';
import { UsageRefusedError, EXIT_BLOCKER, EXIT_OK } from '../core/contract.ts';
import { readDagForDiagnosis, scopedDiagnosisV4 } from '../core/doctor.ts';
import { peekIsV4 } from '../core/parse-v4.ts';
import { refuseLegacyRoot } from '../core/refusals.ts';
import { projectFor } from '../core/scanner.ts';
import { DAG_FILENAME } from '../core/schema.ts';
import { diagnosisScopeOf, emitV4, failV4, resolveWorkdir, withTarget, type Opts } from './shared.ts';
import { findingHumanLines, stepSummary } from './render.ts';

export function registerDiagnosisCommands(program: Command, cfg: WorkdirConfig): void {
  withTarget(program
    .command('doctor')
    .description('read-only findings for declared handoff freshness, publication integrity,'
      + ' verification evidence chains, review provenance, intake/lineage structure and'
      + ' delivery-target readiness (root scope by default; --axis scopes one axis closure,'
      + ' --result narrows to one selected result of that axis, --delivery-target scopes one'
      + ' named target; never repairs or mutates)'))
    .option('--axis <id>', 'scope findings to this axis and its upstream dependency closure')
    .option('--result <name>', 'scope findings to one selected result of the --axis axis')
    .option('--delivery-target <name>', 'scope findings to one named delivery target and its closure')
    .action(async (opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const scope = diagnosisScopeOf(opts);
        // Read-only by contract: no lock is taken and nothing is written or
        // repaired — legacy roots refuse with the conversion instruction,
        // corrupt/unparseable v4 state is a platform failure (exit 4).
        const dag = readDagForDiagnosis(workdirDir);
        const diagnosis = scopedDiagnosisV4(dag, workdirDir, scope);
        const findings = diagnosis.findings;
        const lines: string[] = [diagnosis.scope === 'root'
          ? 'doctor (root scope): declared handoff freshness, publication integrity, verification evidence chains, review provenance and intake/lineage structure'
          : diagnosis.scope === 'axis'
            ? `doctor (axis scope ${diagnosis.axis}): this axis and its upstream dependency closure — follow edges compare current revisions, pins prune only upstream freshness`
            : diagnosis.scope === 'result'
              ? `doctor (result scope ${diagnosis.axis}/${diagnosis.result}): this result's revision closure — integrity, verification, evidence and review provenance`
              : `doctor (delivery scope ${diagnosis.target}): the target's selected revision closure — integration exactness, staleness, required reviews and shared integrity`];
        for (const f of findings) lines.push(...findingHumanLines(f));
        // Warnings (including moved-axis replayability) and informational
        // findings accompany exit 0 — only blockers gate the exit code.
        const blockers = findings.filter((f) => f.severity === 'blocker').length;
        emitV4({
          ok: blockers === 0,
          workdir: basename(workdirDir),
          scope: diagnosis.scope,
          ...(diagnosis.axis !== undefined ? { axis: diagnosis.axis } : {}),
          ...(diagnosis.result !== undefined ? { result: diagnosis.result } : {}),
          ...(diagnosis.target !== undefined ? { target: diagnosis.target } : {}),
          blockers,
          findings,
        }, [
          ...lines,
          ...(findings.length > 0 ? [] : [diagnosis.scope === 'root'
            ? 'no findings — declared handoffs, publications, reviews, intakes and lineage are sound at root scope'
            : diagnosis.scope === 'delivery-target'
              ? `no findings — delivery target ${diagnosis.target} is ready for managed delivery`
              : `no findings — the ${diagnosis.scope} scope ${diagnosis.scope === 'axis' ? diagnosis.axis : `${diagnosis.axis}/${diagnosis.result}`} closure is sound`]),
          `doctor: ${blockers} blocker(s)`,
        ], json);
        process.exitCode = blockers > 0 ? EXIT_BLOCKER : EXIT_OK;
      } catch (e) {
        failV4(e, json);
      }
    });

  withTarget(program
    .command('status')
    .description('print the v4 workdir summary and the structured findings for the selected'
      + ' scope: root by default, --axis, --axis + --result (the ticket-09 selected-result'
      + ' surface), or --delivery-target (a legacy root refuses with the conversion instruction;'
      + ' human output by default, one JSON document under --json)'))
    .option('--axis <id>', 'scope the summary and findings to this axis and its upstream closure')
    .option('--result <name>', 'scope the summary and findings to one selected result (requires --axis)')
    .option('--delivery-target <name>', 'scope the summary and findings to one named delivery target')
    .action(async (opts: Opts) => {
      const json = opts.json === true;
      try {
        const workdirDir = resolveWorkdir(opts);
        const dagPath = join(workdirDir, DAG_FILENAME);
        if (!existsSync(dagPath)) {
          throw new UsageRefusedError(`no workdir-dag.yaml found in ${workdirDir}`);
        }
        const text = readFileSync(dagPath, 'utf8');
        // v4-only steady state (spec §8, ADR-0008): a non-v4 root refuses with
        // the conversion instruction — the same contract as the doctor read.
        if (!peekIsV4(text)) refuseLegacyRoot(workdirDir);
        const scope = diagnosisScopeOf(opts);
        const dag = readDagForDiagnosis(workdirDir);
        const diagnosis = scopedDiagnosisV4(dag, workdirDir, scope);
        const project = dag.project
          ?? projectFor(workdirDir, { dag: null, format: 'v4', drift: [], notes: [] }, cfg);
        const scopedAxes = scope.kind === 'root' ? dag.axes : dag.axes.filter((a) => a.id === diagnosis.axis);
        const findings = diagnosis.findings;
        const blockers = findings.filter((f) => f.severity === 'blocker').length;
        emitV4({
          workdir: basename(workdirDir),
          ...(project !== undefined ? { project } : {}),
          format: 'v4',
          drift: [],
          notes: [],
          tags: dag.tags ?? [],
          scope: diagnosis.scope,
          ...(diagnosis.axis !== undefined ? { axis: diagnosis.axis } : {}),
          ...(diagnosis.result !== undefined ? { result: diagnosis.result } : {}),
          ...(diagnosis.target !== undefined ? { target: diagnosis.target } : {}),
          ok: blockers === 0,
          blockers,
          axes: scopedAxes.map((a) => ({
            id: a.id,
            ...(a.title !== undefined ? { title: a.title } : {}),
            purpose: a.purpose,
            path: a.path,
            ...(a.replayability !== undefined ? { replayability: a.replayability } : {}),
            steps: a.steps.map((s) => stepSummary(s, s.path)),
          })),
          findings,
        }, [
          `workdir: ${basename(workdirDir)} (format v4${project !== undefined ? `, project ${project}` : ''})`,
          `scope: ${diagnosis.scope}${diagnosis.axis !== undefined ? ` ${diagnosis.axis}` : ''}`
            + `${diagnosis.result !== undefined ? `/${diagnosis.result}` : ''}${diagnosis.target !== undefined ? ` ${diagnosis.target}` : ''}`,
          ...(scopedAxes.length === 0
            ? ['axes: (none)']
            : scopedAxes.flatMap((a) => [
                `axis ${a.id}  ${a.path}  ${a.steps.length} step(s)`,
                ...(a.replayability !== undefined
                  ? [`  replayability: ${a.replayability.dirty ? 'DIRTY — repair and verify after move' : 'acknowledged (explicit caller evidence)'}`
                      + (a.replayability.verification_note !== undefined ? ` — ${a.replayability.verification_note}` : '')]
                  : []),
                ...a.steps.map((s) => `  ${s.id}  ${s.status}  ${s.path}`),
              ])),
          ...(findings.length === 0
            ? ['no findings in scope']
            : findings.flatMap((f) => findingHumanLines(f))),
          `status: ${blockers} blocker(s) in scope`,
        ], json);
        process.exitCode = blockers > 0 ? EXIT_BLOCKER : EXIT_OK;
      } catch (e) {
        failV4(e, json);
      }
    });
}
