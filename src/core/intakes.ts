/**
 * Named consumer intakes plus branch/continuation lineage (ticket 08).
 *
 * An intake belongs to a consumer axis and names a source `{axis, result}` on
 * a different axis (spec §2). A follower resolves the source result's explicit
 * `current_revision`; a pin resolves the exact full revision ID and carries a
 * mandatory reason. Refresh moves a pin explicitly; follow removes it. Nothing
 * resolves automatically to "newest" — there is no newest heuristic anywhere.
 *
 * Branch axes record an inclusive `{axis, anchor}` origin (spec §1): the
 * eligible source range runs through the anchor step inclusively, and every
 * explicitly selected intake revision on the branch must have been produced
 * inside that range. Continuation axes record only `continues_from`; lineage
 * is acyclic and grants no inherited contract, no rerouting and no delivery
 * retargeting (spec §1/§8).
 *
 * All mutations go through the ticket-01 locked commit path and revalidate
 * against the latest root inside the critical section. The structural doctor
 * here is read-only: findings, never repairs (spec §5).
 */
import { UsageRefusedError } from './contract.ts';
import { commitUnderLockV4, readDagV4OrThrow, resolveAxisRef, type ScopeQuery } from './v4.ts';
import { parseRevisionId } from './canonical.ts';
import { assertAcyclicStepDag } from './handoffs.ts';
import {
  SlugSchema,
  type AxisSpec,
  type DagFileV4,
  type Intake,
  type ResultRegistry,
} from './schema.ts';
import type { DoctorFinding } from './handoffs.ts';

// ---------------------------------------------------------------------------
// Shared helpers (pure — no I/O)
// ---------------------------------------------------------------------------

export function findAxisOf(dag: DagFileV4, axisId: string): AxisSpec | undefined {
  return dag.axes.find((a) => a.id === axisId);
}

export function findIntakeOn(axis: AxisSpec, name: string): Intake | undefined {
  return (axis.intakes ?? []).find((i) => i.name === name);
}

export function findRegistryOn(axis: AxisSpec, result: string): ResultRegistry | undefined {
  return (axis.results ?? []).find((r) => r.name === result);
}

/** `AXIS/RESULT` source selector for intakes. Kept local (not results.ts's
 *  parser) so this module stays import-cycle-free for handoffs.ts. */
export function parseIntakeSource(raw: string): { axis: string; result: string } {
  const slash = raw.indexOf('/');
  if (slash <= 0 || slash === raw.length - 1 || raw.slice(slash + 1).includes('/')) {
    throw new UsageRefusedError(`invalid source selector '${raw}' — use the canonical AXIS/RESULT form`);
  }
  const axis = raw.slice(0, slash);
  const result = raw.slice(slash + 1);
  if (!SlugSchema.safeParse(axis).success || !SlugSchema.safeParse(result).success) {
    throw new UsageRefusedError(
      `invalid source selector '${raw}' — axis and result names are lowercase slugs (a-z, 0-9, hyphens)`,
    );
  }
  return { axis, result };
}

/** One intake's resolution against the current root (spec §2). Followers
 *  resolve `current_revision`; pins resolve their exact full revision ID. */
export interface IntakeResolution {
  name: string;
  mode: 'follow' | 'pin';
  source: { axis: string; result: string };
  pin?: { revision: string; reason: string };
  /** The full resolved revision ID (canonical `r<index>:sha256:<hash>`). */
  resolved_revision?: string;
  /** What the resolution came through — never a timestamp or directory scan. */
  resolved_from?: 'current' | 'pin';
  produced_by?: { axis: string; step: string };
  /** Workdir-root-relative path of the installed revision directory. */
  revision_path?: string;
  manifest_sha256?: string;
  /** Set when the intake cannot resolve (structural problems are doctor
   *  findings; CLI mutations refuse before they can create such state). */
  unresolved_reason?: string;
}

/** Resolve one intake record against the root dag (pure). */
export function resolveIntakeRecordV4(dag: DagFileV4, intake: Intake): IntakeResolution {
  const out: IntakeResolution = {
    name: intake.name,
    mode: intake.pin ? 'pin' : 'follow',
    source: { axis: intake.source.axis, result: intake.source.result },
  };
  if (intake.pin) out.pin = { revision: intake.pin.revision, reason: intake.pin.reason };
  const sourceAxis = findAxisOf(dag, intake.source.axis);
  if (!sourceAxis) {
    out.unresolved_reason = `source axis '${intake.source.axis}' does not exist`;
    return out;
  }
  const registry = findRegistryOn(sourceAxis, intake.source.result);
  if (!registry) {
    out.unresolved_reason = `source result '${intake.source.axis}/${intake.source.result}' is not registered`;
    return out;
  }
  const wanted = intake.pin ? intake.pin.revision : registry.current_revision ?? undefined;
  if (wanted === undefined) {
    out.unresolved_reason = `source result '${intake.source.axis}/${intake.source.result}' has no current revision`;
    return out;
  }
  const record = registry.revisions.find((r) => r.revision === wanted);
  if (!record) {
    out.unresolved_reason = `revision '${wanted}' is not registered on '${intake.source.axis}/${intake.source.result}'`;
    return out;
  }
  return {
    ...out,
    resolved_revision: record.revision,
    resolved_from: intake.pin ? 'pin' : 'current',
    produced_by: { axis: record.produced_by.axis, step: record.produced_by.step },
    revision_path: record.path,
    manifest_sha256: record.manifest_sha256,
  };
}

/** Resolve the producing step of one intake (by name) on an axis — the
 *  cross-axis edge endpoint for the full step-DAG cycle check. Returns null
 *  when unresolvable (doctor reports those; never a silent edge). */
export function intakeProducerOfV4(
  dag: DagFileV4,
  consumerAxisId: string,
  intakeName: string,
): { axis: string; step: string } | null {
  const axis = findAxisOf(dag, consumerAxisId);
  const intake = axis ? findIntakeOn(axis, intakeName) : undefined;
  if (!intake) return null;
  return resolveIntakeRecordV4(dag, intake).produced_by ?? null;
}

// ---------------------------------------------------------------------------
// Eligible branch range (spec §1: the range includes the anchor)
// ---------------------------------------------------------------------------

/** Why `revision` is not an eligible selection for `consumerAxis`, or null.
 *  Applies only to axes with a branch_origin: the resolved revision must have
 *  been produced by a step within the inclusive source range. Non-branch axes
 *  have no range restriction. */
export function intakeSelectionProblem(
  dag: DagFileV4,
  consumerAxis: AxisSpec,
  sourceAxisId: string,
  sourceResult: string,
  revision: string,
): string | null {
  const srcAxis = findAxisOf(dag, sourceAxisId);
  if (!srcAxis) return `source axis '${sourceAxisId}' does not exist`;
  const registry = findRegistryOn(srcAxis, sourceResult);
  if (!registry) return `source result '${sourceAxisId}/${sourceResult}' is not registered — publish it first`;
  if (registry.superseded_by) {
    return `source result '${sourceAxisId}/${sourceResult}' is superseded by '${registry.superseded_by}'`
      + ` — intakes bind to the corrected result (follower migration is explicit)`;
  }
  const record = registry.revisions.find((r) => r.revision === revision);
  if (!record) {
    return `revision '${revision}' is not registered on '${sourceAxisId}/${sourceResult}'`
      + ` (registered: ${registry.revisions.map((r) => r.revision).join(', ') || 'none'})`;
  }
  const origin = consumerAxis.branch_origin;
  if (origin) {
    const originAxis = findAxisOf(dag, origin.axis);
    const anchorIdx = originAxis ? originAxis.steps.findIndex((s) => s.id === origin.anchor) : -1;
    // Missing origin axis/anchor is a structural finding (BRANCH_ORIGIN_MISSING)
    // reported by doctor; the range check simply cannot run without them.
    if (originAxis && anchorIdx >= 0) {
      const eligible = new Set(originAxis.steps.slice(0, anchorIdx + 1).map((s) => s.id));
      if (record.produced_by.axis !== origin.axis || !eligible.has(record.produced_by.step)) {
        return `revision '${revision}' was produced by ${record.produced_by.axis}/${record.produced_by.step}`
          + ` — outside the eligible source range of branch '${consumerAxis.id}'`
          + ` (steps of '${origin.axis}' through anchor '${origin.anchor}', inclusive)`;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// intake add / show / pin / follow / refresh
// ---------------------------------------------------------------------------

export interface IntakeMutationDoc {
  operation: string;
  axis: string;
  intake: IntakeResolution;
}

function requireReason(reason: string | undefined, what: string): string {
  if (reason === undefined || !reason.trim()) {
    throw new UsageRefusedError(`${what} requires --reason <text> (a pin carries a mandatory reason)`);
  }
  return reason;
}

function requireRevision(revision: string | undefined, what: string): string {
  if (revision === undefined || parseRevisionId(revision) === null) {
    throw new UsageRefusedError(
      `${what} requires the full canonical revision id --revision r<index>:sha256:<hash>`,
    );
  }
  return revision;
}

/**
 * `intake add` (spec §2): a named intake on the consumer axis naming a source
 * `{axis, result}` on a different axis. Without `--revision` the intake
 * follows the source's explicit current revision; with `--revision` (+ mandatory
 * `--reason`) it pins that exact full revision ID. Branch axes accept only
 * revisions produced within the inclusive source range of their anchor.
 */
export function addIntakeV4(
  workdirDir: string,
  q: ScopeQuery,
  opts: { name: string; from: string; revision?: string; reason?: string },
): IntakeMutationDoc {
  const name = opts.name;
  if (!SlugSchema.safeParse(name).success) {
    throw new UsageRefusedError(
      `invalid intake name '${name}' — intake names are lowercase ASCII slugs (a-z, 0-9, hyphens)`,
    );
  }
  if (opts.from.includes('@')) {
    throw new UsageRefusedError(
      `--from takes a plain AXIS/RESULT selector — pin through --revision <full revision id> --reason <text>`,
    );
  }
  const source = parseIntakeSource(opts.from);
  const pinning = opts.revision !== undefined;
  if (pinning) {
    requireRevision(opts.revision, 'intake add --revision');
    requireReason(opts.reason, 'intake add --revision');
  }

  return commitUnderLockV4(workdirDir, 'intake-add', (dag, lock) => {
    const axisRef = resolveAxisRef(dag, workdirDir, q);
    const axisIdx = dag.axes.findIndex((a) => a.id === axisRef.axis.id);
    const axis = dag.axes[axisIdx];
    if (findIntakeOn(axis, name)) {
      throw new UsageRefusedError(`intake '${name}' already exists on axis ${axis.id}`);
    }
    if (source.axis === axis.id) {
      throw new UsageRefusedError(
        `intakes are cross-axis consumption — '${axis.id}' cannot intake its own result '${source.result}'`
          + ` (same-axis consumption uses typed step inputs: workdir step io --use <step>:<output>)`,
      );
    }
    const srcAxis = findAxisOf(dag, source.axis);
    if (!srcAxis) {
      throw new UsageRefusedError(
        `no such source axis: ${source.axis} (axes: ${dag.axes.map((a) => a.id).join(', ') || 'none'})`,
      );
    }
    const registry = findRegistryOn(srcAxis, source.result);
    if (!registry) {
      const names = (srcAxis.results ?? []).map((r) => r.name);
      throw new UsageRefusedError(
        `no such result in axis ${srcAxis.id}: ${source.result} (results: ${names.join(', ') || 'none'})`,
      );
    }
    const intake: Intake = pinning
      ? { name, source, pin: { revision: opts.revision!, reason: opts.reason! } }
      : { name, source };
    const wanted = pinning ? opts.revision! : registry.current_revision ?? undefined;
    if (wanted === undefined) {
      throw new UsageRefusedError(
        `source result '${source.axis}/${source.result}' has no current revision`
          + ` — publish it first (workdir result publish) or pin an exact revision with --revision`,
      );
    }
    const problem = intakeSelectionProblem(dag, axis, source.axis, source.result, wanted);
    if (problem) throw new UsageRefusedError(problem);
    axis.intakes = [...(axis.intakes ?? []), intake];
    return {
      operation: lock.operation_uuid,
      axis: axis.id,
      intake: resolveIntakeRecordV4(dag, intake),
    };
  });
}

/** Read-only intake inspection (spec §8): one intake by name, or every intake
 *  of the axis with its live resolution. */
export function showIntakesV4(
  workdirDir: string,
  q: ScopeQuery,
  name?: string,
): { axis: string; intakes: IntakeResolution[] } {
  const dag = readDagV4OrThrow(workdirDir);
  const axis = resolveAxisRef(dag, workdirDir, q).axis;
  const intakes = axis.intakes ?? [];
  if (name !== undefined) {
    const intake = findIntakeOn(axis, name);
    if (!intake) {
      const names = intakes.map((i) => i.name);
      throw new UsageRefusedError(
        `no such intake on axis ${axis.id}: ${name} (intakes: ${names.join(', ') || 'none'})`,
      );
    }
    return { axis: axis.id, intakes: [resolveIntakeRecordV4(dag, intake)] };
  }
  return { axis: axis.id, intakes: intakes.map((i) => resolveIntakeRecordV4(dag, i)) };
}

/** `intake pin` (spec §2 user story 22): pin the intake to an exact registered
 *  revision with a mandatory reason. Other consumers keep following current;
 *  one pin never freezes the producer or anyone else. */
export function pinIntakeV4(
  workdirDir: string,
  q: ScopeQuery,
  name: string,
  revision: string | undefined,
  reason: string | undefined,
): IntakeMutationDoc {
  const rev = requireRevision(revision, 'intake pin');
  requireReason(reason, 'intake pin');
  return commitUnderLockV4(workdirDir, 'intake-pin', (dag, lock) => {
    const axisRef = resolveAxisRef(dag, workdirDir, q);
    const axis = dag.axes.find((a) => a.id === axisRef.axis.id)!;
    const intake = findIntakeOn(axis, name);
    if (!intake) {
      const names = (axis.intakes ?? []).map((i) => i.name);
      throw new UsageRefusedError(
        `no such intake on axis ${axis.id}: ${name} (intakes: ${names.join(', ') || 'none'})`,
      );
    }
    const problem = intakeSelectionProblem(dag, axis, intake.source.axis, intake.source.result, rev);
    if (problem) throw new UsageRefusedError(problem);
    intake.pin = { revision: rev, reason: reason! };
    // Pinning re-points this intake's resolution (and every consuming step's
    // edge) at the pinned revision's producer — keep the whole step DAG acyclic.
    assertAcyclicStepDag(dag, `pinning intake '${name}' to ${rev}`);
    return {
      operation: lock.operation_uuid,
      axis: axis.id,
      intake: resolveIntakeRecordV4(dag, intake),
    };
  });
}

/** `intake follow` (spec §2): explicitly remove the pin — the intake resolves
 *  the source's current revision again. Un-pinning is never automatic. */
export function followIntakeV4(workdirDir: string, q: ScopeQuery, name: string): IntakeMutationDoc {
  return commitUnderLockV4(workdirDir, 'intake-follow', (dag, lock) => {
    const axisRef = resolveAxisRef(dag, workdirDir, q);
    const axis = dag.axes.find((a) => a.id === axisRef.axis.id)!;
    const intake = findIntakeOn(axis, name);
    if (!intake) {
      const names = (axis.intakes ?? []).map((i) => i.name);
      throw new UsageRefusedError(
        `no such intake on axis ${axis.id}: ${name} (intakes: ${names.join(', ') || 'none'})`,
      );
    }
    if (!intake.pin) {
      throw new UsageRefusedError(
        `intake '${name}' on ${axis.id} already follows current — nothing to unpin`,
      );
    }
    delete intake.pin;
    assertAcyclicStepDag(dag, `unpinning intake '${name}' (follow current)`);
    return {
      operation: lock.operation_uuid,
      axis: axis.id,
      intake: resolveIntakeRecordV4(dag, intake),
    };
  });
}

/** `intake refresh` (spec §2): explicitly move a pin to the source's current
 *  revision (the recorded reason carries over). Followers resolve current
 *  automatically, so refresh applies to pins only. */
export function refreshIntakeV4(workdirDir: string, q: ScopeQuery, name: string): IntakeMutationDoc {
  return commitUnderLockV4(workdirDir, 'intake-refresh', (dag, lock) => {
    const axisRef = resolveAxisRef(dag, workdirDir, q);
    const axis = dag.axes.find((a) => a.id === axisRef.axis.id)!;
    const intake = findIntakeOn(axis, name);
    if (!intake) {
      const names = (axis.intakes ?? []).map((i) => i.name);
      throw new UsageRefusedError(
        `no such intake on axis ${axis.id}: ${name} (intakes: ${names.join(', ') || 'none'})`,
      );
    }
    if (!intake.pin) {
      throw new UsageRefusedError(
        `intake '${name}' on ${axis.id} follows current and always resolves the latest selected revision`
          + ' — refresh applies to pins only',
      );
    }
    const srcAxis = findAxisOf(dag, intake.source.axis);
    const registry = srcAxis ? findRegistryOn(srcAxis, intake.source.result) : undefined;
    const current = registry?.current_revision ?? undefined;
    if (current === undefined) {
      throw new UsageRefusedError(
        `source result '${intake.source.axis}/${intake.source.result}' has no current revision to refresh to`,
      );
    }
    if (intake.pin.revision === current) {
      throw new UsageRefusedError(
        `intake '${name}' is already pinned to the current revision ${current} — nothing to refresh`,
      );
    }
    const problem = intakeSelectionProblem(dag, axis, intake.source.axis, intake.source.result, current);
    if (problem) throw new UsageRefusedError(problem);
    intake.pin = { revision: current, reason: intake.pin.reason };
    assertAcyclicStepDag(dag, `refreshing intake '${name}' to ${current}`);
    return {
      operation: lock.operation_uuid,
      axis: axis.id,
      intake: resolveIntakeRecordV4(dag, intake),
    };
  });
}

// ---------------------------------------------------------------------------
// Read-only doctor: intake, branch-origin and continuation structure (spec §5)
// ---------------------------------------------------------------------------

/**
 * Root-scope structural findings for ticket-08 state (spec §5): broken intake
 * sources or unresolvable pins, steps referencing missing intakes, branch
 * origins naming missing axes/anchors, continuation lineage naming missing
 * peers, and hand-edited lineage cycles. The CLI refuses to create any of
 * these, so committed roots only show them after hand edits — reported,
 * never repaired. Pure: no I/O, no lock, no mutation.
 */
export function intakeFindingsV4(dag: DagFileV4): DoctorFinding[] {
  const findings: DoctorFinding[] = [];

  // Continuation lineage: missing peers + acyclicity over the lineage graph.
  const lineage = new Map<string, string>();
  for (const axis of dag.axes) {
    if (axis.continues_from !== undefined) lineage.set(axis.id, axis.continues_from);
  }
  const WHITE = 0, GREY = 1, BLACK = 2;
  const state = new Map<string, number>();
  const path: string[] = [];
  const visit = (n: string): string[] | null => {
    state.set(n, GREY);
    path.push(n);
    const next = lineage.get(n);
    if (next !== undefined) {
      const st = state.get(next) ?? WHITE;
      if (st === GREY) {
        const at = path.indexOf(next);
        return [...path.slice(at), next];
      }
      if (st === WHITE) {
        const cycle = visit(next);
        if (cycle) return cycle;
      }
    }
    path.pop();
    state.set(n, BLACK);
    return null;
  };
  for (const axis of dag.axes) {
    if (axis.continues_from !== undefined && !findAxisOf(dag, axis.continues_from)) {
      findings.push({
        code: 'CONTINUATION_SOURCE_MISSING',
        severity: 'blocker',
        scope: 'root',
        target: axis.id,
        subject: `${axis.id} continues_from ${axis.continues_from}`,
        expected: `continuation peer '${axis.continues_from}' registered`,
        actual: 'no such axis',
        reason: 'the continuation names a peer axis that does not exist',
        required_action: 'hand-edit workdir-dag.yaml (the recovery path) to fix or remove continues_from — doctor never repairs',
      });
    }
    if ((state.get(axis.id) ?? WHITE) === WHITE) {
      const cycle = visit(axis.id);
      if (cycle) {
        findings.push({
          code: 'CONTINUATION_LINEAGE_CYCLE',
          severity: 'blocker',
          scope: 'root',
          target: cycle[0],
          subject: cycle.join(' -> '),
          dependency_path: cycle,
          reason: 'continuation lineage must stay acyclic (committed roots can never create a cycle)',
          required_action: 'hand-edit workdir-dag.yaml (the recovery path) to remove the cyclic continues_from — doctor never repairs',
        });
        break; // one lineage-cycle finding is enough
      }
    }
  }

  for (const axis of dag.axes) {
    const axisId = axis.id;
    if (axis.branch_origin !== undefined) {
      const origin = axis.branch_origin;
      const originAxis = findAxisOf(dag, origin.axis);
      if (!originAxis) {
        findings.push({
          code: 'BRANCH_ORIGIN_MISSING',
          severity: 'blocker',
          scope: 'root',
          target: axisId,
          subject: `${axisId} branches from ${origin.axis}/${origin.anchor}`,
          expected: `source axis '${origin.axis}' registered`,
          actual: 'no such axis',
          reason: 'the branch origin names a source axis that does not exist',
          required_action: 'hand-edit workdir-dag.yaml (the recovery path) to fix or remove branch_origin — doctor never repairs',
        });
      } else if (!originAxis.steps.some((s) => s.id === origin.anchor)) {
        findings.push({
          code: 'BRANCH_ORIGIN_MISSING',
          severity: 'blocker',
          scope: 'root',
          target: axisId,
          subject: `${axisId} branches from ${origin.axis}/${origin.anchor}`,
          expected: `anchor step '${origin.anchor}' in ${origin.axis}`,
          actual: `no such step in ${origin.axis}`,
          reason: 'the branch origin anchor names a step that does not exist in the source axis',
          required_action: 'hand-edit workdir-dag.yaml (the recovery path) to fix or remove branch_origin — doctor never repairs',
        });
      }
    }
    for (const intake of axis.intakes ?? []) {
      const subject = `${axisId}/${intake.name} -> ${intake.source.axis}/${intake.source.result}`;
      const srcAxis = findAxisOf(dag, intake.source.axis);
      if (!srcAxis) {
        findings.push({
          code: 'INTAKE_BROKEN_REFERENCE',
          severity: 'blocker',
          scope: 'root',
          target: `${axisId}/${intake.name}`,
          subject,
          expected: `source axis '${intake.source.axis}' registered`,
          actual: 'no such axis',
          dependency_path: [`${intake.source.axis}/*`, `${axisId}/${intake.name}`],
          reason: 'the intake names a source axis that does not exist',
          required_action: 'hand-edit workdir-dag.yaml (the recovery path) to fix or remove the intake — doctor never repairs',
        });
        continue;
      }
      const registry = findRegistryOn(srcAxis, intake.source.result);
      if (!registry) {
        findings.push({
          code: 'INTAKE_BROKEN_REFERENCE',
          severity: 'blocker',
          scope: 'root',
          target: `${axisId}/${intake.name}`,
          subject,
          expected: `source result '${intake.source.axis}/${intake.source.result}' registered`,
          actual: 'no such result',
          dependency_path: [`${intake.source.axis}/${intake.source.result}`, `${axisId}/${intake.name}`],
          reason: 'the intake names a source result that is not registered',
          required_action: 'hand-edit workdir-dag.yaml (the recovery path) to fix or remove the intake — doctor never repairs',
        });
        continue;
      }
      if (intake.pin) {
        const registered = registry.revisions.some((r) => r.revision === intake.pin!.revision);
        if (!registered) {
          findings.push({
            code: 'INTAKE_PIN_REVISION_MISSING',
            severity: 'blocker',
            scope: 'root',
            target: `${axisId}/${intake.name}`,
            subject: `${axisId}/${intake.name}@${intake.pin.revision}`,
            expected: 'the pinned revision to be registered on the source result',
            actual: 'no registered revision carries this id',
            dependency_path: [`${intake.source.axis}/${intake.source.result}@${intake.pin.revision}`, `${axisId}/${intake.name}`],
            reason: 'the pin names an exact revision that is not registered',
            required_action: 'hand-edit workdir-dag.yaml (the recovery path) or re-pin: workdir intake pin '
              + `${axisId}/${intake.name} --revision r<index>:sha256:<hash> --reason <text> — doctor never repairs`,
          });
        }
      } else if (!registry.current_revision) {
        findings.push({
          code: 'INTAKE_BROKEN_REFERENCE',
          severity: 'blocker',
          scope: 'root',
          target: `${axisId}/${intake.name}`,
          subject,
          expected: 'the follower to resolve the source current revision',
          actual: 'the source result has no current revision',
          dependency_path: [`${intake.source.axis}/${intake.source.result}`, `${axisId}/${intake.name}`],
          reason: 'the follower cannot resolve — the source result has no explicit current-revision selector',
          required_action: 'hand-edit workdir-dag.yaml (the recovery path) or pin the intake: workdir intake pin '
            + `${axisId}/${intake.name} --revision r<index>:sha256:<hash> --reason <text> — doctor never repairs`,
        });
      }
    }
    for (const step of axis.steps) {
      for (const n of step.intake_inputs ?? []) {
        if (!findIntakeOn(axis, n)) {
          findings.push({
            code: 'INTAKE_INPUT_BROKEN_REFERENCE',
            severity: 'blocker',
            scope: 'root',
            target: `${axisId}/${step.id}`,
            subject: `${axisId}/${step.id} uses intake '${n}'`,
            expected: `intake '${n}' on axis ${axisId}`,
            actual: 'no such intake',
            dependency_path: [`${axisId}/${n}`, `${axisId}/${step.id}`],
            reason: 'the step consumes an intake name that does not exist on its axis',
            required_action: 'hand-edit workdir-dag.yaml (the recovery path) to fix or remove the intake input — doctor never repairs',
          });
        }
      }
    }
  }
  return findings;
}
