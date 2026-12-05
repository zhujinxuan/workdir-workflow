/**
 * Integrations, delivery targets and managed delivery (ticket 10, spec §2/§5/§6).
 *
 * An integration is an immutable exact-input→output record on an explicit
 * integration step: the exact resolved intake revisions and/or unpublished
 * handoff fingerprints the step consumed, bound to one exact published output
 * revision. Historical integrations are never rewritten — changed expected
 * inputs require a new output revision and a new integration.
 *
 * Delivery targets are root-level stable names mapped to `{axis, result}`,
 * optionally pinned to an exact revision with a reason, with an optional
 * `review_required` policy. Targets are always explicit: they are never
 * inferred from newest state or continuation lineage, and a follower never
 * falls back to an older integrated revision.
 *
 * Readiness is derived on every doctor, show or gate run — never persisted.
 * `unintegrated` means the selected output lacks an exact integration;
 * `stale` means the integration exists but a followed intake moved, a pinned
 * expectation changed or an unpublished fingerprint no longer matches the
 * producer bytes. Integrity, verification, unknown-evidence and review
 * blockers remain separate classes shared with the doctor (spec §5).
 *
 * Managed delivery (spec §6) gates first, stages the complete artifact set
 * privately, rechecks every expectation under the lock, installs the complete
 * delivery at its final path before registering the immutable delivery record
 * (registry-last), and records the exact integration identity plus delivered
 * member path/length/SHA-256 descriptors. The record is audit evidence, not a
 * readiness stamp — arbitrary manual copying stays outside managed gating.
 *
 * Exit contract (spec §8): a refused gate exits 1 without delivery commit;
 * expectation drift under the lock is a stale-precondition non-commit (exit
 * 3); lock timeouts exit 3; usage and selection refusals exit 2.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, type Dirent, type Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { UsageRefusedError } from './contract.ts';
import { findAxisOrRefuse } from './refusals.ts';
import { StalePreconditionError } from './lock.ts';
import { commitUnderLockV4, readDagV4OrThrow, resolveStepRef, type ScopeQuery } from './v4.ts';
import { isPublicationManifest, parseResultSelector, type ByteDescriptor, type PublicationManifest } from './results.ts';
import { jcsStringify, sha256Hex } from './canonical.ts';
import { scopedDiagnosisV4 } from './doctor.ts';
import type { DoctorFinding } from './handoffs.ts';
import { findAxisOf, findRegistryOn, resolveIntakeRecordV4 } from './intakes.ts';
import { resolveStepReference } from './step-reference.ts';
import {
  SlugSchema,
  type AxisSpec,
  type DagFileV4,
  type DeliveryRecord,
  type DeliveryTarget,
  type IntegrationInput,
  type IntegrationRecord,
  type InputFingerprint,
  type ResultRegistry,
  type ResultRevision,
  type StepSpecV4,
} from './schema.ts';

/** The managed gate refused the delivery (spec exit 1): no commit, findings
 *  attached. The CLI renders the shared findings model and exits 1. */
export class GateBlockedError extends Error {
  constructor(
    readonly blockers: number,
    readonly findings: DoctorFinding[],
  ) {
    super(`managed delivery blocked by ${blockers} gate finding(s) — no delivery was committed`);
  }
}

const DELIVERIES_DIR = 'deliveries';
const DELIVERY_DIR_PREFIX = 'delivery-';
const STAGING_PREFIX = '.staging-';
const MEMBERS_DIR = 'members';
const MANIFEST_NAME = 'manifest.json';

/** Controlled interruption (ticket 11): WORKDIR_DELIVER_CRASH_POINT=staging
 *  kills the process (exit 90) mid-staging — a true death that skips the
 *  non-commit cleanup, leaving precisely the private staging orphan a crashed
 *  delivery leaves. The 'after-install' interruption below throws instead (a
 *  non-commit whose installed bundle stays unregistered). Test instrumentation
 *  only. */
function crashPoint(point: 'staging'): void {
  if (process.env.WORKDIR_DELIVER_CRASH_POINT === point) process.exit(90);
}

/** Controlled interruption for `workdir integrate` (ticket 11):
 *  WORKDIR_INTEGRATE_CRASH_POINT='before-register' kills the process before
 *  the locked registration (the published output stays visible and
 *  unintegrated); 'after-register' kills it after the atomic root replacement
 *  (the integration is completely registered). Test instrumentation only. */
function integrateCrashPoint(point: 'before-register' | 'after-register'): void {
  if (process.env.WORKDIR_INTEGRATE_CRASH_POINT === point) process.exit(90);
}

const byFingerprintPath = (a: InputFingerprint, b: InputFingerprint): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const byDescriptorPath = (a: ByteDescriptor, b: ByteDescriptor): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/** Directories of dir, names only; [] when dir is absent. */
function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e: Dirent) => e.isDirectory())
      .map((e: Dirent) => e.name);
  } catch {
    return [];
  }
}

/** Read one registered revision's canonical manifest for delivery staging:
 *  null when missing, changed or malformed — the shared integrity findings
 *  own that corruption and gate the delivery before staging happens. */
function readDeliveryManifest(workdirDir: string, rev: ResultRevision): PublicationManifest | null {
  const abs = join(workdirDir, ...rev.path.split('/'), MANIFEST_NAME);
  if (!existsSync(abs)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(abs, 'utf8'));
    if (sha256Hex(Buffer.from(jcsStringify(parsed), 'utf8')) !== rev.manifest_sha256) return null;
    return isPublicationManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Lookups shared by the gate, the doctor scope and the CLI
// ---------------------------------------------------------------------------

export function findDeliveryTargetV4(dag: DagFileV4, name: string): DeliveryTarget | undefined {
  return (dag.delivery_targets ?? []).find((t) => t.name === name);
}

/** The integration bound to one exact output revision — at most one exists
 *  (integrations are immutable; the parser refuses duplicates as drift). */
export function findIntegrationV4(
  dag: DagFileV4,
  axisId: string,
  result: string,
  revision: string,
): { step: StepSpecV4; record: IntegrationRecord } | undefined {
  const axis = findAxisOf(dag, axisId);
  if (!axis) return undefined;
  for (const step of axis.steps) {
    const record = (step.integrations ?? []).find(
      (i) => i.output.result === result && i.output.revision === revision,
    );
    if (record) return { step, record };
  }
  return undefined;
}

export interface DeliverySelection {
  target: DeliveryTarget;
  axis?: AxisSpec;
  registry?: ResultRegistry;
  /** The exact selected revision (undefined when the target cannot resolve). */
  revision?: string;
  basis?: 'pin' | 'current';
  /** Set when the target cannot resolve — a structural finding, never a crash. */
  problem?: string;
}

/**
 * Resolve one delivery target against the root dag: pins resolve their exact
 * revision; followers resolve the source result's explicit current revision.
 * Unresolvable targets return a problem — the shared findings model reports
 * them, delivery refuses to commit.
 */
export function resolveDeliveryTargetV4(dag: DagFileV4, target: DeliveryTarget): DeliverySelection {
  const out: DeliverySelection = { target };
  const axis = findAxisOf(dag, target.axis);
  if (!axis) {
    out.problem = `axis '${target.axis}' does not exist`;
    return out;
  }
  out.axis = axis;
  const registry = findRegistryOn(axis, target.result);
  if (!registry) {
    out.problem = `result '${target.axis}/${target.result}' is not registered`;
    return out;
  }
  out.registry = registry;
  if (registry.superseded_by) {
    out.problem = `result '${target.axis}/${target.result}' is superseded by '${registry.superseded_by}'`
      + ' — targets bind the corrected result';
    return out;
  }
  if (target.pin) {
    if (!registry.revisions.some((r) => r.revision === target.pin!.revision)) {
      out.problem = `pinned revision ${target.pin.revision} is not registered on '${target.axis}/${target.result}'`;
      return out;
    }
    out.revision = target.pin.revision;
    out.basis = 'pin';
    return out;
  }
  if (!registry.current_revision) {
    out.problem = `result '${target.axis}/${target.result}' has no current revision`;
    return out;
  }
  out.revision = registry.current_revision;
  out.basis = 'current';
  return out;
}

// ---------------------------------------------------------------------------
// Delivery findings — unintegrated, stale and required-review classes
// ---------------------------------------------------------------------------

/** Common header of one delivery finding: blocker severity, root scope, the
 *  target result and the selected revision as the canonical subject. */
const deliveryFinding = (
  code: DoctorFinding['code'],
  targetResult: string,
  subject: string,
): Pick<DoctorFinding, 'code' | 'severity' | 'scope' | 'target' | 'subject'> => ({
  code,
  severity: 'blocker',
  scope: 'root',
  target: targetResult,
  subject,
});

/** Why the target's integration no longer binds current expectations, or
 *  nothing when every exact input still resolves as registered (spec §5:
 *  `stale` means integration exists but a followed expected revision or
 *  unpublished fingerprint differs). */
function integrationStalenessFindings(
  dag: DagFileV4,
  workdirDir: string,
  target: DeliveryTarget,
  found: { step: StepSpecV4; record: IntegrationRecord },
): DoctorFinding[] {
  const out: DoctorFinding[] = [];
  const axis = findAxisOf(dag, target.axis)!; // selection resolved — the axis exists
  const targetResult = `${target.axis}/${target.result}`;
  const subject = `${targetResult}@${found.record.output.revision}`;
  const stale = (
    fields: Pick<DoctorFinding, 'path' | 'expected' | 'actual' | 'dependency_path'> & { expected: string; actual: string },
  ): DoctorFinding => ({
    ...deliveryFinding('DELIVERY_INTEGRATION_STALE', targetResult, subject),
    ...fields,
    reason: 'the exact integration no longer binds current expectations — old integrations are never silently reused',
    required_action: `re-produce the upstream work and integrate a new revision of ${targetResult}`
      + ' — historical integrations are never rewritten',
  });
  for (const input of found.record.inputs) {
    if (input.kind === 'intake') {
      const live = (axis.intakes ?? []).find((i) => i.name === input.intake);
      if (!live) {
        out.push(stale({
          expected: `intake '${input.intake}' to still exist on ${axis.id} and resolve ${input.revision}`,
          actual: 'the intake no longer exists on the axis',
          dependency_path: [`${input.source.axis}/${input.source.result}@${input.revision}`, subject],
        }));
        continue;
      }
      const resolved = resolveIntakeRecordV4(dag, live);
      if (resolved.resolved_revision !== input.revision) {
        out.push(stale({
          expected: `intake '${input.intake}' to resolve ${input.revision}`,
          actual: resolved.resolved_revision !== undefined
            ? `resolves ${resolved.resolved_revision} (${resolved.mode})`
            : `unresolved: ${resolved.unresolved_reason ?? 'unknown reason'}`,
          dependency_path: [`${input.source.axis}/${input.source.result}@${input.revision}`, subject],
        }));
      }
      continue;
    }
    const producer = resolveStepReference(dag, axis.id, input.step)?.step;
    const producerRef = input.step.includes('/') ? input.step : `${axis.id}/${input.step}`;
    const declared = producer?.declared_outputs?.find((d) => d.name === input.output);
    if (!producer || !declared) {
      out.push(stale({
        expected: `producer ${producerRef} to still declare output '${input.output}'`,
        actual: !producer ? 'the producer step no longer exists' : 'the declared output was removed',
        dependency_path: [producerRef, subject],
      }));
      continue;
    }
    const byPath = new Map(input.fingerprints.map((f) => [f.path, f]));
    const canonicalPath = (member: string): string =>
      producer.path === '.' ? member : `${producer.path}/${member}`;
    const currentPaths = new Set<string>();
    for (const member of declared.members) {
      const canon = canonicalPath(member);
      currentPaths.add(canon);
      const fp = byPath.get(canon);
      if (!fp) {
        out.push(stale({
          path: canon,
          expected: 'the producer member to be covered by the integration fingerprints',
          actual: 'no fingerprint covers this member',
          dependency_path: [producerRef, subject],
        }));
        continue;
      }
      const abs = join(workdirDir, ...canon.split('/'));
      let stat: Stats;
      try {
        stat = statSync(abs);
      } catch {
        out.push(stale({
          path: canon,
          expected: `sha256:${fp.sha256} length ${fp.length}`,
          actual: 'missing',
          dependency_path: [producerRef, subject],
        }));
        continue;
      }
      if (!stat.isFile()) {
        out.push(stale({
          path: canon,
          expected: `sha256:${fp.sha256} length ${fp.length}`,
          actual: 'not a file',
          dependency_path: [producerRef, subject],
        }));
        continue;
      }
      const bytes = readFileSync(abs);
      const digest = sha256Hex(bytes);
      if (digest !== fp.sha256 || bytes.length !== fp.length) {
        out.push(stale({
          path: canon,
          expected: `sha256:${fp.sha256} length ${fp.length}`,
          actual: `sha256:${digest} length ${bytes.length}`,
          dependency_path: [producerRef, subject],
        }));
      }
    }
    for (const fp of input.fingerprints) {
      if (!currentPaths.has(fp.path)) {
        out.push(stale({
          path: fp.path,
          expected: 'the producer to still declare this recorded member',
          actual: 'the producer no longer declares this member in the referenced output',
          dependency_path: [producerRef, subject],
        }));
      }
    }
  }
  return out;
}

/** The `review_required` policy for one selected revision (spec §4): a review
 *  instance bound through `review new` to the exact revision, and every
 *  captured intake on it resolved. A newly selected revision always needs a
 *  fresh review — prior acceptance never carries forward. */
function reviewPolicyFindings(dag: DagFileV4, target: DeliveryTarget, revision: string): DoctorFinding[] {
  const axis = findAxisOf(dag, target.axis)!;
  const targetResult = `${target.axis}/${target.result}`;
  const subject = `${targetResult}@${revision}`;
  const bound = (axis.reviews ?? [])
    .filter((r) => r.result === target.result)
    .flatMap((r) => r.reviews.map((review) => ({ review })))
    .filter((x) => x.review.source_revision === revision);
  if (bound.length === 0) {
    return [{
      ...deliveryFinding('DELIVERY_REVIEW_MISSING', targetResult, subject),
      expected: `a review instance bound to the exact selected revision ${revision}`,
      actual: 'no review binds this revision',
      reason: 'the review_required policy binds a fresh review to every newly selected revision'
        + ' — prior acceptance never carries forward',
      required_action: `create it: workdir review new ${target.axis}/${target.result}@${revision}`,
    }];
  }
  const accepted = bound.some((x) => x.review.intakes.every((i) => i.reconciliation.state === 'resolved'));
  if (accepted) return [];
  const unresolved = bound
    .flatMap((x) => x.review.intakes
      .filter((i) => i.reconciliation.state !== 'resolved')
      .map((i) => `review-${x.review.review}/${i.intake} (${i.reconciliation.state})`));
  return [{
    ...deliveryFinding('DELIVERY_REVIEW_UNRESOLVED', targetResult, subject),
    expected: 'every captured intake on the required review to be resolved',
    actual: unresolved.join(', ') || 'no captured intake resolved',
    reason: 'a required review blocks delivery until each captured intake is reconciled'
      + ' — a late capture reopens its own blocker',
    required_action: `resolve them: workdir review resolve ${target.axis}/${target.result}/review-<n>/<k>`
      + ' --comment <member>[=<note>]',
  }];
}

/** Delivery-target findings for one target (spec §5): broken references,
 *  unintegrated selections, stale integrations and unsatisfied review
 *  policies. Pure graph logic plus producer-byte hashing — read-only. */
function deliveryTargetFindingsV4(dag: DagFileV4, workdirDir: string, target: DeliveryTarget): DoctorFinding[] {
  const out: DoctorFinding[] = [];
  const selection = resolveDeliveryTargetV4(dag, target);
  if (selection.problem !== undefined) {
    out.push({
      code: 'DELIVERY_TARGET_BROKEN_REFERENCE',
      severity: 'blocker',
      scope: 'root',
      target: target.name,
      subject: `${target.name} -> ${target.axis}/${target.result}`,
      expected: `${target.axis}/${target.result} to resolve ${target.pin ? `the pinned revision ${target.pin.revision}` : 'a current revision'}`,
      actual: selection.problem,
      reason: 'the delivery target cannot resolve an exact revision',
      required_action: target.pin
        ? `re-pin to a registered revision: workdir delivery target ${target.name} --result ${target.axis}/${target.result} --revision r<index>:sha256:<hash> --reason <text> — or hand-edit workdir-dag.yaml; doctor never repairs`
        : `publish or select a current revision on ${target.axis}/${target.result}, or hand-edit workdir-dag.yaml — doctor never repairs`,
    });
    return out;
  }
  const revision = selection.revision!;
  const targetResult = `${target.axis}/${target.result}`;
  const subject = `${targetResult}@${revision}`;
  const integration = findIntegrationV4(dag, target.axis, target.result, revision);
  if (!integration) {
    out.push({
      ...deliveryFinding('DELIVERY_UNINTEGRATED', targetResult, subject),
      expected: 'an immutable integration binding the selected revision',
      actual: 'none — the selected output is unintegrated',
      reason: 'publication alone never authorizes delivery: readiness requires an explicit accepted relationship',
      required_action: `integrate it: workdir integrate <integration-step> --output <name> --revision ${revision}`,
    });
  } else {
    out.push(...integrationStalenessFindings(dag, workdirDir, target, integration));
  }
  if (target.review_required) out.push(...reviewPolicyFindings(dag, target, revision));
  return out;
}

/** Delivery findings for every registered target — part of the shared
 *  findings model behind doctor scopes and the managed gate (spec §5). */
export function deliveryFindingsV4(dag: DagFileV4, workdirDir: string): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  for (const target of dag.delivery_targets ?? []) {
    findings.push(...deliveryTargetFindingsV4(dag, workdirDir, target));
  }
  return findings;
}

// ---------------------------------------------------------------------------
// workdir integrate — immutable exact-input→output registrations
// ---------------------------------------------------------------------------

export interface IntegrateOptions {
  /** Integration step scope (same rules as step-scoped commands). */
  step: ScopeQuery;
  /** Declared output whose published revision is integrated. */
  output: string;
  /** Result name when the output was published with `--as`. */
  result?: string;
  /** Exact output revision (default: the result current revision, produced
   *  by this step). */
  revision?: string;
}

export interface IntegrateResult {
  operation: string;
  axis: string;
  step: string;
  result: string;
  revision: string;
  inputs: IntegrationInput[];
  created: string;
}

/**
 * Register an immutable exact-input→output integration (spec §2/§6): bind the
 * step's exact resolved intake revisions and unpublished handoff fingerprints
 * to one exact published output revision. Refuses steps without declared
 * inputs, uncaptured fingerprints, unresolvable intakes, foreign revisions
 * and any re-integration of an already-integrated revision — historical
 * integrations never change. Registration happens only after the exact output
 * publication and an in-lock input revalidation.
 */
export function integrateStepV4(workdirDir: string, opts: IntegrateOptions): IntegrateResult {
  // -- outside the lock: resolve, validate, snapshot the exact inputs --------
  const pre = readDagV4OrThrow(workdirDir);
  const resolved = resolveStepRef(pre, workdirDir, opts.step);
  if (!resolved.step) {
    throw new UsageRefusedError(
      'no integration step in scope: pass a canonical AXIS/STEP selector, run inside the step directory, or pass --axis <id> with the step id',
    );
  }
  const axis = resolved.axis;
  const step = resolved.step;
  const declared = (step.declared_outputs ?? []).find((d) => d.name === opts.output);
  if (!declared) {
    const names = (step.declared_outputs ?? []).map((d) => d.name);
    throw new UsageRefusedError(
      `step ${axis.id}/${step.id} declares no output '${opts.output}' (declared: ${names.join(', ') || 'none'})`
        + ' — declare the integration output first: workdir step io '
        + `${axis.id}/${step.id} --output <name> --members <paths>`,
    );
  }
  const resultName = opts.result ?? opts.output;
  if (!SlugSchema.safeParse(resultName).success) {
    throw new UsageRefusedError(
      `invalid result name '${resultName}' — result names are lowercase ASCII slugs (a-z, 0-9, hyphens)`,
    );
  }
  const registry = findRegistryOn(axis, resultName);
  if (!registry) {
    throw new UsageRefusedError(
      `result '${axis.id}/${resultName}' is not registered — publish the integration output first:`
        + ` workdir result publish --step ${axis.id}/${step.id} --output ${opts.output}`
        + (resultName !== opts.output ? ` --as ${resultName}` : ''),
    );
  }
  if (registry.superseded_by) {
    throw new UsageRefusedError(
      `result '${axis.id}/${resultName}' is superseded by '${registry.superseded_by}'`
        + ' — publish and integrate under the corrected result name',
    );
  }
  const revision = opts.revision ?? registry.current_revision ?? undefined;
  if (!revision) {
    throw new UsageRefusedError(
      `result '${axis.id}/${resultName}' has no current revision — pass the exact one:`
        + ` workdir integrate ${axis.id}/${step.id} --output ${opts.output} --revision r<index>:sha256:<hash>`,
    );
  }
  const rev = registry.revisions.find((r) => r.revision === revision);
  if (!rev) {
    throw new UsageRefusedError(
      `result '${axis.id}/${resultName}' has no revision ${revision}`
        + ` (registered: ${registry.revisions.map((r) => r.revision).join(', ') || 'none'})`,
    );
  }
  if (rev.produced_by.step !== step.id) {
    throw new UsageRefusedError(
      `revision ${revision} was produced by ${rev.produced_by.axis}/${rev.produced_by.step}, not by`
        + ` ${axis.id}/${step.id} — integrations bind the integration step's own published output`,
    );
  }
  const already = findIntegrationV4(pre, axis.id, resultName, revision);
  if (already) {
    throw new UsageRefusedError(
      `${axis.id}/${resultName}@${revision} is already integrated by ${axis.id}/${already.step.id}`
        + ' — integrations are immutable and are never rewritten; publish a new revision and integrate that one',
    );
  }
  const inputs: IntegrationInput[] = [];
  for (const name of step.intake_inputs ?? []) {
    const intake = (axis.intakes ?? []).find((i) => i.name === name);
    if (!intake) {
      throw new UsageRefusedError(
        `step ${axis.id}/${step.id} consumes intake '${name}' which does not exist on its axis`
          + ' — fix the step intake inputs first',
      );
    }
    const resolution = resolveIntakeRecordV4(pre, intake);
    if (resolution.resolved_revision === undefined) {
      throw new UsageRefusedError(
        `intake '${name}' cannot resolve: ${resolution.unresolved_reason} — resolve it before integrating`,
      );
    }
    inputs.push({
      kind: 'intake',
      intake: intake.name,
      source: { axis: intake.source.axis, result: intake.source.result },
      revision: resolution.resolved_revision,
    });
  }
  for (const t of step.typed_inputs ?? []) {
    if (t.fingerprints.length === 0) {
      throw new UsageRefusedError(
        `typed input ${t.step}:${t.output} on ${axis.id}/${step.id} has no recorded fingerprints`
          + ' — capture them before integrating (unknown evidence is never integrated):'
          + ` workdir step io ${axis.id}/${step.id} --capture`,
      );
    }
    inputs.push({
      kind: 'handoff',
      step: t.step,
      output: t.output,
      fingerprints: [...t.fingerprints].sort(byFingerprintPath),
    });
  }
  if (inputs.length === 0) {
    throw new UsageRefusedError(
      `step ${axis.id}/${step.id} consumes no declared inputs — an integration binds exact inputs;`
        + ' declare typed or intake inputs first: workdir step io '
        + `${axis.id}/${step.id} --use <producer-step>:<output> | --use-intake <name>`,
    );
  }
  const created = new Date().toISOString();
  const record: IntegrationRecord = { output: { result: resultName, revision }, inputs, created };

  // -- inside the lock: revalidate the exact preconditions, register once ---
  const registered = commitUnderLockV4(workdirDir, 'integrate', (dag, lock) => {
    // Death before the locked registration: nothing is registered, so the
    // published output stays visible and unintegrated — delivery stays
    // blocked. Never a partial integration record.
    integrateCrashPoint('before-register');
    const freshAxis = dag.axes.find((a) => a.id === axis.id);
    if (!freshAxis) throw new StalePreconditionError(`axis ${axis.id} disappeared before registration`);
    const freshStep = freshAxis.steps.find((s) => s.id === step.id);
    if (!freshStep) {
      throw new StalePreconditionError(`integration step ${axis.id}/${step.id} disappeared before registration`);
    }
    if (freshAxis.path !== axis.path || freshStep.path !== step.path) {
      throw new StalePreconditionError(
        `integration owner ${axis.id}/${step.id} moved or was replaced before registration — re-run integrate`,
      );
    }
    if (
      JSON.stringify(freshStep.intake_inputs ?? null) !== JSON.stringify(step.intake_inputs ?? null)
      || JSON.stringify(freshStep.typed_inputs ?? null) !== JSON.stringify(step.typed_inputs ?? null)
    ) {
      throw new StalePreconditionError(
        `declared inputs of ${axis.id}/${step.id} changed before registration — re-run integrate`,
      );
    }
    const freshRegistry = findRegistryOn(freshAxis, resultName);
    const freshRev = freshRegistry?.revisions.find((r) => r.revision === revision);
    if (!freshRev || freshRev.produced_by.step !== step.id) {
      throw new StalePreconditionError(
        `revision ${revision} of '${axis.id}/${resultName}' is no longer registered as produced by`
          + ` ${axis.id}/${step.id}`,
      );
    }
    if (findIntegrationV4(dag, axis.id, resultName, revision)) {
      throw new StalePreconditionError(
        `${axis.id}/${resultName}@${revision} was integrated concurrently — integrations are never rewritten`,
      );
    }
    // Exact input revalidation (spec §6): every resolved intake must still
    // resolve to the bound revision — dependency-sensitive stale preconditions
    // abort instead of overwriting newer state.
    for (const input of inputs) {
      if (input.kind !== 'intake') continue;
      const live = (freshAxis.intakes ?? []).find((i) => i.name === input.intake);
      const now = live ? resolveIntakeRecordV4(dag, live) : undefined;
      if (now?.resolved_revision !== input.revision
        || live?.source.axis !== input.source.axis || live?.source.result !== input.source.result) {
        throw new StalePreconditionError(
          `intake '${input.intake}' moved during integration (expected ${input.revision},`
            + ` ${now?.resolved_revision ?? 'unresolved'}) — re-run integrate`,
        );
      }
    }
    const target = freshAxis.steps.find((s) => s.id === step.id)!;
    target.integrations = [...(target.integrations ?? []), record];
    return {
      operation: lock.operation_uuid,
      axis: axis.id,
      step: step.id,
      result: resultName,
      revision,
      inputs,
      created,
    };
  });
  // Death after the atomic root replacement: the integration is completely
  // registered or not at all — the output report is the only lost part.
  integrateCrashPoint('after-register');
  return registered;
}

// ---------------------------------------------------------------------------
// delivery target — explicit named targets (spec §2)
// ---------------------------------------------------------------------------

export interface DeliveryTargetOptions {
  name: string;
  /** Canonical `AXIS/RESULT`; `AXIS/RESULT@r<index>:sha256:<hash>` pins. */
  selector: string;
  /** Pin revision when not given through the selector. */
  revision?: string;
  /** Mandatory pin reason. */
  reason?: string;
  reviewRequired: boolean;
}

export interface DeliveryTargetCreated {
  operation: string;
  target: {
    name: string;
    axis: string;
    result: string;
    pin?: { revision: string; reason: string };
    review_required: boolean;
  };
}

/**
 * Register a named delivery target (spec §2): a stable root-level name mapped
 * to `{axis, result}`, optionally pinned to an exact registered revision with
 * a mandatory reason, optionally with the `review_required` policy. Target
 * names are stable — a duplicate name refuses instead of rewriting.
 */
export function createDeliveryTargetV4(
  workdirDir: string,
  opts: DeliveryTargetOptions,
): DeliveryTargetCreated {
  return commitUnderLockV4(workdirDir, 'delivery-target', (dag, lock) => {
    if (!SlugSchema.safeParse(opts.name).success) {
      throw new UsageRefusedError(
        `invalid target name '${opts.name}' — target names are lowercase ASCII slugs (a-z, 0-9, hyphens)`,
      );
    }
    if (findDeliveryTargetV4(dag, opts.name)) {
      throw new UsageRefusedError(
        `delivery target '${opts.name}' already exists — target names are stable;`
          + ' register a new target for a different contract',
      );
    }
    const sel = parseResultSelector(opts.selector, false);
    const axis = findAxisOrRefuse(dag, sel.axis);
    const registry = findRegistryOn(axis, sel.result);
    if (!registry) {
      const names = (axis.results ?? []).map((r) => r.name);
      throw new UsageRefusedError(
        `no such result on axis ${axis.id}: ${sel.result} (results: ${names.join(', ') || 'none'})`
          + ' — publish the result first: workdir result publish',
      );
    }
    if (registry.superseded_by) {
      throw new UsageRefusedError(
        `result '${axis.id}/${sel.result}' is superseded by '${registry.superseded_by}'`
          + ' — target the corrected result',
      );
    }
    const revision = sel.revision ?? opts.revision;
    if (revision !== undefined && (opts.reason === undefined || !opts.reason.trim())) {
      throw new UsageRefusedError('a pinned delivery target requires --reason <text> (a pin carries a mandatory reason)');
    }
    if (revision === undefined && opts.reason !== undefined) {
      throw new UsageRefusedError('--reason documents a pinned target — omit it to follow the result current revision');
    }
    if (revision !== undefined && !registry.revisions.some((r) => r.revision === revision)) {
      throw new UsageRefusedError(
        `result '${axis.id}/${sel.result}' has no revision ${revision}`
          + ` (registered: ${registry.revisions.map((r) => r.revision).join(', ') || 'none'})`,
      );
    }
    // After the guards: revision set ⇔ a non-empty reason is set.
    const pin = revision !== undefined && typeof opts.reason === 'string' && opts.reason.trim() !== ''
      ? { revision, reason: opts.reason }
      : undefined;
    const target: DeliveryTarget = {
      name: opts.name,
      axis: sel.axis,
      result: sel.result,
      ...(pin ? { pin } : {}),
      review_required: opts.reviewRequired,
    };
    dag.delivery_targets = [...(dag.delivery_targets ?? []), target];
    return {
      operation: lock.operation_uuid,
      target: {
        name: target.name,
        axis: target.axis,
        result: target.result,
        ...(target.pin ? { pin: { revision: target.pin.revision, reason: target.pin.reason } } : {}),
        review_required: target.review_required,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// delivery show — derived readiness, never persisted (spec §5)
// ---------------------------------------------------------------------------

export interface DeliveryTargetShow {
  name: string;
  axis: string;
  result: string;
  pin?: { revision: string; reason: string };
  review_required: boolean;
  basis?: 'pin' | 'current';
  /** The exact selected revision (undefined when the target cannot resolve). */
  revision?: string;
  problem?: string;
  ready: boolean;
  blockers: number;
  findings: DoctorFinding[];
  /** Immutable delivery records bound to this target (audit evidence). */
  deliveries: Array<{ delivery: number; revision: string; path: string; created: string }>;
}

function requireTargetOrRefuse(dag: DagFileV4, name: string): DeliveryTarget {
  const target = findDeliveryTargetV4(dag, name);
  if (!target) {
    throw new UsageRefusedError(
      `no such delivery target: ${name}`
        + ` (targets: ${(dag.delivery_targets ?? []).map((t) => t.name).join(', ') || 'none'})`,
    );
  }
  return target;
}

/** One target's derived readiness: the shared-gate findings for its closure
 *  (the same rule set as `doctor --delivery-target` and managed delivery). */
export function deliveryTargetShow(dag: DagFileV4, workdirDir: string, target: DeliveryTarget): DeliveryTargetShow {
  const diagnosis = scopedDiagnosisV4(dag, workdirDir, { kind: 'delivery-target', target: target.name });
  const selection = resolveDeliveryTargetV4(dag, target);
  const blockers = diagnosis.findings.filter((f) => f.severity === 'blocker').length;
  return {
    name: target.name,
    axis: target.axis,
    result: target.result,
    ...(target.pin ? { pin: { revision: target.pin.revision, reason: target.pin.reason } } : {}),
    review_required: target.review_required,
    ...(selection.basis !== undefined ? { basis: selection.basis } : {}),
    ...(selection.revision !== undefined ? { revision: selection.revision } : {}),
    ...(selection.problem !== undefined ? { problem: selection.problem } : {}),
    ready: blockers === 0,
    blockers,
    findings: diagnosis.findings,
    deliveries: (dag.deliveries ?? [])
      .filter((d) => d.target === target.name)
      .map((d) => ({ delivery: d.delivery, revision: d.revision, path: d.path, created: d.created })),
  };
}

/**
 * Show one delivery target (or every target) with its live selection, its
 * derived gate findings and its immutable delivery records. Read-only:
 * readiness is derived on every call, never persisted.
 */
export function showDeliveryTargetsV4(
  workdirDir: string,
  name?: string,
): { workdir: string; targets: DeliveryTargetShow[] } {
  const dag = readDagV4OrThrow(workdirDir);
  const targets = name !== undefined
    ? [requireTargetOrRefuse(dag, name)]
    : dag.delivery_targets ?? [];
  return {
    workdir: basename(workdirDir),
    targets: targets.map((t) => deliveryTargetShow(dag, workdirDir, t)),
  };
}

// ---------------------------------------------------------------------------
// The managed gate (spec §5/§6): one rule set behind show/doctor/deliver
// ---------------------------------------------------------------------------

export interface DeliveryGate {
  target: string;
  axis?: string;
  result?: string;
  /** The exact selected revision (undefined when the target cannot resolve). */
  revision?: string;
  basis?: 'pin' | 'current';
  ready: boolean;
  blockers: number;
  findings: DoctorFinding[];
}

/** The shared managed-gate result for one named target: the selected-target
 *  diagnosis of the doctor (scopedDiagnosisV4) plus the exact selection.
 *  Unknown target names refuse (exit 2). */
export function deliveryGateV4(dag: DagFileV4, workdirDir: string, name: string): DeliveryGate {
  const diagnosis = scopedDiagnosisV4(dag, workdirDir, { kind: 'delivery-target', target: name });
  const target = findDeliveryTargetV4(dag, name)!; // the scope resolution refused unknown names
  const selection = resolveDeliveryTargetV4(dag, target);
  const blockers = diagnosis.findings.filter((f) => f.severity === 'blocker').length;
  return {
    target: name,
    ...(selection.axis !== undefined ? { axis: selection.axis.id } : {}),
    ...(selection.revision !== undefined ? { result: target.result, revision: selection.revision } : {}),
    ...(selection.basis !== undefined ? { basis: selection.basis } : {}),
    ready: blockers === 0,
    blockers,
    findings: diagnosis.findings,
  };
}

// ---------------------------------------------------------------------------
// delivery deliver — staged, gated, registry-last managed delivery (spec §6)
// ---------------------------------------------------------------------------

export interface DeliverSuccess {
  ok: true;
  committed: true;
  operation: string;
  target: string;
  delivery: number;
  axis: string;
  result: string;
  revision: string;
  basis: 'pin' | 'current';
  integration: {
    step: string;
    output: { result: string; revision: string };
    inputs: IntegrationInput[];
  };
  path: string;
  members: ByteDescriptor[];
  created: string;
}

/**
 * The managed delivery (spec §6): gate outside the lock, stage the complete
 * artifact set privately, then recheck every expectation under the lock and
 * install the complete delivery before registering the immutable record.
 * Gate refusal exits 1 without a delivery commit; expectation drift under the
 * lock is a stale-precondition non-commit (exit 3).
 */
export function deliverTargetV4(workdirDir: string, name: string): DeliverSuccess {
  // -- gate outside the lock -------------------------------------------------
  const pre = readDagV4OrThrow(workdirDir);
  const gate = deliveryGateV4(pre, workdirDir, name);
  if (gate.blockers > 0) throw new GateBlockedError(gate.blockers, gate.findings);
  const axis = findAxisOf(pre, gate.axis!)!;
  const registry = findRegistryOn(axis, gate.result!)!;
  const rev = registry.revisions.find((r) => r.revision === gate.revision)!;
  const integration = findIntegrationV4(pre, gate.axis!, gate.result!, gate.revision!)!;
  const manifest = readDeliveryManifest(workdirDir, rev);
  if (!manifest) {
    // Unreachable after a passing gate (integrity blockers gate first) — a
    // stale-precondition refusal rather than a partial delivery.
    throw new StalePreconditionError(
      `the selected revision ${rev.revision} lost its manifest during delivery — re-run`,
    );
  }

  // -- stage the complete artifact set privately (never partially visible) ---
  const deliveriesRoot = join(workdirDir, DELIVERIES_DIR);
  const targetRoot = join(deliveriesRoot, name);
  const createdTargetRoot = !existsSync(targetRoot);
  const staging = join(targetRoot, `${STAGING_PREFIX}${randomUUID()}`);
  mkdirSync(staging, { recursive: true });
  /** Remove the delivery scaffold this attempt created when nothing else
   *  lives there — a non-commit must not leave bytes that could read as a
   *  delivery (populated parents survive; their bundles are registered or
   *  doctor-visible orphans). */
  const discardScaffold = (): void => {
    rmSync(staging, { recursive: true, force: true });
    if (!createdTargetRoot) return;
    try {
      if (readdirSync(targetRoot).length === 0) rmSync(targetRoot, { recursive: true });
    } catch {
      // parent not listable — leave it for inspection
    }
    try {
      if (readdirSync(deliveriesRoot).length === 0) rmSync(deliveriesRoot, { recursive: true });
    } catch {
      // deliveries root not listable or shared — leave it
    }
  };
  const stagedMembers: ByteDescriptor[] = [];
  let stagedCount = 0;
  try {
    for (const m of manifest.members) {
      const bytes = readFileSync(join(workdirDir, ...rev.path.split('/'), MEMBERS_DIR, ...m.path.split('/')));
      if (sha256Hex(bytes) !== m.sha256 || bytes.length !== m.length) {
        throw new StalePreconditionError(
          `published member changed during delivery staging: ${rev.path}/${MEMBERS_DIR}/${m.path}`,
        );
      }
      const dest = join(staging, ...m.path.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
      stagedMembers.push({ path: m.path, length: bytes.length, sha256: sha256Hex(bytes) });
      // Death mid-staging on the first member: a partial private staging tree
      // survives exactly as a real crash would leave it (staging orphan class).
      stagedCount += 1;
      if (stagedCount === 1) crashPoint('staging');
    }
  } catch (e) {
    discardScaffold();
    throw e;
  }
  stagedMembers.sort(byDescriptorPath);
  const created = new Date().toISOString();

  // -- under the lock: recheck, install, register (registry-last) ------------
  try {
    return commitUnderLockV4(workdirDir, 'delivery-deliver', (dag, lock) => {
      if (!findDeliveryTargetV4(dag, name)) {
        throw new StalePreconditionError(`delivery target '${name}' was removed before commit`);
      }
      // Recheck every expectation under the lock (spec §6): an upstream commit
      // cannot slip between the initial gate and the delivery.
      const fresh = deliveryGateV4(dag, workdirDir, name);
      if (fresh.blockers > 0) {
        const summary = fresh.findings
          .filter((f) => f.severity === 'blocker')
          .slice(0, 3)
          .map((f) => `${f.code}@${f.subject}`)
          .join('; ');
        throw new StalePreconditionError(
          `delivery expectations drifted during delivery: ${summary} — re-run: workdir delivery deliver ${name}`,
        );
      }
      if (fresh.axis !== gate.axis || fresh.result !== gate.result
        || findAxisOf(dag, fresh.axis!)?.path !== axis.path
        || fresh.revision !== gate.revision || fresh.basis !== gate.basis) {
        throw new StalePreconditionError(
          `the target selection moved during delivery (${gate.basis} ${gate.revision} →`
            + ` ${fresh.basis} ${fresh.revision}) — re-run: workdir delivery deliver ${name}`,
        );
      }
      // Allocation skips existing orphan paths: a never-registered delivery
      // keeps its number until explicit recovery (ticket 11).
      let n = (dag.deliveries ?? [])
        .filter((d) => d.target === name)
        .reduce((max, d) => Math.max(max, d.delivery), 0);
      for (const dir of listDirs(join(workdirDir, DELIVERIES_DIR, name))) {
        const m = new RegExp(`^${DELIVERY_DIR_PREFIX}([1-9][0-9]*)$`).exec(dir);
        if (m) n = Math.max(n, Number.parseInt(m[1], 10));
      }
      n += 1;
      const relPath = [DELIVERIES_DIR, name, `${DELIVERY_DIR_PREFIX}${n}`].join('/');
      const finalAbs = join(workdirDir, ...relPath.split('/'));
      if (existsSync(finalAbs)) {
        throw new StalePreconditionError(`delivery path already exists: ${relPath}`);
      }
      // Complete bytes install at the final same-filesystem path BEFORE the
      // registry entry exists — registry-last visibility (spec §6).
      renameSync(staging, finalAbs);
      if (process.env['WORKDIR_DELIVER_CRASH_POINT'] === 'after-install') {
        throw new Error(
          'WORKDIR_DELIVER_CRASH_POINT=after-install — simulated interruption after installation'
            + ' and before registration (the installed bundle stays an unregistered orphan)',
        );
      }
      const record: DeliveryRecord = {
        delivery: n,
        target: name,
        axis: gate.axis!,
        result: gate.result!,
        revision: gate.revision!,
        integration: {
          step: integration.step.id,
          output: {
            result: integration.record.output.result,
            revision: integration.record.output.revision,
          },
          inputs: integration.record.inputs,
        },
        path: relPath,
        members: stagedMembers,
        created,
      };
      dag.deliveries = [...(dag.deliveries ?? []), record];
      return {
        ok: true,
        committed: true,
        operation: lock.operation_uuid,
        target: name,
        delivery: n,
        axis: gate.axis!,
        result: gate.result!,
        revision: gate.revision!,
        basis: gate.basis!,
        integration: record.integration,
        path: relPath,
        members: stagedMembers,
        created,
      };
    });
  } catch (e) {
    // stale precondition or platform failure — the staged tree never became a
    // delivery; an installed bundle stays as the unregistered orphan it is
    discardScaffold();
    throw e;
  }
}
