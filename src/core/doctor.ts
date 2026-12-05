/**
 * Scoped read-only diagnosis (ticket 09, spec §5/§8).
 *
 * One structured findings model serves the root, axis and selected-result
 * `status`/`doctor` forms: every producer runs once, each finding attaches to
 * a dependency-closure node, and a scope keeps exactly the findings reachable
 * upstream of its roots. Follow intakes resolve against the source result's
 * explicit current revision, so their upstream closure moves with current;
 * a pinned intake prunes only upstream freshness (`STEP_INPUT_STALE`) beyond
 * the pin edge, while the pinned historical closure keeps integrity,
 * verification, unknown-evidence and review findings (spec §5: a pin prunes
 * freshness propagation, never integrity or evidence checks).
 *
 * Root-cause links (spec §5): a finding whose dependency path starts at
 * another in-scope node references the findings reported on that node, so
 * cascaded causes (changed producer bytes staling a chain of consumers) are
 * linked to the earliest visible cause instead of being re-derived from prose.
 *
 * Read-only contract: no lock, no writes, no repair, no recomputation and no
 * arbitrary code — publication manifests are read for closure edges only, and
 * only a manifest whose canonical hash matches the registered identity may
 * extend the closure. Unrelated axes are excluded from axis/result scopes and
 * always remain visible at root scope.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { UsageRefusedError } from './contract.ts';
import { findAxisOrRefuse, legacyRootRefusalText, LegacyRootRefusedError } from './refusals.ts';
import { parseDagV4 } from './parse-v4.ts';
import { jcsStringify, sha256Hex } from './canonical.ts';
import { isPublicationManifest, publicationFindingsV4, type PublicationManifest } from './results.ts';
import { doctorFindingsV4, type DoctorFinding, type FindingCause } from './handoffs.ts';
import { reviewFindingsV4 } from './reviews.ts';
import {
  deliveryFindingsV4,
  findDeliveryTargetV4,
  resolveDeliveryTargetV4,
} from './delivery.ts';
import {
  findAxisOf,
  findIntakeOn,
  findRegistryOn,
  intakeFindingsV4,
  resolveIntakeRecordV4,
} from './intakes.ts';
import { DAG_FILENAME, type DagFileV4, type ResultRevision } from './schema.ts';
import { storageNamespaceOwnerV4 } from './storage.ts';
import { resolveStepReference } from './step-reference.ts';

// ---------------------------------------------------------------------------
// Workflow-state reading for diagnosis (spec §8 exit codes)
// ---------------------------------------------------------------------------

/** Unreadable or corrupt v4 workflow state — a doctor/status platform exit 4,
 *  never a domain finding: diagnosis cannot trust state it cannot parse. */
export class CorruptStateError extends Error {}

/**
 * Strict v4 read for the diagnosis forms. Missing root → usage refusal
 * (exit 2); legacy root → the conversion instruction (exit 2, unchanged);
 * unparseable YAML or a v4 document failing strict schema/semantics →
 * `CorruptStateError` (exit 4). Reads only — nothing is written or repaired.
 */
export function readDagForDiagnosis(workdirDir: string): DagFileV4 {
  const dagPath = join(workdirDir, DAG_FILENAME);
  let text: string;
  try {
    text = readFileSync(dagPath, 'utf8');
  } catch (e) {
    const errno = e as NodeJS.ErrnoException; // known library type: readFileSync errno contract
    if (errno.code === 'ENOENT') {
      throw new UsageRefusedError(`no workdir-dag.yaml found in ${workdirDir}`);
    }
    throw e; // unreadable bytes are a platform failure, not a refusal
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new CorruptStateError(
      `workdir-dag.yaml is unreadable corrupt workflow state (not parseable YAML): ${why}`,
    );
  }
  const version = raw !== null && typeof raw === 'object' && !Array.isArray(raw) && 'version' in raw
    ? (raw as Record<string, unknown>).version // shape validated above; only the version tag is read
    : undefined;
  if (version !== 4) {
    throw new LegacyRootRefusedError(legacyRootRefusalText(workdirDir));
  }
  const parsed = parseDagV4(text);
  if (!parsed.dag) {
    throw new CorruptStateError(
      `workdir-dag.yaml is corrupt v4 workflow state: ${parsed.drift.join('; ')}`,
    );
  }
  return parsed.dag;
}

// ---------------------------------------------------------------------------
// Dependency closure (spec §5: readiness and diagnosis share closure rules)
// ---------------------------------------------------------------------------

export type DiagnosisScope =
  | { kind: 'root' }
  | { kind: 'axis'; axis: string }
  | { kind: 'result'; axis: string; result: string }
  | { kind: 'delivery-target'; target: string };

export interface Diagnosis {
  scope: 'root' | 'axis' | 'result' | 'delivery-target';
  axis?: string;
  result?: string;
  /** The delivery target name in `delivery-target` scope. */
  target?: string;
  findings: DoctorFinding[];
}

/** Closure node keys are whole strings — never split (revision ids contain
 *  colons). `axis:` `step:` `result:` `revision:` `intake:` `review:`. */
const axisNode = (a: string): string => `axis:${a}`;
const stepNode = (a: string, s: string): string => `step:${a}:${s}`;
const resultNode = (a: string, r: string): string => `result:${a}:${r}`;
const revisionNode = (a: string, r: string, v: string): string => `revision:${a}:${r}:${v}`;
const intakeNode = (a: string, i: string): string => `intake:${a}:${i}`;
const reviewNode = (a: string, r: string, n: string): string => `review:${a}:${r}:${n}`;

interface Closure {
  nodes: Set<string>;
  /** Nodes upstream of a pin edge: freshness findings are pruned here. */
  pruned: Set<string>;
}

/** Read one registered revision's manifest for closure edges — only a
 *  manifest whose canonical hash matches the registered identity and whose
 *  shape is the settled v1 publication manifest extends the closure. Damaged
 *  manifests are already integrity findings; they contribute no edges. */
function readManifestIfIntact(workdirDir: string, rev: ResultRevision): PublicationManifest | null {
  const abs = join(workdirDir, ...rev.path.split('/'), 'manifest.json');
  if (!existsSync(abs)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(abs, 'utf8'));
    const digest = sha256Hex(Buffer.from(jcsStringify(parsed), 'utf8'));
    if (digest !== rev.manifest_sha256) return null;
    return isPublicationManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Upstream dependency closure of the scope roots (pure graph walk; the only
 * I/O is reading intact publication manifests for revision→revision edges).
 * Edges: axis → its steps/results/intakes/reviews; step → typed producers
 * (which may cross a split) and named intakes; intake → its resolved revision
 * (follow resolves current, pin resolves its exact revision and prunes
 * freshness beyond the edge); result → its revisions; revision → producing
 * step, bound input revisions and consumed-fingerprint producer steps;
 * review → its source revision. Reviews bound to in-closure revisions are
 * included after the walk so review findings travel with their revision.
 * An unpruned path keeps freshness visible even if a pin reached the node first.
 */
function dependencyClosure(dag: DagFileV4, workdirDir: string, roots: string[]): Closure {
  const nodes = new Set<string>();
  const pruned = new Set<string>();
  const manifests = new Map<string, PublicationManifest | null>();
  /** revision id → revision nodes (a full id can exist under several results). */
  const revisionLocations = new Map<string, string[]>();
  /** review node → its source revision node. */
  const reviewSource = new Map<string, string>();
  /** Steps eligible for consumed-fingerprint attribution (longest path prefix). */
  const stepPrefixes: Array<{ node: string; path: string }> = [];

  for (const axis of dag.axes) {
    for (const reg of axis.results ?? []) {
      for (const rev of reg.revisions) {
        const node = revisionNode(axis.id, reg.name, rev.revision);
        revisionLocations.set(rev.revision, [...(revisionLocations.get(rev.revision) ?? []), node]);
      }
    }
    for (const reg of axis.reviews ?? []) {
      for (const review of reg.reviews) {
        const node = reviewNode(axis.id, reg.result, String(review.review));
        reviewSource.set(node, revisionNode(axis.id, reg.result, review.source_revision));
      }
    }
    if (axis.path === '.') continue; // converted main axis: members carry no axis prefix
    for (const s of axis.steps) {
      if (s.path !== '.') stepPrefixes.push({ node: stepNode(axis.id, s.id), path: s.path });
    }
  }
  stepPrefixes.sort((a, b) => b.path.length - a.path.length);

  const manifestOf = (node: string, rev: ResultRevision): PublicationManifest | null => {
    if (!manifests.has(node)) manifests.set(node, readManifestIfIntact(workdirDir, rev));
    return manifests.get(node)!;
  };

  const upstreamEdges = (node: string): Array<[string, boolean]> => {
    const colon = node.indexOf(':');
    const kind = node.slice(0, colon);
    const rest = node.slice(colon + 1);
    if (kind === 'axis') {
      const axis = findAxisOf(dag, rest);
      if (!axis) return [];
      const edges: Array<[string, boolean]> = [];
      for (const s of axis.steps) edges.push([stepNode(axis.id, s.id), false]);
      for (const r of axis.results ?? []) edges.push([resultNode(axis.id, r.name), false]);
      for (const i of axis.intakes ?? []) edges.push([intakeNode(axis.id, i.name), false]);
      for (const rv of axis.reviews ?? []) {
        for (const review of rv.reviews) edges.push([reviewNode(axis.id, rv.result, String(review.review)), false]);
      }
      return edges;
    }
    if (kind === 'step') {
      const slash = rest.indexOf(':');
      const axis = findAxisOf(dag, rest.slice(0, slash));
      const step = axis?.steps.find((s) => s.id === rest.slice(slash + 1));
      if (!axis || !step) return [];
      const edges: Array<[string, boolean]> = [];
      for (const t of step.typed_inputs ?? []) {
        const producer = resolveStepReference(dag, axis.id, t.step);
        if (producer) edges.push([stepNode(producer.axis.id, producer.step.id), false]);
      }
      for (const n of step.intake_inputs ?? []) {
        if (findIntakeOn(axis, n)) edges.push([intakeNode(axis.id, n), false]);
      }
      return edges;
    }
    if (kind === 'intake') {
      const slash = rest.indexOf(':');
      const axis = findAxisOf(dag, rest.slice(0, slash));
      const intake = axis ? findIntakeOn(axis, rest.slice(slash + 1)) : undefined;
      if (!axis || !intake) return [];
      const resolved = resolveIntakeRecordV4(dag, intake);
      if (resolved.resolved_revision === undefined) return [];
      const sourceAxis = findAxisOf(dag, resolved.source.axis);
      const reg = sourceAxis ? findRegistryOn(sourceAxis, resolved.source.result) : undefined;
      if (!reg?.revisions.some((r) => r.revision === resolved.resolved_revision)) return [];
      // The pin edge prunes upstream freshness beyond the resolved revision;
      // a follow edge keeps the closure's freshness expectation on current.
      return [[revisionNode(resolved.source.axis, resolved.source.result, resolved.resolved_revision), resolved.mode === 'pin']];
    }
    if (kind === 'result') {
      const slash = rest.indexOf(':');
      const axis = findAxisOf(dag, rest.slice(0, slash));
      const reg = axis ? findRegistryOn(axis, rest.slice(slash + 1)) : undefined;
      if (!axis || !reg) return [];
      return reg.revisions.map((rev) => [revisionNode(axis.id, reg.name, rev.revision), false] as [string, boolean]);
    }
    if (kind === 'revision') {
      // revision:<axis>:<result>:<revision-id> — split on the first three colons
      const parts = node.split(':');
      const axisId = parts[1];
      const resultName = parts[2];
      const revId = parts.slice(3).join(':');
      const axis = findAxisOf(dag, axisId);
      const reg = axis ? findRegistryOn(axis, resultName) : undefined;
      const rev = reg?.revisions.find((r) => r.revision === revId);
      if (!axis || !reg || !rev) return [];
      const edges: Array<[string, boolean]> = [];
      const producerAxis = findAxisOf(dag, rev.produced_by.axis);
      if (producerAxis?.steps.some((s) => s.id === rev.produced_by.step)) {
        edges.push([stepNode(rev.produced_by.axis, rev.produced_by.step), false]);
      }
      const manifest = manifestOf(node, rev);
      if (manifest) {
        for (const input of manifest.inputs) {
          for (const loc of revisionLocations.get(input) ?? []) edges.push([loc, false]);
        }
        for (const consumed of manifest.consumed) {
          const producer = stepPrefixes.find((p) => consumed.path.startsWith(`${p.path}/`));
          if (producer) edges.push([producer.node, false]);
        }
      }
      // Exact integrations extend the closure with their bound inputs.
      // Revision edges prune freshness like pins; handoffs still depend on
      // working bytes, even when the step no longer declares the original input.
      for (const step of axis.steps) {
        for (const integ of step.integrations ?? []) {
          if (integ.output.result !== resultName || integ.output.revision !== revId) continue;
          for (const input of integ.inputs) {
            if (input.kind === 'handoff') {
              const producer = resolveStepReference(dag, axis.id, input.step);
              if (producer) edges.push([stepNode(producer.axis.id, producer.step.id), false]);
              continue;
            }
            const srcAxis = findAxisOf(dag, input.source.axis);
            const srcReg = srcAxis ? findRegistryOn(srcAxis, input.source.result) : undefined;
            if (srcReg?.revisions.some((r) => r.revision === input.revision)) {
              edges.push([revisionNode(input.source.axis, input.source.result, input.revision), true]);
            }
          }
        }
      }
      return edges;
    }
    if (kind === 'review') {
      const source = reviewSource.get(node);
      return source ? [[source, false]] : [];
    }
    return [];
  };

  const visit = (node: string, prune: boolean): void => {
    if (nodes.has(node)) {
      if (prune || !pruned.delete(node)) return;
    } else {
      nodes.add(node);
      if (prune) pruned.add(node);
    }
    for (const [dep, depPrune] of upstreamEdges(node)) visit(dep, prune || depPrune);
  };

  for (const root of roots) visit(root, false);

  // Reviews bound to in-closure revisions are part of that revision's
  // readiness picture — include them (their findings are never pruned).
  for (const revNode of [...nodes]) {
    if (!revNode.startsWith('revision:')) continue;
    for (const [review, target] of reviewSource) {
      if (target === revNode) visit(review, pruned.has(revNode));
    }
  }
  return { nodes, pruned };
}

// ---------------------------------------------------------------------------
// Finding → closure-node attachment
// ---------------------------------------------------------------------------

const REVISION_ID_PATTERN = 'r[1-9][0-9]*:sha256:[0-9a-f]{64}';

function nodeOfStepDependency(dag: DagFileV4, dep: string): string | null {
  const producer = resolveStepReference(dag, '', dep);
  return producer ? stepNode(producer.axis.id, producer.step.id) : null;
}

/** Resolve one dependency-path element (`AXIS/STEP`, `AXIS/RESULT`,
 *  `AXIS/RESULT@REV`, `AXIS/*`) to its closure node, mirroring nodeOfFinding
 *  so root-cause links bind dependent findings to their causes. */
function nodeOfDependency(dag: DagFileV4, dep: string): string | null {
  const at = dep.indexOf('@');
  const base = at === -1 ? dep : dep.slice(0, at);
  const slash = base.indexOf('/');
  if (slash > 0) {
    const axis = findAxisOf(dag, base.slice(0, slash));
    if (axis) {
      const rest = base.slice(slash + 1);
      if (rest === '*') return axisNode(axis.id);
      if (at !== -1) {
        const reg = findRegistryOn(axis, rest);
        const rev = dep.slice(at + 1);
        if (reg?.revisions.some((r) => r.revision === rev)) return revisionNode(axis.id, rest, rev);
      }
      if (findRegistryOn(axis, rest)) return resultNode(axis.id, rest);
      if (findIntakeOn(axis, rest)) return intakeNode(axis.id, rest);
      if (axis.steps.some((s) => s.id === rest)) return stepNode(axis.id, rest);
      return null;
    }
  }
  return findAxisOf(dag, dep) ? axisNode(dep) : null;
}

/** Attach a finding to its closure node (ticket 09). Classification mirrors
 *  the producers' target/subject shapes: review paths, publication paths,
 *  revision subjects (`AXIS/RESULT@REV`, registered only), then target-based
 *  result/intake/step/axis lookups. Null means the finding belongs to no
 *  registered closure node (unregistered orphan trees, cycle reports on
 *  unknown nodes) — visible at root scope and at the owning axis when its
 *  path names one. */
export function nodeOfFinding(dag: DagFileV4, f: DoctorFinding): string | null {
  // Step findings must not attach to a result or intake with the same slug.
  if (f.code.startsWith('STEP_')) return nodeOfStepDependency(dag, f.target);

  // A broken delivery target names its result through `name -> AXIS/RESULT` —
  // attach to the result (or axis) node when it exists; root-only otherwise.
  if (f.code === 'DELIVERY_TARGET_BROKEN_REFERENCE') {
    const m = / -> (.+)$/.exec(f.subject);
    return m ? nodeOfDependency(dag, m[1]) : null;
  }
  // Only review producers use review paths as finding identities. Other
  // findings may mention review storage in a path without belonging to it.
  if (f.code.startsWith('REVIEW_')) {
    if (f.code === 'REVIEW_UNREGISTERED_DIRECTORY') {
      const [root, namespace] = f.subject.split('/');
      const owner = root === 'reviews' && namespace
        ? storageNamespaceOwnerV4(dag, namespace) : undefined;
      return owner ? axisNode(owner.id) : null;
    }
    // Historical paths do not follow axis renames, and an allocated namespace
    // need not equal any axis ID. Resolve only registered review identities.
    for (const axis of dag.axes) {
      for (const registry of axis.reviews ?? []) {
        for (const review of registry.reviews) {
          const matchesReview = f.subject === review.path
            || f.subject.startsWith(`${review.path}:`)
            || f.path === review.path
            || review.intakes.some((intake) => {
              const subject = `${review.path}/intake-${intake.intake}`;
              const snapshot = `${review.path}/${intake.snapshot}`;
              return f.subject === subject || f.subject.startsWith(`${subject}:`)
                || f.path === snapshot || f.path?.startsWith(`${snapshot}/`);
            });
          if (!matchesReview) continue;
          // A review with no source-result registry remains an axis-level
          // provenance finding rather than disappearing from its axis scope.
          return findRegistryOn(axis, registry.result)
            ? reviewNode(axis.id, registry.result, String(review.review))
            : axisNode(axis.id);
        }
      }
    }
    return null;
  }
  if (f.code === 'PUBLICATION_UNREGISTERED_DIRECTORY') {
    // Unregistered publication trees (subject and target are the path) stay
    // at their owning axis — or at root scope when no axis claims the path.
    const m = /^publications\/([a-z0-9][a-z0-9-]*)/.exec(f.subject);
    const owner = m ? storageNamespaceOwnerV4(dag, m[1]) : undefined;
    return owner ? axisNode(owner.id) : null;
  }
  const revMatch = new RegExp(
    `^([a-z0-9][a-z0-9-]*)\\/([a-z0-9][a-z0-9-]*)@(${REVISION_ID_PATTERN})`,
  ).exec(f.subject);
  if (revMatch) {
    const axis = findAxisOf(dag, revMatch[1]);
    const reg = axis ? findRegistryOn(axis, revMatch[2]) : undefined;
    if (reg?.revisions.some((r) => r.revision === revMatch[3])) {
      return revisionNode(revMatch[1], revMatch[2], revMatch[3]);
    }
  }
  return nodeOfDependency(dag, f.target);
}

// ---------------------------------------------------------------------------
// Scoped diagnosis
// ---------------------------------------------------------------------------

/** A move dirties working scripts/links, not intact immutable publications.
 * Attach to the axis node without adding edges to historical result scopes. */
function replayabilityFindingsV4(dag: DagFileV4): DoctorFinding[] {
  return dag.axes.flatMap((axis): DoctorFinding[] => {
    if (!axis.replayability?.dirty) return [];
    return [{
      code: 'AXIS_REPLAYABILITY_DIRTY',
      severity: 'warning',
      scope: 'root',
      target: axis.id,
      subject: `${axis.id} replayability`,
      path: axis.path,
      expected: 'explicit acknowledgement after repair and replay/verification in the recorded environments',
      actual: `dirty since ${axis.replayability.updated_at}`,
      reason: axis.replayability.reason,
      required_action: `Dispatch a subagent to repair moved-axis scripts, links, paths and relevant cross-boundary consumers;`
        + ' run the relevant replay/verification commands in the recorded environments.'
        + ` Only after verification, acknowledge with workdir axis replayable ${axis.id} --note "<verification evidence>".`
        + ' Keep dirty and report blockers if verification cannot complete; capturing inputs, marking done,'
        + ' publishing or integrating does not verify replayability.',
    }];
  });
}

/** Deterministic order: blockers, warnings, informational, then code/target/subject/path. */
const findingCompare = (a: DoctorFinding, b: DoctorFinding): number => {
  const str = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  const rankA = a.severity === 'blocker' ? 0 : a.severity === 'warning' ? 1 : 2;
  const rankB = b.severity === 'blocker' ? 0 : b.severity === 'warning' ? 1 : 2;
  return rankA - rankB
    || str(a.code, b.code)
    || str(a.target, b.target)
    || str(a.subject, b.subject)
    || str(a.path ?? '', b.path ?? '')
    || str(a.reason, b.reason);
};

/**
 * Collect every producer's findings once, keep the scope's closure, prune
 * freshness beyond pin edges, order deterministically and link root causes.
 * Read-only: producers hash bytes, never write.
 */
export function scopedDiagnosisV4(dag: DagFileV4, workdirDir: string, scope: DiagnosisScope): Diagnosis {
  let roots: string[];
  let label: Diagnosis;
  if (scope.kind === 'root') {
    roots = dag.axes.map((a) => axisNode(a.id));
    label = { scope: 'root', findings: [] };
  } else if (scope.kind === 'axis') {
    const axis = findAxisOrRefuse(dag, scope.axis);
    roots = [axisNode(axis.id)];
    label = { scope: 'axis', axis: axis.id, findings: [] };
  } else if (scope.kind === 'result') {
    const axis = findAxisOrRefuse(dag, scope.axis);
    if (!findRegistryOn(axis, scope.result)) {
      throw new UsageRefusedError(
        `no such result on axis ${axis.id}: ${scope.result}`
          + ` (results: ${(axis.results ?? []).map((r) => r.name).join(', ') || 'none'})`,
      );
    }
    roots = [resultNode(axis.id, scope.result)];
    label = { scope: 'result', axis: axis.id, result: scope.result, findings: [] };
  } else {
    const target = findDeliveryTargetV4(dag, scope.target);
    if (!target) {
      throw new UsageRefusedError(
        `no such delivery target: ${scope.target}`
          + ` (targets: ${(dag.delivery_targets ?? []).map((t) => t.name).join(', ') || 'none'})`,
      );
    }
    const selection = resolveDeliveryTargetV4(dag, target);
    roots = selection.revision !== undefined
      ? [revisionNode(target.axis, target.result, selection.revision)]
      : selection.axis !== undefined
        ? [axisNode(selection.axis.id)]
        : [];
    label = {
      scope: 'delivery-target',
      target: scope.target,
      ...(selection.axis !== undefined ? { axis: selection.axis.id } : {}),
      findings: [],
    };
  }

  const closure = dependencyClosure(dag, workdirDir, roots);
  const findings = [
    ...replayabilityFindingsV4(dag),
    ...doctorFindingsV4(dag, workdirDir),
    ...publicationFindingsV4(dag, workdirDir),
    ...reviewFindingsV4(dag, workdirDir),
    ...intakeFindingsV4(dag),
    ...deliveryFindingsV4(dag, workdirDir),
  ].filter((f) => {
    // A delivery-target scope always shows the findings naming its own target,
    // even when no closure root exists (the axis/result are gone entirely).
    if (scope.kind === 'delivery-target'
      && f.code === 'DELIVERY_TARGET_BROKEN_REFERENCE' && f.target === scope.target) return true;
    const node = nodeOfFinding(dag, f);
    if (node === null) return scope.kind === 'root';
    if (!closure.nodes.has(node)) return false;
    // A pin prunes only upstream freshness — every other class (integrity,
    // verification, unknown evidence, review) stays visible in the pinned
    // historical closure (spec §5).
    if (closure.pruned.has(node) && f.code === 'STEP_INPUT_STALE') return false;
    return true;
  });
  findings.sort(findingCompare);

  // Root-cause links: findings on the first dependency-path node caused this
  // finding (cascaded causes link to the earliest visible cause in scope).
  const byNode = new Map<string, DoctorFinding[]>();
  for (const f of findings) {
    const node = nodeOfFinding(dag, f);
    if (node) byNode.set(node, [...(byNode.get(node) ?? []), f]);
  }
  for (const f of findings) {
    if (!f.dependency_path || f.dependency_path.length < 2) continue;
    const first = f.dependency_path[0];
    const stepCause = f.code.startsWith('STEP_')
      || (f.code === 'DELIVERY_INTEGRATION_STALE' && !first.includes('@'));
    const causeNode = stepCause ? nodeOfStepDependency(dag, first) : nodeOfDependency(dag, first);
    const causes = causeNode ? byNode.get(causeNode) ?? [] : [];
    const refs: FindingCause[] = causes
      .filter((c) => c !== f)
      .map((c) => ({
        code: c.code,
        target: c.target,
        subject: c.subject,
        ...(c.path !== undefined ? { path: c.path } : {}),
      }));
    if (refs.length > 0) f.root_causes = refs;
  }
  return { ...label, findings };
}
