/**
 * Declared same-axis step handoffs (ticket 04) and their read-only freshness
 * doctor.
 *
 * Declared outputs are named bundles of step-relative member paths (spec §1
 * user story 15). Typed inputs normally reference a same-axis producer; axis
 * splits can preserve an existing handoff with an axis-qualified reference.
 * Consumers capture path/length/SHA-256 fingerprints before execution,
 * integration or publication (user story 16).
 * Missing fingerprints are unknown evidence — never fresh — and changed or
 * missing producer bytes make dependents stale through doctor findings only:
 * no synthetic revisions, no generation counters, no repair (spec §5).
 *
 * All mutations go through the ticket-01 locked commit path and revalidate
 * against the latest root inside the critical section. Doctor is a pure
 * read: no lock, no writes, no repair.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { UsageRefusedError } from './contract.ts';
import { commitUnderLockV4, resolveFreshStep, type ScopeQuery } from './v4.ts';
import { intakeProducerOfV4 } from './intakes.ts';
import { todayStamp } from './mutate.ts';
import { isValidStepReference, resolveStepReference, stepReference } from './step-reference.ts';
import {
  SlugSchema,
  type DagFileV4,
  type DeclaredOutput,
  type InputFingerprint,
  type StepSpecV4,
  type TypedInput,
} from './schema.ts';

const declaredOutputsOf = (s: StepSpecV4): DeclaredOutput[] => s.declared_outputs ?? [];
const typedInputsOf = (s: StepSpecV4): TypedInput[] => s.typed_inputs ?? [];

/**
 * Spec §3 member-path shape rules applied to declared output members and
 * published member/contract file names: relative UTF-8 NFC with `/`
 * separators — no backslash, absolute or drive paths, no `..` or empty
 * segments, no Windows device names, no trailing dots/spaces, and no
 * case-insensitive collisions within one bundle. Returns the problem
 * description or null. Shared by declared-output validation (ticket 04) and
 * publication (ticket 05).
 */
export function memberPathProblem(member: string, bundle: readonly string[]): string | null {
  if (member.length === 0) return 'empty member path';
  if (member.normalize('NFC') !== member) return 'path is not NFC-normalized';
  if (member.includes('\\')) return `backslash separator (use '/')`;
  if (member.startsWith('/')) return 'absolute path';
  if (/^[a-zA-Z]:/.test(member)) return 'absolute path (drive prefix)';
  const segments = member.split('/');
  if (segments.some((seg) => seg.length === 0)) return 'empty path segment';
  if (segments.includes('..')) return "'..' segment";
  for (const seg of segments) {
    if (/[. ]$/.test(seg)) return `segment '${seg}' ends with a dot or space`;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..+)?$/i.test(seg)) {
      return `segment '${seg}' is a Windows device name`;
    }
  }
  const lower = member.toLowerCase();
  if (bundle.some((m) => m !== member && m.toLowerCase() === lower)) {
    return 'case-insensitive collision within the declared members';
  }
  return null;
}

interface ParsedUse {
  axis: string;
  step: string;
  output: string;
}

/**
 * `<producer-step>:<output-name>` grammar for --use / --rm-use values.
 * A bare producer ID is relative to the consumer's axis.
 */
function parseUseSpec(raw: string, axisId: string): ParsedUse {
  const colon = raw.indexOf(':');
  if (colon <= 0 || colon === raw.length - 1) {
    throw new UsageRefusedError(
      `invalid typed input '${raw}' — use <producer-step>:<output-name> (both non-empty)`,
    );
  }
  const stepPart = raw.slice(0, colon);
  const output = raw.slice(colon + 1);
  if (!SlugSchema.safeParse(output).success) {
    throw new UsageRefusedError(
      `invalid declared output name '${output}' in typed input '${raw}' — output names are lowercase slugs (a-z, 0-9, hyphens)`,
    );
  }
  return { ...stepReference(axisId, stepPart), output };
}

function matchesTypedInput(axisId: string, input: TypedInput, use: ParsedUse): boolean {
  if (input.output !== use.output) return false;
  const ref = stepReference(axisId, input.step);
  return ref.axis === use.axis && ref.step === use.step;
}

/** Canonical workdir-root-relative path of one producer member as observed by
 *  the consumer (the producer step's registered path joined with the member;
 *  a converted root-level step at '.' contributes no prefix). */
function canonicalMemberPath(producerPath: string, member: string): string {
  return producerPath === '.' ? member : `${producerPath}/${member}`;
}

/** Length + SHA-256 digest of producer bytes — the observable fingerprint core. */
interface ByteDigest {
  length: number;
  sha256: string;
}

function digestBytes(bytes: Buffer): ByteDigest {
  return { length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

// ---------------------------------------------------------------------------
// step io: strings (legacy verbatim) + declared outputs + typed inputs
// ---------------------------------------------------------------------------

export interface StepIoResult {
  axis: string;
  step: string;
  path: string;
  inputs: string[];
  outputs: string[];
  adhoc_outputs: string[];
  declared_outputs?: DeclaredOutput[];
  typed_inputs?: TypedInput[];
  /** Names of the consumer axis's intakes this step consumes (ticket 08). */
  intake_inputs?: string[];
  operation: string;
}

export interface StepIoOptions {
  /** Legacy string inputs/outputs/adhoc outputs — preserved verbatim, never
   *  reinterpreted as typed handoffs. */
  inputs?: string[];
  outputs?: string[];
  adhoc?: string[];
  rm?: string[];
  /** --output/--members: declare the named output, or replace its members. */
  declareOutput?: { name: string; members: string[] };
  /** --rm-output: remove a declared output (refused while referenced). */
  rmOutput?: string;
  /** --use raw `<producer-step>:<output>` values to add. */
  uses?: string[];
  /** --rm-use raw `<producer-step>:<output>` values, including migrated AXIS/STEP references. */
  rmUses?: string[];
  /** --use-intake intake names to add (ticket 08): the step consumes the
   *  named intakes of its own axis; the actual cross-axis producer is the
   *  resolved revision's producing step. */
  useIntakes?: string[];
  /** --rm-use-intake intake names to remove. */
  rmUseIntakes?: string[];
}

/**
 * The public `step io` mutation (spec §8): one locked commit applying legacy
 * string lists plus ticket-04 declared outputs and typed same-axis inputs.
 * Every declaration validates against the latest root inside the lock; a
 * typed input that would close a step-DAG cycle refuses without commit.
 */
export function stepIoV4(workdirDir: string, q: ScopeQuery, opts: StepIoOptions): StepIoResult {
  return commitUnderLockV4(workdirDir, 'step-io', (dag, lock) => {
    const { axis, step } = resolveFreshStep(dag, workdirDir, q);
    const target = axis.steps.find((s) => s.id === step.id)!;

    // Legacy string lists — byte-identical semantics to the pre-v4 io command.
    const rm = new Set(opts.rm ?? []);
    const applyStrings = (list: string[], add?: string[]) => [
      ...list.filter((p) => !rm.has(p)),
      ...(add ?? []).filter((p) => !list.includes(p) && !rm.has(p)),
    ];
    if (
      opts.inputs !== undefined || opts.outputs !== undefined
      || opts.adhoc !== undefined || opts.rm !== undefined
    ) {
      target.inputs = applyStrings(target.inputs, opts.inputs);
      target.outputs = applyStrings(target.outputs, opts.outputs);
      target.adhoc_outputs = applyStrings(target.adhoc_outputs, opts.adhoc);
    }

    if (opts.rmOutput !== undefined) {
      const outputs = declaredOutputsOf(target);
      if (!outputs.some((d) => d.name === opts.rmOutput)) {
        throw new UsageRefusedError(
          `no such declared output '${opts.rmOutput}' on ${axis.id}/${target.id}`
            + ` (declared: ${outputs.map((d) => d.name).join(', ') || 'none'})`,
        );
      }
      const removed = { axis: axis.id, step: target.id, output: opts.rmOutput };
      const consumers: string[] = [];
      if (isValidStepReference(removed)) {
        for (const consumerAxis of dag.axes) {
          for (const consumer of consumerAxis.steps) {
            if (typedInputsOf(consumer).some((t) => matchesTypedInput(consumerAxis.id, t, removed))) {
              consumers.push(`${consumerAxis.id}/${consumer.id}`);
            }
          }
        }
      }
      if (consumers.length > 0) {
        throw new UsageRefusedError(
          `declared output '${opts.rmOutput}' on ${axis.id}/${target.id} is referenced by typed inputs of`
            + ` ${consumers.join(', ')} — remove those typed inputs first (--rm-use)`,
        );
      }
      const rest = outputs.filter((d) => d.name !== opts.rmOutput);
      if (rest.length === 0) delete target.declared_outputs;
      else target.declared_outputs = rest;
    }

    if (opts.declareOutput !== undefined) {
      const { name, members } = opts.declareOutput;
      if (!SlugSchema.safeParse(name).success) {
        throw new UsageRefusedError(
          `invalid declared output name '${name}' — use lowercase ASCII slugs (a-z, 0-9, hyphens; starts with a letter or digit)`,
        );
      }
      const deduped = [...new Set(members)];
      if (deduped.length === 0) {
        throw new UsageRefusedError(
          `declared output '${name}' needs at least one member path (--members <paths>)`,
        );
      }
      for (const member of deduped) {
        const problem = memberPathProblem(member, deduped);
        if (problem) {
          throw new UsageRefusedError(`invalid member path '${member}' for declared output '${name}': ${problem}`);
        }
      }
      // Stable names: re-declaring an existing output replaces its members.
      const outputs = declaredOutputsOf(target);
      const existing = outputs.find((d) => d.name === name);
      if (existing) existing.members = deduped;
      else target.declared_outputs = [...outputs, { name, members: deduped }];
    }

    if (opts.uses !== undefined && opts.uses.length > 0) {
      for (const raw of opts.uses) {
        const use = parseUseSpec(raw, axis.id);
        if (!isValidStepReference(use)) {
          throw new UsageRefusedError(`invalid producer in typed input '${raw}' — use STEP or AXIS/STEP`);
        }
        if (use.axis !== axis.id) {
          throw new UsageRefusedError(
            `typed input '${raw}' must name a producer in the same axis (${axis.id})`
              + ' — cross-axis consumption goes through named intakes, not typed step inputs',
          );
        }
        const producer = axis.steps.find((s) => s.id === use.step);
        if (!producer) {
          throw new UsageRefusedError(
            `no such producer step in axis ${axis.id}: ${use.step}`
              + ` (steps: ${axis.steps.map((s) => s.id).join(', ') || 'none'})`,
          );
        }
        const producerOutputs = declaredOutputsOf(producer);
        if (!producerOutputs.some((d) => d.name === use.output)) {
          throw new UsageRefusedError(
            `producer ${axis.id}/${producer.id} declares no output '${use.output}'`
              + ` (declared: ${producerOutputs.map((d) => d.name).join(', ') || 'none'})`
              + ` — declare it first: workdir step io ${axis.id}/${producer.id} --output ${use.output} --members <paths>`,
          );
        }
        const inputs = typedInputsOf(target);
        if (!inputs.some((t) => matchesTypedInput(axis.id, t, use))) {
          target.typed_inputs = [...inputs, { step: use.step, output: use.output, fingerprints: [] }];
        }
      }
      // Full step-DAG check across axes (spec §1 user story 13): valid
      // backward references stay accepted, cycles refuse without commit.
      assertAcyclicStepDag(dag, 'declared handoff');
    }

    if (opts.rmUses !== undefined && opts.rmUses.length > 0) {
      for (const raw of opts.rmUses) {
        const use = parseUseSpec(raw, axis.id);
        const inputs = typedInputsOf(target);
        const rest = inputs.filter((t) => !matchesTypedInput(axis.id, t, use));
        if (rest.length === inputs.length) {
          throw new UsageRefusedError(
            `no such typed input '${raw}' on ${axis.id}/${target.id}`
              + ` (typed inputs: ${inputs.map((t) => `${t.step}:${t.output}`).join(', ') || 'none'})`,
          );
        }
        if (rest.length === 0) delete target.typed_inputs;
        else target.typed_inputs = rest;
      }
    }

    // Ticket-08: consuming steps reference intake names (cross-axis inputs).
    // Adding one runs the full cross-axis step-DAG cycle check; removal is
    // bookkeeping only.
    if (opts.useIntakes !== undefined && opts.useIntakes.length > 0) {
      const axisIntakes = new Set((axis.intakes ?? []).map((i) => i.name));
      const current = new Set(target.intake_inputs ?? []);
      for (const raw of opts.useIntakes) {
        if (!SlugSchema.safeParse(raw).success) {
          throw new UsageRefusedError(
            `invalid intake name '${raw}' — intake names are lowercase ASCII slugs (a-z, 0-9, hyphens)`,
          );
        }
        if (!axisIntakes.has(raw)) {
          const names = [...axisIntakes];
          throw new UsageRefusedError(
            `no such intake on axis ${axis.id}: ${raw} (intakes: ${names.join(', ') || 'none'})`
              + ` — add it first: workdir intake add ${raw} --from AXIS/RESULT`,
          );
        }
        current.add(raw);
      }
      target.intake_inputs = [...current];
      assertAcyclicStepDag(dag, `consuming intake '${opts.useIntakes.join(', ')}'`);
    }

    if (opts.rmUseIntakes !== undefined && opts.rmUseIntakes.length > 0) {
      const current = target.intake_inputs ?? [];
      for (const raw of opts.rmUseIntakes) {
        if (!current.includes(raw)) {
          throw new UsageRefusedError(
            `no such intake input '${raw}' on ${axis.id}/${target.id}`
              + ` (intake inputs: ${current.join(', ') || 'none'})`,
          );
        }
      }
      const rest = current.filter((n) => !opts.rmUseIntakes!.includes(n));
      if (rest.length === 0) delete target.intake_inputs;
      else target.intake_inputs = rest;
    }

    target.updated = todayStamp();
    const result: StepIoResult = {
      axis: axis.id,
      step: target.id,
      path: target.path,
      inputs: target.inputs,
      outputs: target.outputs,
      adhoc_outputs: target.adhoc_outputs,
      operation: lock.operation_uuid,
    };
    if (target.declared_outputs !== undefined && target.declared_outputs.length > 0) {
      result.declared_outputs = target.declared_outputs;
    }
    if (target.typed_inputs !== undefined && target.typed_inputs.length > 0) {
      result.typed_inputs = target.typed_inputs;
    }
    if (target.intake_inputs !== undefined && target.intake_inputs.length > 0) {
      result.intake_inputs = target.intake_inputs;
    }
    return result;
  });
}

// ---------------------------------------------------------------------------
// Fingerprint capture
// ---------------------------------------------------------------------------

export interface CaptureResult {
  axis: string;
  step: string;
  path: string;
  /** Member fingerprints recorded across all typed inputs. */
  captured: number;
  typed_inputs: TypedInput[];
  operation: string;
}

/**
 * Record consumer-observed canonical path/length/SHA-256 fingerprints for
 * every typed input from the producer bytes currently on disk (spec §1:
 * before execution, integration or publication). All-or-nothing: any missing
 * producer member refuses the whole capture without commit. Re-capturing
 * replaces the recorded fingerprints with the current bytes.
 */
export function captureTypedInputsV4(workdirDir: string, q: ScopeQuery): CaptureResult {
  return commitUnderLockV4(workdirDir, 'step-capture', (dag, lock) => {
    const { axis, step } = resolveFreshStep(dag, workdirDir, q);
    const target = axis.steps.find((s) => s.id === step.id)!;
    const inputs = typedInputsOf(target);
    if (inputs.length === 0) {
      throw new UsageRefusedError(
        `${axis.id}/${target.id} declares no typed inputs — declare one first:`
          + ' workdir step io --use <producer-step>:<output-name>',
      );
    }
    let captured = 0;
    for (const t of inputs) {
      const resolved = resolveStepReference(dag, axis.id, t.step);
      if (!resolved) {
        throw new UsageRefusedError(
          `typed input ${t.step}:${t.output} on ${axis.id}/${target.id} does not resolve to a producer step`
            + ' — fix or remove it (--rm-use) before capturing fingerprints',
        );
      }
      const { axis: producerAxis, step: producer } = resolved;
      const output = declaredOutputsOf(producer).find((d) => d.name === t.output);
      if (!output) {
        throw new UsageRefusedError(
          `producer ${producerAxis.id}/${producer.id} declares no output '${t.output}' — nothing to capture`
            + ` for the typed input ${t.step}:${t.output}`,
        );
      }
      const fingerprints: InputFingerprint[] = [];
      for (const member of output.members) {
        const canon = canonicalMemberPath(producer.path, member);
        const abs = join(workdirDir, ...canon.split('/'));
        let stat: Stats;
        try {
          stat = statSync(abs);
        } catch {
          throw new UsageRefusedError(
            `producer member missing on disk: ${canon} (typed input ${t.step}:${t.output})`
              + ' — capture records fingerprints only for existing bytes',
          );
        }
        if (!stat.isFile()) {
          throw new UsageRefusedError(
            `producer member is not a file: ${canon} (typed input ${t.step}:${t.output})`,
          );
        }
        const bytes = readFileSync(abs);
        const digest = digestBytes(bytes);
        fingerprints.push({ path: canon, length: digest.length, sha256: digest.sha256 });
      }
      fingerprints.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      t.fingerprints = fingerprints;
      captured += fingerprints.length;
    }
    target.updated = todayStamp();
    return {
      axis: axis.id,
      step: target.id,
      path: target.path,
      captured,
      typed_inputs: inputs,
      operation: lock.operation_uuid,
    };
  });
}

// ---------------------------------------------------------------------------
// Full step-DAG cycle checking (spec §1 user story 13)
// ---------------------------------------------------------------------------

/**
 * Full step-DAG cycle check across axes (spec §1 user story 13). Nodes are
 * `AXIS/STEP` identities; edges run producer -> consumer for every typed
 * input whose producer resolves, including handoffs retained by a split,
 * plus one edge per step `intake_inputs` entry (ticket 08): the intake resolves
 * to the current (follower) or pinned revision, and its producing step — possibly
 * on another axis — is the edge's producer. Unresolvable references are
 * doctor findings, never silent edges. Creation-order numbering is never
 * consulted: a later-numbered step feeding an earlier one stays a valid
 * backward reference (including valid earlier-A→B→later-A chains across
 * axes). Returns one cycle as `[n0, n1, …, n0]`, or null.
 */
function findStepCycle(dag: DagFileV4): string[] | null {
  const node = (axisId: string, stepId: string) => `${axisId}/${stepId}`;
  const adj = new Map<string, string[]>();
  for (const axis of dag.axes) {
    for (const step of axis.steps) adj.set(node(axis.id, step.id), []);
  }
  for (const axis of dag.axes) {
    for (const step of axis.steps) {
      const consumer = node(axis.id, step.id);
      for (const t of typedInputsOf(step)) {
        const ref = stepReference(axis.id, t.step);
        if (!isValidStepReference(ref)) continue;
        adj.get(node(ref.axis, ref.step))?.push(consumer);
      }
      // Cross-axis intake edges: resolved revision's producing step -> this step.
      for (const name of step.intake_inputs ?? []) {
        const producer = intakeProducerOfV4(dag, axis.id, name);
        if (producer) adj.get(node(producer.axis, producer.step))?.push(consumer);
      }
    }
  }
  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const state = new Map<string, number>();
  const path: string[] = [];
  const visit = (n: string): string[] | null => {
    state.set(n, GREY);
    path.push(n);
    for (const next of adj.get(n) ?? []) {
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
  for (const n of adj.keys()) {
    if ((state.get(n) ?? WHITE) === WHITE) {
      const cycle = visit(n);
      if (cycle) return cycle;
    }
  }
  return null;
}

/**
 * Shared guard for every mutation that can change step-DAG edges: typed
 * handoffs and intake inputs (step io), and any resolution change that moves
 * an intake's producer (publication advancing current, explicit selection,
 * pin/follow/refresh). Runs on the mutated in-lock root and refuses the whole
 * commit when a cycle would appear (spec §1 user story 13).
 */
export function assertAcyclicStepDag(dag: DagFileV4, context: string): void {
  const cycle = findStepCycle(dag);
  if (cycle) {
    throw new UsageRefusedError(`${context} would create a step-DAG cycle: ${cycle.join(' -> ')}`);
  }
}

// ---------------------------------------------------------------------------
// Read-only doctor (root scope — ticket 09 adds axis/delivery scopes)
// ---------------------------------------------------------------------------

export type FindingCode =
  | 'STEP_INPUT_UNKNOWN_EVIDENCE'
  | 'STEP_INPUT_STALE'
  | 'STEP_INPUT_BROKEN_REFERENCE'
  | 'STEP_DAG_CYCLE'
  // ticket-05 publication integrity and registry references
  | 'PUBLICATION_MISSING_BYTES'
  | 'PUBLICATION_CHANGED_BYTES'
  | 'PUBLICATION_UNEXPECTED_BYTES'
  | 'PUBLICATION_UNREGISTERED_DIRECTORY'
  | 'RESULT_CURRENT_REVISION_MISSING'
  | 'RESULT_SUPERSEDED_TARGET_MISSING'
  // ticket-08 intakes, branch origins and continuation lineage
  | 'INTAKE_BROKEN_REFERENCE'
  | 'INTAKE_PIN_REVISION_MISSING'
  | 'INTAKE_INPUT_BROKEN_REFERENCE'
  | 'BRANCH_ORIGIN_MISSING'
  | 'CONTINUATION_SOURCE_MISSING'
  | 'CONTINUATION_LINEAGE_CYCLE'
  // Advisory working-tree repair after an axis move; never a readiness gate.
  | 'AXIS_REPLAYABILITY_DIRTY'
  // ticket-06 verification evidence chains
  | 'VERIFICATION_RECORD_MISSING'
  | 'VERIFICATION_FAILED'
  | 'VERIFICATION_RECORD_MISSING_BYTES'
  | 'VERIFICATION_RECORD_CHANGED_BYTES'
  | 'VERIFICATION_RECORD_UNEXPECTED'
  | 'VERIFICATION_EVIDENCE_MISSING_BYTES'
  | 'VERIFICATION_EVIDENCE_CHANGED_BYTES'
  | 'VERIFICATION_EVIDENCE_UNEXPECTED'
  // ticket-07 human review provenance, intake snapshots and reconciliation
  | 'REVIEW_SOURCE_RESULT_MISSING'
  | 'REVIEW_SOURCE_REVISION_MISSING'
  | 'REVIEW_MEMBER_NOT_IN_SOURCE'
  | 'REVIEW_MISSING_BYTES'
  | 'REVIEW_INTAKE_MISSING_BYTES'
  | 'REVIEW_INTAKE_CHANGED_BYTES'
  | 'REVIEW_INTAKE_UNEXPECTED_BYTES'
  | 'REVIEW_DISPOSITION_UNKNOWN_MEMBER'
  | 'REVIEW_LIVE_DRIFT'
  | 'REVIEW_UNREGISTERED_DIRECTORY'
  // ticket-09 scoped diagnosis: reconciliation visibility and root-cause links
  | 'REVIEW_INTAKE_UNRESOLVED'
  // ticket-10 integrations and managed delivery
  | 'DELIVERY_TARGET_BROKEN_REFERENCE'
  | 'DELIVERY_UNINTEGRATED'
  | 'DELIVERY_INTEGRATION_STALE'
  | 'DELIVERY_REVIEW_MISSING'
  | 'DELIVERY_REVIEW_UNRESOLVED';

/** A structured root-cause link (spec §5): one upstream finding that caused
 *  this finding, identified by its stable code and subject (plus path when
 *  the cause is byte-scoped). Findings on the first node of a dependency
 *  path cause the dependent finding — cascaded causes stay linkable to the
 *  earliest visible cause instead of being re-interpreted from prose. */
export interface FindingCause {
  code: FindingCode;
  target: string;
  subject: string;
  path?: string;
}

/** Structured finding per spec §5/§8: stable code, severity, scope/target,
 *  canonical subject/path, expected vs actual where applicable, dependency
 *  path, reason and required action. Doctor findings never mutate anything.
 *  Advisory warnings and informational findings may accompany exit 0 —
 *  only blocker severity gates readiness and command success. */
export interface DoctorFinding {
  code: FindingCode;
  severity: 'blocker' | 'warning' | 'informational';
  scope: 'root';
  /** The dependent (consumer) step, or the cycle entry node. */
  target: string;
  /** The handoff (`AXIS/STEP:OUTPUT`) or the cycle path. */
  subject: string;
  path?: string;
  expected?: string;
  actual?: string;
  dependency_path?: string[];
  reason: string;
  required_action: string;
  /** Upstream findings that caused this one (ticket 09) — present only when
   *  a finding on the first dependency-path node was reported in scope. */
  root_causes?: FindingCause[];
}

const captureAction = (consumer: string) =>
  `workdir step io ${consumer} --capture`;

/**
 * Root-scope doctor findings for declared handoffs (ticket 04). Read-only:
 * producer bytes are read and hashed, nothing is written, no lock is taken,
 * no repair, recomputation or revision synthesis happens. Legacy string
 * inputs/outputs are opaque historical values and are never checked here.
 */
export function doctorFindingsV4(dag: DagFileV4, workdirDir: string): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  for (const axis of dag.axes) {
    for (const step of axis.steps) {
      for (const t of typedInputsOf(step)) {
        const consumer = `${axis.id}/${step.id}`;
        const producerRef = t.step.includes('/') ? t.step : `${axis.id}/${t.step}`;
        const subject = `${producerRef}:${t.output}`;
        const producer = resolveStepReference(dag, axis.id, t.step)?.step;
        if (!producer) {
          const ref = stepReference(axis.id, t.step);
          findings.push({
            code: 'STEP_INPUT_BROKEN_REFERENCE',
            severity: 'blocker',
            scope: 'root',
            target: consumer,
            subject,
            dependency_path: [consumer],
            reason: !isValidStepReference(ref)
              ? `invalid typed input producer reference '${t.step}' — expected STEP or AXIS/STEP`
              : `typed input names producer step '${ref.step}' which does not exist in axis '${ref.axis}'`,
            required_action: `fix or remove the typed input: workdir step io ${consumer} --rm-use ${t.step}:${t.output}`,
          });
          continue;
        }
        const output = declaredOutputsOf(producer).find((d) => d.name === t.output);
        if (!output) {
          findings.push({
            code: 'STEP_INPUT_BROKEN_REFERENCE',
            severity: 'blocker',
            scope: 'root',
            target: consumer,
            subject,
            dependency_path: [producerRef, consumer],
            reason: `producer ${producerRef} declares no output '${t.output}'`,
            required_action: `fix or remove the typed input: workdir step io ${consumer} --rm-use ${t.step}:${t.output}`,
          });
          continue;
        }
        if (t.fingerprints.length === 0) {
          findings.push({
            code: 'STEP_INPUT_UNKNOWN_EVIDENCE',
            severity: 'blocker',
            scope: 'root',
            target: consumer,
            subject,
            dependency_path: [producerRef, consumer],
            reason: 'consumer recorded no fingerprints — the handoff is unknown evidence, never fresh',
            required_action: captureAction(consumer),
          });
          continue;
        }
        // Freshness: recorded fingerprints against current producer bytes.
        const byPath = new Map(t.fingerprints.map((f) => [f.path, f]));
        const currentPaths = new Set<string>();
        for (const member of output.members) {
          const canon = canonicalMemberPath(producer.path, member);
          currentPaths.add(canon);
          const fp = byPath.get(canon);
          if (!fp) {
            findings.push({
              code: 'STEP_INPUT_STALE',
              severity: 'blocker',
              scope: 'root',
              target: consumer,
              subject,
              path: canon,
              actual: 'no fingerprint recorded for this producer member',
              dependency_path: [producerRef, consumer],
              reason: 'producer bundle changed: the member is not covered by the recorded fingerprints',
              required_action: captureAction(consumer),
            });
            continue;
          }
          const abs = join(workdirDir, ...canon.split('/'));
          let stat: Stats;
          try {
            stat = statSync(abs);
          } catch {
            findings.push({
              code: 'STEP_INPUT_STALE',
              severity: 'blocker',
              scope: 'root',
              target: consumer,
              subject,
              path: canon,
              expected: `sha256:${fp.sha256} length ${fp.length}`,
              actual: 'missing',
              dependency_path: [producerRef, consumer],
              reason: 'producer bytes are missing after the consumer recorded its fingerprints',
              required_action: captureAction(consumer),
            });
            continue;
          }
          if (!stat.isFile()) {
            findings.push({
              code: 'STEP_INPUT_STALE',
              severity: 'blocker',
              scope: 'root',
              target: consumer,
              subject,
              path: canon,
              expected: `sha256:${fp.sha256} length ${fp.length}`,
              actual: 'not a file',
              dependency_path: [producerRef, consumer],
              reason: 'producer member is no longer a regular file',
              required_action: captureAction(consumer),
            });
            continue;
          }
          const bytes = readFileSync(abs);
          const digest = digestBytes(bytes);
          if (digest.sha256 !== fp.sha256 || digest.length !== fp.length) {
            findings.push({
              code: 'STEP_INPUT_STALE',
              severity: 'blocker',
              scope: 'root',
              target: consumer,
              subject,
              path: canon,
              expected: `sha256:${fp.sha256} length ${fp.length}`,
              actual: `sha256:${digest.sha256} length ${digest.length}`,
              dependency_path: [producerRef, consumer],
              reason: 'producer bytes changed after the consumer recorded its fingerprints',
              required_action: captureAction(consumer),
            });
          }
        }
        for (const fp of t.fingerprints) {
          if (!currentPaths.has(fp.path)) {
            findings.push({
              code: 'STEP_INPUT_STALE',
              severity: 'blocker',
              scope: 'root',
              target: consumer,
              subject,
              path: fp.path,
              actual: 'producer no longer declares this member in the referenced output',
              dependency_path: [producerRef, consumer],
              reason: 'producer bundle changed: a recorded member was removed from the declared output',
              required_action: captureAction(consumer),
            });
          }
        }
      }
    }
  }
  // Hand-edited cycles: the CLI refuses to create them, so a committed cycle
  // means the dag was edited by hand — reported, never repaired.
  const cycle = findStepCycle(dag);
  if (cycle) {
    findings.push({
      code: 'STEP_DAG_CYCLE',
      severity: 'blocker',
      scope: 'root',
      target: cycle[0],
      subject: cycle.join(' -> '),
      dependency_path: cycle.slice(0, -1),
      reason: 'the step DAG contains a cycle through typed handoff edges (committed roots can never create one)',
      required_action:
        'hand-edit workdir-dag.yaml (the recovery path) to remove a cyclic typed input — doctor never repairs',
    });
  }
  return findings;
}
