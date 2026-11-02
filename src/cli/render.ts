/**
 * Shared human/JSON renderers for the v4 CLI families (stable document keys,
 * human line shapes) — one place per rendering so families never drift.
 */
import { basename } from 'node:path';
import type { AxisSpec, DeclaredOutput, StepSpec, StepSpecV4, TypedInput } from '../core/schema.ts';
import type { IntakeResolution } from '../core/intakes.ts';

/** Compact per-step status summary for `status`: environment (source + repo
 *  basename + branch + short commit) and import provenance (edge count +
 *  edges). `path` is the step's registered workdir-root-relative location. */
export function stepSummary(s: StepSpec, path?: string) {
  return {
    id: s.id,
    ...(path !== undefined ? { path } : {}),
    status: s.status,
    ...(s.environment ? {
      environment: {
        source: s.environment.source,
        ...(s.environment.repo ? { repo: basename(s.environment.repo) } : {}),
        ...(s.environment.branch ? { branch: s.environment.branch } : {}),
        ...(s.environment.commit ? { commit: s.environment.commit.slice(0, 7) } : {}),
      },
    } : {}),
    ...(s.imported_from && s.imported_from.length > 0 ? {
      imported_from: {
        count: s.imported_from.length,
        edges: s.imported_from.map((e) => ({ workdir: e.workdir, step: e.step, path: e.path })),
      },
    } : {}),
  };
}

/** Detailed step document served by `step show` (stable JSON keys). */
export function v4StepDetail(s: StepSpecV4): Record<string, unknown> {
  return {
    id: s.id,
    path: s.path,
    status: s.status,
    ...(s.updated !== undefined ? { updated: s.updated } : {}),
    ...(s.description !== undefined ? { description: s.description } : {}),
    ...(s.superseded_by ? { superseded_by: s.superseded_by } : {}),
    ...(s.environment ? {
      environment: {
        source: s.environment.source,
        ...(s.environment.repo ? { repo: s.environment.repo } : {}),
        ...(s.environment.branch ? { branch: s.environment.branch } : {}),
        ...(s.environment.commit ? { commit: s.environment.commit } : {}),
        ...(s.environment.dirty !== undefined ? { dirty: s.environment.dirty } : {}),
        tools: s.environment.tools,
      },
    } : {}),
    ...(s.imported_from && s.imported_from.length > 0 ? {
      imported_from: {
        count: s.imported_from.length,
        edges: s.imported_from.map((e) => ({ workdir: e.workdir, step: e.step, path: e.path })),
      },
    } : {}),
    inputs: s.inputs,
    outputs: s.outputs,
    adhoc_outputs: s.adhoc_outputs,
    ...(s.declared_outputs !== undefined && s.declared_outputs.length > 0
      ? { declared_outputs: s.declared_outputs }
      : {}),
    ...(s.typed_inputs !== undefined && s.typed_inputs.length > 0
      ? { typed_inputs: s.typed_inputs }
      : {}),
    ...(s.intake_inputs !== undefined && s.intake_inputs.length > 0
      ? { intake_inputs: s.intake_inputs }
      : {}),
  };
}

/** Human lines for the declared handoffs, shared by `step show` and `step io`. */
export function handoffHumanLines(s: {
  declared_outputs?: DeclaredOutput[];
  typed_inputs?: TypedInput[];
  intake_inputs?: string[];
}): string[] {
  const declared = s.declared_outputs ?? [];
  const typed = s.typed_inputs ?? [];
  const viaIntake = s.intake_inputs ?? [];
  return [
    `declared outputs: ${declared.length > 0 ? declared.map((d) => `${d.name}: ${d.members.join('; ')}`).join(' | ') : '(none)'}`,
    `typed inputs: ${typed.length > 0 ? typed.map((t) => `${t.step}:${t.output} (fingerprints: ${t.fingerprints.length}${t.fingerprints.length === 0 ? ' — capture pending' : ''})`).join(' | ') : '(none)'}`,
    `intake inputs: ${viaIntake.length > 0 ? viaIntake.join('; ') : '(none)'}`,
  ];
}

/** Human lines for one intake resolution (ticket 08), shared by intake add,
 *  intake show and `axis show` — the resolved full revision ID is always the
 *  canonical id. */
export function intakeHumanLines(r: IntakeResolution): string[] {
  return [
    `intake: ${r.name} -> ${r.source.axis}/${r.source.result}`,
    `mode: ${r.mode}${r.pin !== undefined ? ` (pinned ${r.pin.revision} — ${r.pin.reason})` : ''}`,
    ...(r.resolved_revision !== undefined
      ? [`resolved: ${r.resolved_revision} (via ${r.resolved_from === 'pin' ? 'pin' : 'source current'})`]
      : [`unresolved: ${r.unresolved_reason ?? 'unknown reason'}`]),
    ...(r.produced_by !== undefined ? [`produced by: ${r.produced_by.axis}/${r.produced_by.step}`] : []),
    ...(r.revision_path !== undefined ? [`path: ${r.revision_path}`] : []),
  ];
}

/** Human lines for one delivery target (ticket 10), shared by
 *  `delivery show` — selection, gate blockers and immutable delivery records. */
export function deliveryTargetHumanLines(t: {
  name: string;
  axis: string;
  result: string;
  pin?: { revision: string; reason: string };
  review_required: boolean;
  basis?: string;
  revision?: string;
  problem?: string;
  ready: boolean;
  blockers: number;
  findings: Array<{ severity: string; code: string; target: string; subject: string }>;
  deliveries: Array<{ delivery: number; revision: string; path: string; created: string }>;
}): string[] {
  return [
    `target: ${t.name} -> ${t.axis}/${t.result}`,
    ...(t.pin !== undefined ? [`pinned: ${t.pin.revision} — ${t.pin.reason}`] : [`follows: the result current revision`]),
    `review required: ${t.review_required ? 'yes' : 'no'}`,
    ...(t.revision !== undefined
      ? [`selected: ${t.axis}/${t.result}@${t.revision} (via ${t.basis})`]
      : [`unresolved: ${t.problem ?? 'unknown reason'}`]),
    ...t.findings.flatMap((f) => f.severity === 'blocker'
      ? [`  blocker: ${f.code} target=${f.target} subject=${f.subject}`]
      : []),
    ...t.deliveries.map((d) => `delivery-${d.delivery}: ${d.revision} at ${d.path}`),
    `ready: ${t.ready ? 'yes' : `no (${t.blockers} blocker(s))`}`,
  ];
}

/** Lineage summary fields for axis list/show (ticket 08). */
export function lineageSummaries(a: AxisSpec): Record<string, unknown> {
  return {
    ...(a.branch_origin !== undefined ? { branch_origin: { axis: a.branch_origin.axis, anchor: a.branch_origin.anchor } } : {}),
    ...(a.continues_from !== undefined ? { continues_from: a.continues_from } : {}),
    ...((a.intakes ?? []).length > 0
      ? { intakes: (a.intakes ?? []).map((i) => ({ name: i.name, source: { axis: i.source.axis, result: i.source.result }, ...(i.pin ? { pinned: i.pin.revision } : {}) })) }
      : {}),
  };
}

/** Visible result summaries for axis list/show (ticket 05): current pickers
 *  hide superseded result names by default (spec §2). */
export function resultSummaries(axis: AxisSpec): Array<Record<string, unknown>> {
  return (axis.results ?? [])
    .filter((r) => !r.superseded_by)
    .map((r) => ({
      name: r.name,
      ...(r.current_revision ? { current_revision: r.current_revision } : {}),
      revisions: r.revisions.length,
    }));
}

/** Human rendering of one structured finding (ticket 09) — the shared model
 *  behind the doctor/status forms: code/severity/target/subject line, then
 *  path, expected/actual, dependency path, root-cause links, reason and action. */
export function findingHumanLines(f: {
  severity: string;
  code: string;
  target: string;
  subject: string;
  path?: string;
  expected?: string;
  actual?: string;
  dependency_path?: string[];
  root_causes?: Array<{ code: string; subject: string; path?: string }>;
  reason: string;
  required_action: string;
}): string[] {
  return [
    `[${f.severity}] ${f.code} target=${f.target} subject=${f.subject}`,
    `    path: ${f.path ?? '-'}`,
    ...(f.expected !== undefined ? [`    expected: ${f.expected}`] : []),
    ...(f.actual !== undefined ? [`    actual: ${f.actual}`] : []),
    ...(f.dependency_path !== undefined ? [`    dependency path: ${f.dependency_path.join(' -> ')}`] : []),
    ...(f.root_causes !== undefined && f.root_causes.length > 0
      ? [`    root causes: ${f.root_causes.map((c) => `${c.code}@${c.subject}${c.path !== undefined ? ` (${c.path})` : ''}`).join(', ')}`]
      : []),
    `    reason: ${f.reason}`,
    `    action: ${f.required_action}`,
  ];
}
