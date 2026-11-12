/**
 * Named published results (ticket 05) and their command methods plus
 * verification evidence chains (ticket 06): publish manual or
 * command-produced result revisions, inspect them, explicitly select the
 * current revision and supersede result names — all through the ticket-01
 * locked commit path (spec §2/§3/§6).
 *
 * A publication stages the selected declared members plus a consumer README
 * and optional contract files into private operation-UUID staging, adds the
 * RFC 8785 canonical manifest, runs every contract-required verification
 * check against those staged bytes (outside the lock), writes the immutable
 * per-check records, installs the complete revision at its final
 * same-filesystem path and only then registers it under the lock
 * (registry-last visibility — an interrupted publication leaves an invisible
 * orphan, never a registered partial bundle).
 *
 * Revision identity is the SHA-256 of the canonical manifest preimage, which
 * binds the recorded consumed fingerprints, method descriptor and
 * member/README/contract bytes. Command methods bind ordered argv plus the
 * code state (VCS commit/tree with hashed dirty overlays/deletions, or a
 * canonical non-VCS code-file list) and the applicable environment. The
 * producer axis/step, revision index, timestamps, absolute machine paths,
 * verification records and evidence are registered beside the identity or
 * bound through it — never inside the preimage, so identical bytes under
 * different indices stay distinct events.
 *
 * Doctor publication findings are read-only: missing, changed or unexpected
 * immutable bytes — publication or verification — are reported with stable
 * codes and never repaired (spec §5).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { UsageRefusedError } from './contract.ts';
import { StalePreconditionError } from './lock.ts';
import { commitUnderLockV4, readDagV4OrThrow, resolveStepRef, type ScopeQuery } from './v4.ts';
import { findAxisOrRefuse } from './refusals.ts';
import { findIntakeOn, resolveIntakeRecordV4 } from './intakes.ts';
import { jcsStringify, parseRevisionId, revisionId, revisionIndex, revisionToken, sha256Hex } from './canonical.ts';
import { memberPathProblem, assertAcyclicStepDag, type DoctorFinding } from './handoffs.ts';
import { captureCommandMethod } from './methods.ts';
import { walkFiles } from './fsutil.ts';
import { axisStorageNamespaceV4, storageNamespaceOwnerV4 } from './storage.ts';
import {
  VERIFICATION_CHECKS_DIR,
  VERIFICATION_DIR,
  fileMismatch,
  readVerificationRecord,
  requiredChecks,
  runDeclaredChecks,
  verificationFindingsV4,
  verificationRecordBytes,
  type CheckOutcome,
} from './verification.ts';
import {
  SlugSchema,
  type AxisSpec,
  type ByteDescriptor,
  type DagFileV4,
  type PublicationMethod,
  type ResultRegistry,
  type ResultRevision,
  type StepSpecV4,
  type VerificationBinding,
} from './schema.ts';

export type { ByteDescriptor };

/** Publication gate refusal (spec §3/§5, ticket 14): a contract-required check
 *  failed against the staged bytes. The publication never registers — a
 *  revision whose required checks fail is a verification blocker, never
 *  "successful publication advancing current" (spec §3: all required checks
 *  must pass). Exit 1 (blocker class), no commit, staging removed. */
export class PublicationVerificationBlockedError extends Error {
  constructor(
    readonly checks: Array<{ check: string; outcome: 'fail'; exit_code: number | null }>,
  ) {
    const detail = checks
      .map((c) => `${c.check} (exit code ${c.exit_code ?? 'null'})`)
      .join(', ');
    super(
      `publication refused: contract-required verification failed — ${detail}`
        + ' — all required checks must pass before publication (spec §3); fix the producer bytes or the contract, then re-run publish',
    );
  }
}

// ---------------------------------------------------------------------------
// The publication manifest (spec §3) and its identity
// ---------------------------------------------------------------------------

/** One exact published-input binding in the manifest (spec §3): the intake
 *  the producer step consumed, its source `{axis, result}` and the exact full
 *  revision id resolved at publication time (pin or followed current). The
 *  revision id embeds the consumed revision's SHA-256, so identity binds the
 *  exact published-input revision hash. */
export interface ManifestInputBinding {
  intake: string;
  source: { axis: string; result: string };
  revision: string;
}

/** The closed manifest shape bound by every revision id (spec §3). `version`
 *  is the manifest schema version, not the root format version. Index,
 *  timestamps, absolute machine paths, producer identity and verification
 *  evidence are excluded — they are registered beside the identity, never
 *  inside it. */
export interface PublicationManifest {
  /** Unpublished consumed fingerprints bound from the producer step's typed
   *  inputs (spec §1/§5 — the consumer-recorded descriptors). */
  consumed: ByteDescriptor[];
  /** Exact published-input revision bindings (spec §3): every cross-axis
   *  intake the producer step consumed, resolved to its exact revision at
   *  publication time. Sorted by intake name. */
  inputs: ManifestInputBinding[];
  /** Optional contract file descriptors sorted by path. */
  contracts: ByteDescriptor[];
  /** Selected member descriptors sorted by path. */
  members: ByteDescriptor[];
  /** Closed method descriptor — manual, or a command method binding ordered
   *  argv, code state (VCS/non-VCS) and the applicable environment. */
  method: PublicationMethod;
  /** Revision-bound consumer README descriptor. */
  readme: ByteDescriptor;
  version: 1;
}

/** Type guard for one on-disk byte descriptor. */
function isByteDescriptor(value: unknown): value is ByteDescriptor {
  if (typeof value !== 'object' || value === null) return false;
  if (!('path' in value && 'length' in value && 'sha256' in value)) return false;
  return typeof value.path === 'string'
    && typeof value.length === 'number'
    && typeof value.sha256 === 'string';
}

/** Structural guard for manifests read back from disk — doctor never trusts
 *  unvalidated bytes when deriving the expected layout. */
export function isPublicationManifest(value: unknown): value is PublicationManifest {
  if (typeof value !== 'object' || value === null) return false;
  if (!('version' in value && 'consumed' in value && 'contracts' in value && 'members' in value
    && 'inputs' in value && 'method' in value && 'readme' in value)) {
    return false;
  }
  if (value.version !== 1) return false;
  const descriptors = (v: unknown): v is ByteDescriptor[] => Array.isArray(v) && v.every(isByteDescriptor);
  if (!(descriptors(value.consumed) && descriptors(value.contracts) && descriptors(value.members))) return false;
  if (!Array.isArray(value.inputs)) return false;
  for (const i of value.inputs) {
    if (typeof i !== 'object' || i === null) return false;
    if (typeof (i as ManifestInputBinding).intake !== 'string') return false;
    if (typeof (i as ManifestInputBinding).revision !== 'string') return false;
    const source = (i as ManifestInputBinding).source;
    if (typeof source !== 'object' || source === null) return false;
    if (typeof (source as ManifestInputBinding['source']).axis !== 'string') return false;
    if (typeof (source as ManifestInputBinding['source']).result !== 'string') return false;
  }
  if (!descriptors([value.readme])) return false;
  return typeof value.method === 'object' && value.method !== null
    && 'kind' in value.method
    && (value.method.kind === 'manual' || value.method.kind === 'command');
}

const byPath = (a: ByteDescriptor, b: ByteDescriptor): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

const descriptorOf = (path: string, bytes: Buffer): ByteDescriptor => ({
  path,
  length: bytes.length,
  sha256: sha256Hex(bytes),
});

/** The settled revision layout names (spec §3). */
const MEMBERS_DIR = 'members';
const CONTRACTS_DIR = 'contracts';
const MANIFEST_NAME = 'manifest.json';
const README_NAME = 'README.md';
const STAGING_PREFIX = '.staging-';

/** Controlled interruption (ticket 11): WORKDIR_PUBLISH_CRASH_POINT set to
 *  'staging', 'after-install' or 'after-register' kills the process (exit 90)
 *  at that point of the publication — exactly where a real crash would land.
 *  A true exit skips every cleanup path, so the interruption leaves precisely
 *  the artifact class a crashed publication leaves: a private staging orphan,
 *  an installed-but-unregistered final-path orphan, or nothing (the commit
 *  already replaced the root atomically). Test instrumentation only. */
function crashPoint(point: 'staging' | 'after-install' | 'after-register'): void {
  if (process.env.WORKDIR_PUBLISH_CRASH_POINT === point) process.exit(90);
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function resultOf(axis: AxisSpec, name: string): ResultRegistry | undefined {
  return (axis.results ?? []).find((r) => r.name === name);
}

/** Workdir-root-relative canonical path of one member of a step. */
function stepMemberPath(step: StepSpecV4, member: string): string {
  return step.path === '.' ? member : `${step.path}/${member}`;
}

function readInputFile(path: string, what: string): Buffer {
  let stat: Stats;
  try {
    stat = statSync(path);
  } catch {
    throw new UsageRefusedError(`${what} not found: ${path}`);
  }
  if (!stat.isFile()) throw new UsageRefusedError(`${what} is not a file: ${path}`);
  return readFileSync(path);
}

/**
 * Parse a canonical result selector: `AXIS/RESULT` or
 * `AXIS/RESULT@r<index>:sha256:<hash>`. `wantRevision` refuses the bare form
 * where an exact revision is mandatory (selection).
 */
export interface ParsedResultSelector {
  axis: string;
  result: string;
  revision?: string;
}

export function parseResultSelector(raw: string, wantRevision: boolean): ParsedResultSelector {
  const at = raw.indexOf('@');
  const base = at === -1 ? raw : raw.slice(0, at);
  const revision = at === -1 ? undefined : raw.slice(at + 1);
  const slash = base.indexOf('/');
  if (slash <= 0 || slash === base.length - 1) {
    throw new UsageRefusedError(`invalid result selector '${raw}' — use the canonical AXIS/RESULT form`);
  }
  const axis = base.slice(0, slash);
  const result = base.slice(slash + 1);
  if (!SlugSchema.safeParse(axis).success || !SlugSchema.safeParse(result).success) {
    throw new UsageRefusedError(`invalid result selector '${raw}' — axis and result names are lowercase slugs (a-z, 0-9, hyphens)`);
  }
  if (revision !== undefined && parseRevisionId(revision) === null) {
    throw new UsageRefusedError(
      `invalid revision id '${revision}' in '${raw}' — canonical form is r<index>:sha256:<64 lowercase hex>`,
    );
  }
  if (revision === undefined && wantRevision) {
    throw new UsageRefusedError(
      `selector '${raw}' needs an exact revision — append @r<index>:sha256:<hash> (canonical full ids persist)`,
    );
  }
  return { axis, result, revision };
}

// ---------------------------------------------------------------------------
// result publish
// ---------------------------------------------------------------------------

export interface PublishOptions {
  /** Producer step scope: canonical AXIS/STEP selector, bare id, --axis or
   *  cwd inference (same rules as step-scoped commands). */
  producer: ScopeQuery;
  /** Declared output of the producer step to publish from. */
  output: string;
  /** Publish under this result name (default: the declared output name) —
   *  the result-name correction path of spec §2. */
  as?: string;
  /** Selected subset of the declared members; default: every declared member
   *  (private intermediates never join a contract by accident — a subset is
   *  always explicit). */
  members?: string[];
  /** Consumer README file (revision-bound, copied as README.md). */
  readme: string;
  /** Optional contract files, stored under contracts/ by basename. */
  contracts?: string[];
  /** Optional manual-method provenance note. */
  note?: string;
  /** Ordered producer argv (ticket 06): binds a command method descriptor —
   *  VCS commit/tree with hashed dirty overlays/deletions or canonical
   *  non-VCS code files, plus runtime/platform/dependency-lock environment.
   *  Mutually exclusive with --note. */
  command?: string[];
}

export interface PublishResult {
  axis: string;
  result: string;
  step: string;
  revision: string;
  /** Workdir-root-relative path of the installed revision directory. */
  path: string;
  manifest_sha256: string;
  current_revision: string;
  members: ByteDescriptor[];
  /** Per-check outcomes recorded against the staged bytes (empty when no
   *  contract declared checks). */
  verification: Array<{ check: string; outcome: 'pass' | 'fail' }>;
  created: string;
  operation: string;
}

/**
 * The public `result publish` mutation (spec §3/§6): validate and stage
 * outside the lock, then inside the critical section revalidate the staged
 * preconditions, allocate the next revision index, install the complete
 * revision at its final path and register it — advancing current by default.
 */
export function publishResultV4(workdirDir: string, opts: PublishOptions): PublishResult {
  // -- outside the lock: resolve, validate, stage, manifest, hash -----------
  const pre = readDagV4OrThrow(workdirDir);
  const resolved = resolveStepRef(pre, workdirDir, opts.producer);
  if (!resolved.step) {
    throw new UsageRefusedError(
      'no producer step in scope: pass a canonical AXIS/STEP selector, run inside the step directory, or pass --axis <id> with the step id',
    );
  }
  const axis = resolved.axis;
  const step = resolved.step;
  const declared = (step.declared_outputs ?? []).find((d) => d.name === opts.output);
  if (!declared) {
    const names = (step.declared_outputs ?? []).map((d) => d.name);
    throw new UsageRefusedError(
      `step ${axis.id}/${step.id} declares no output '${opts.output}' (declared: ${names.join(', ') || 'none'})`
        + ` — declare it first: workdir step io ${axis.id}/${step.id} --output <name> --members <paths>`,
    );
  }
  const resultName = opts.as ?? opts.output;
  if (!SlugSchema.safeParse(resultName).success) {
    throw new UsageRefusedError(
      `invalid result name '${resultName}' — result names are lowercase ASCII slugs (a-z, 0-9, hyphens)`,
    );
  }
  const preRegistry = resultOf(axis, resultName);
  if (preRegistry?.superseded_by) {
    throw new UsageRefusedError(
      `result '${axis.id}/${resultName}' is superseded by '${preRegistry.superseded_by}'`
        + ` — publish under the corrected result name (workdir result publish --as ${preRegistry.superseded_by} ...)`,
    );
  }
  const selected = opts.members !== undefined && opts.members.length > 0
    ? [...new Set(opts.members)]
    : [...declared.members];
  for (const member of selected) {
    if (!declared.members.includes(member)) {
      throw new UsageRefusedError(
        `member '${member}' is not declared in output '${opts.output}' of ${axis.id}/${step.id}`
          + ` (declared: ${declared.members.join('; ')})`
          + ' — publish only declared members so the consumer contract stays explicit',
      );
    }
    const problem = memberPathProblem(member, selected);
    if (problem) {
      throw new UsageRefusedError(`invalid member path '${member}': ${problem}`);
    }
  }
  const memberBytes = selected.map((member) => {
    const abs = join(workdirDir, ...stepMemberPath(step, member).split('/'));
    let bytes: Buffer;
    try {
      bytes = readFileSync(abs);
    } catch {
      throw new UsageRefusedError(
        `declared member missing on disk: ${stepMemberPath(step, member)} — publication copies existing bytes only`,
      );
    }
    return { member, bytes };
  });
  const readmeBytes = readInputFile(opts.readme, 'consumer README');
  const contractNames: string[] = [];
  const contracts = (opts.contracts ?? []).map((raw) => {
    const bytes = readInputFile(raw, 'contract file');
    const name = basename(raw);
    if (contractNames.includes(name)) {
      throw new UsageRefusedError(
        `duplicate contract file name '${name}' from '${raw}' — contracts are stored by basename under`
          + ` ${CONTRACTS_DIR}/ and target names must be unique (rename one source file)`,
      );
    }
    const problem = memberPathProblem(name, contractNames);
    if (problem) {
      throw new UsageRefusedError(`invalid contract file name '${name}' from '${raw}': ${problem}`);
    }
    contractNames.push(name);
    return { name, bytes };
  });
  // Closed method descriptor (spec §3, ticket 06): a command publication
  // binds ordered argv plus the captured code state and environment; manual
  // methods never invent code, command or environment details.
  if (opts.command !== undefined && opts.note !== undefined) {
    throw new UsageRefusedError(
      '--command and --note are mutually exclusive — --note documents manual work; --command binds ordered producer argv',
    );
  }
  if (opts.command !== undefined && (opts.command.length === 0 || opts.command.some((a) => a.length === 0))) {
    throw new UsageRefusedError(
      "--command needs a non-empty ordered argv (semicolon-separated, e.g. --command 'python;scripts/build.py;--full')",
    );
  }
  const method: PublicationMethod = opts.command !== undefined
    ? captureCommandMethod(workdirDir, join(workdirDir, ...step.path.split('/')), opts.command)
    : (opts.note !== undefined ? { kind: 'manual', note: opts.note } : { kind: 'manual' });
  // Revision-bound contracts declare required check ids (spec §3) — refuse
  // malformed declaring contracts here, before anything is staged.
  const checks = requiredChecks(contracts);
  // Unpublished consumed fingerprints are bound from the recorded typed-input
  // descriptors (spec §5). Publication requires the capture to have happened
  // (spec §1: fingerprints are recorded before publication); empty
  // fingerprints are unknown evidence and refuse with the capture action.
  const consumed: ByteDescriptor[] = [];
  for (const t of step.typed_inputs ?? []) {
    if (t.fingerprints.length === 0) {
      throw new UsageRefusedError(
        `typed input ${t.step}:${t.output} on ${axis.id}/${step.id} has no recorded fingerprints`
          + ` — capture them before publishing so the manifest binds exact inputs:`
          + ` workdir step io ${axis.id}/${step.id} --capture`,
      );
    }
    for (const f of t.fingerprints) {
      if (!consumed.some((c) => c.path === f.path)) {
        consumed.push({ path: f.path, length: f.length, sha256: f.sha256 });
      }
    }
  }
  consumed.sort(byPath);
  // Exact published-input revision bindings (spec §3, ticket 14): every
  // cross-axis intake the producer step consumes resolves now — pin or
  // followed current — and binds the exact full revision id into the manifest
  // preimage. Unresolved intake inputs refuse like missing fingerprints: the
  // manifest must bind exact inputs or publish nothing.
  const inputs: ManifestInputBinding[] = [];
  for (const name of step.intake_inputs ?? []) {
    const intake = findIntakeOn(axis, name);
    if (!intake) {
      throw new UsageRefusedError(
        `producer step ${axis.id}/${step.id} consumes intake '${name}' which does not exist on axis ${axis.id}`
          + ' — fix the step first: workdir step io',
      );
    }
    const resolved = resolveIntakeRecordV4(pre, intake);
    if (resolved.resolved_revision === undefined) {
      throw new UsageRefusedError(
        `intake input '${name}' of ${axis.id}/${step.id} cannot resolve (${resolved.unresolved_reason})`
          + ' — pin or refresh it before publishing so the manifest binds exact inputs:'
          + ` workdir intake pin ${name} --revision r<index>:sha256:<hash> --reason <text> --axis ${axis.id}`,
      );
    }
    inputs.push({
      intake: intake.name,
      source: { axis: resolved.source.axis, result: resolved.source.result },
      revision: resolved.resolved_revision,
    });
  }
  inputs.sort((a, b) => (a.intake < b.intake ? -1 : a.intake > b.intake ? 1 : 0));
  const manifest: PublicationManifest = {
    consumed,
    inputs,
    contracts: contracts.map((c) => descriptorOf(c.name, c.bytes)).sort(byPath),
    members: memberBytes.map((m) => descriptorOf(m.member, m.bytes)).sort(byPath),
    method,
    readme: descriptorOf(README_NAME, readmeBytes),
    version: 1,
  };
  const manifestBytes = Buffer.from(jcsStringify(manifest), 'utf8');
  const manifestSha = sha256Hex(manifestBytes);
  const created = new Date().toISOString();
  // Outcomes are filled after the checks run against the staged bytes; the
  // records themselves are serialized in-lock once the revision id exists.
  let outcomes: CheckOutcome[] = [];

  // Private operation-UUID staging (spec §3/§6) — never generated into a
  // visible revision directory.
  const namespace = axisStorageNamespaceV4(pre, axis);
  const revisionsDir = join(workdirDir, 'publications', namespace, resultName, 'revisions');
  const staging = join(revisionsDir, `${STAGING_PREFIX}${randomUUID()}`);
  mkdirSync(join(staging, MEMBERS_DIR), { recursive: true });
  try {
    for (const { member, bytes } of memberBytes) {
      const target = join(staging, MEMBERS_DIR, ...member.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
    // Death mid-staging: members exist, the identity manifest does not — the
    // bytes can never be proven complete afterwards (staging orphan class).
    crashPoint('staging');
    writeFileSync(join(staging, README_NAME), readmeBytes);
    if (contracts.length > 0) {
      mkdirSync(join(staging, CONTRACTS_DIR), { recursive: true });
      for (const c of contracts) writeFileSync(join(staging, CONTRACTS_DIR, c.name), c.bytes);
    }
    // The exact canonical preimage bytes land on disk verbatim.
    writeFileSync(join(staging, MANIFEST_NAME), manifestBytes);
    // Contract-required verification runs against the staged bytes, outside
    // the lock (spec §3/§6). A failed required check refuses the publication
    // (ticket 14, spec §3: all required checks must pass) — nothing registers,
    // current never advances, and the failed run stays private staging that
    // is removed below; failed evidence never becomes consumer-visible state.
    outcomes = runDeclaredChecks(checks, staging);
    const failed = outcomes.filter((o) => o.outcome === 'fail');
    if (failed.length > 0) {
      throw new PublicationVerificationBlockedError(failed.map((o) => ({
        check: o.check.id,
        outcome: 'fail' as const,
        exit_code: o.exit_code,
      })));
    }
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }

  // -- inside the lock: revalidate, allocate, install, register ------------
  try {
    const result = commitUnderLockV4(workdirDir, 'result-publish', (dag, lock) => {
      const freshAxisBeforeResolve = dag.axes.find((candidate) => candidate.id === axis.id);
      const freshStepBeforeResolve = freshAxisBeforeResolve?.steps.find((candidate) => candidate.id === step.id);
      if (!freshAxisBeforeResolve || freshAxisBeforeResolve.path !== axis.path
        || !freshStepBeforeResolve || freshStepBeforeResolve.path !== step.path
        || axisStorageNamespaceV4(dag, freshAxisBeforeResolve) !== namespace) {
        throw new StalePreconditionError(
          `producer ${axis.id}/${step.id} changed identity or working path before registration — re-run publish`,
        );
      }
      const fresh = { axis: freshAxisBeforeResolve, step: freshStepBeforeResolve };
      const freshStep = fresh.step;
      const freshDeclared = (freshStep.declared_outputs ?? []).find((d) => d.name === opts.output);
      if (!freshDeclared) {
        throw new StalePreconditionError(
          `declared output '${opts.output}' on ${axis.id}/${step.id} was removed before registration`,
        );
      }
      if (JSON.stringify(freshDeclared.members) !== JSON.stringify(declared.members)) {
        throw new StalePreconditionError(
          `declared output '${opts.output}' members changed before registration — re-run publish`,
        );
      }
      if (JSON.stringify(freshStep.typed_inputs ?? null) !== JSON.stringify(step.typed_inputs ?? null)) {
        throw new StalePreconditionError(
          `typed inputs of ${axis.id}/${step.id} changed before registration — re-run publish`,
        );
      }
      // The bound published-input revisions are exact identity preimage
      // members: an intake that resolved differently under the latest root
      // would make the staged manifest lie about its inputs — abort.
      const freshInputs: ManifestInputBinding[] = (freshStep.intake_inputs ?? []).map((name) => {
        const intake = findIntakeOn(fresh.axis, name);
        if (!intake) {
          throw new StalePreconditionError(
            `intake input '${name}' of ${axis.id}/${step.id} disappeared before registration`,
          );
        }
        const resolved = resolveIntakeRecordV4(dag, intake);
        if (resolved.resolved_revision === undefined) {
          throw new StalePreconditionError(
            `intake input '${name}' of ${axis.id}/${step.id} no longer resolves before registration`
              + ` (${resolved.unresolved_reason}) — re-run publish`,
          );
        }
        return {
          intake: intake.name,
          source: { axis: resolved.source.axis, result: resolved.source.result },
          revision: resolved.resolved_revision,
        };
      }).sort((a, b) => (a.intake < b.intake ? -1 : a.intake > b.intake ? 1 : 0));
      if (JSON.stringify(freshInputs) !== JSON.stringify(inputs)) {
        throw new StalePreconditionError(
          `resolved intake inputs of ${axis.id}/${step.id} moved before registration — re-run publish`,
        );
      }
      const freshAxis = fresh.axis;
      freshAxis.storage_namespace = namespace;
      const freshRegistry = resultOf(freshAxis, resultName);
      if (freshRegistry?.superseded_by) {
        throw new StalePreconditionError(
          `result '${resultName}' was superseded by '${freshRegistry.superseded_by}' before registration`,
        );
      }
      // Indices are monotonic per result: max(index)+1 over registered
      // revisions. An existing final path is never overwritten — allocation
      // skips it (a never-registered orphan keeps its path until explicit
      // recovery; identical hashes under different indices stay distinct
      // events).
      const registry: ResultRegistry = freshRegistry ?? { name: resultName, revisions: [] };
      let index = registry.revisions.reduce((max, rev) => Math.max(max, revisionIndex(rev.revision)), 0) + 1;
      let revision = revisionId(index, manifestSha);
      let finalAbs = join(revisionsDir, revisionToken(revision));
      while (existsSync(finalAbs)) {
        index += 1;
        revision = revisionId(index, manifestSha);
        finalAbs = join(revisionsDir, revisionToken(revision));
      }
      // Immutable per-check records bind the final revision id (allocated
      // here) plus the producer manifest hash, outcome, verifier method and
      // evidence hashes (spec §3). Verification never enters revision
      // identity: the registry binds each record by path/length/SHA-256.
      const verification: VerificationBinding[] = [];
      if (outcomes.length > 0) {
        mkdirSync(join(staging, VERIFICATION_DIR, 'checks'), { recursive: true });
        for (const o of outcomes) {
          const recordRel = `${VERIFICATION_CHECKS_DIR}/${o.check.id}.json`;
          const bytes = verificationRecordBytes(o, revision, manifestSha);
          writeFileSync(join(staging, ...recordRel.split('/')), bytes);
          verification.push({
            check: o.check.id,
            path: recordRel,
            length: bytes.length,
            sha256: sha256Hex(bytes),
          });
        }
      }
      // Complete bytes install at the final same-filesystem path BEFORE the
      // registry entry exists — registry-last visibility (spec §6). A crash
      // here leaves an invisible, doctor-visible orphan.
      renameSync(staging, finalAbs);
      // Death between installation and registration: the complete revision
      // exists at its final path but no registry entry names it (invisible
      // final-path orphan class).
      crashPoint('after-install');
      const relPath = ['publications', namespace, resultName, 'revisions', revisionToken(revision)].join('/');
      const record: ResultRevision = {
        revision,
        produced_by: { axis: axis.id, step: step.id },
        path: relPath,
        manifest_sha256: manifestSha,
        created,
        ...(verification.length > 0 ? { verification } : {}),
      };
      registry.revisions = [...registry.revisions, record];
      // Advance current BEFORE the guards: both the follower-visibility
      // findings and the cycle check must judge the dag with the NEW
      // resolution (a follower edge re-pointed at this revision can close a
      // cycle — that refusal must still fire).
      registry.current_revision = revision;
      if (!freshRegistry) freshAxis.results = [...(freshAxis.results ?? []), registry];
      assertAcyclicStepDag(dag, `publication '${axis.id}/${resultName}@${revision}'`);
      return {
        axis: axis.id,
        result: resultName,
        step: step.id,
        revision,
        path: relPath,
        manifest_sha256: manifestSha,
        current_revision: revision,
        members: manifest.members,
        verification: outcomes.map((o) => ({ check: o.check.id, outcome: o.outcome })),
        created,
        operation: lock.operation_uuid,
      };
    });
    // Death after the atomic root replacement: registration is all-or-nothing
    // (old-complete or new-complete root), so the only observable state here
    // is the fully registered revision — never a partial registration.
    crashPoint('after-register');
    return result;
  } catch (e) {
    // stale precondition or platform failure — the staging directory never
    // became a revision; nothing partial is registered or visible
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}

// ---------------------------------------------------------------------------
// result show
// ---------------------------------------------------------------------------

export interface ResultShowData {
  axis: string;
  result: {
    name: string;
    superseded_by?: string;
    current_revision?: string;
    revisions: ResultRevision[];
  };
  /** The current revision (or the exact one selected with @) plus its
   *  on-disk manifest when readable. */
  revision?: Record<string, unknown>;
}

/** Read-only result inspection (spec §8): registry summary by default, one
 *  exact revision's detail with `AXIS/RESULT@r<index>:sha256:<hash>`. */
export function showResultV4(workdirDir: string, rawSelector: string): ResultShowData {
  const sel = parseResultSelector(rawSelector, false);
  const dag = readDagV4OrThrow(workdirDir);
  const axis = findAxisOrRefuse(dag, sel.axis);
  const registry = resultOf(axis, sel.result);
  if (!registry) {
    const names = (axis.results ?? []).map((r) => r.name);
    throw new UsageRefusedError(
      `no such result in axis ${axis.id}: ${sel.result} (results: ${names.join(', ') || 'none'})`,
    );
  }
  const selectedRevision = sel.revision ?? registry.current_revision ?? undefined;
  let revisionDetail: Record<string, unknown> | undefined;
  if (selectedRevision !== undefined) {
    const record = registry.revisions.find((r) => r.revision === selectedRevision);
    if (record) {
      const manifestAbs = join(workdirDir, ...record.path.split('/'), MANIFEST_NAME);
      const detail: Record<string, unknown> = {
        revision: record.revision,
        produced_by: { axis: record.produced_by.axis, step: record.produced_by.step },
        path: record.path,
        manifest_sha256: record.manifest_sha256,
        created: record.created,
      };
      try {
        detail.manifest = JSON.parse(readFileSync(manifestAbs, 'utf8')) as unknown;
      } catch (e) {
        detail.manifest_error = (e as Error).message;
      }
      // Registered verification bindings plus the on-disk outcome each record
      // carries (spec §8) — unreadable records omit the outcome instead of
      // inventing one; doctor reports the integrity finding.
      const verification = (record.verification ?? []).map((b) => {
        const onDisk = readVerificationRecord(join(workdirDir, ...record.path.split('/'), ...b.path.split('/')));
        return {
          check: b.check,
          path: b.path,
          sha256: b.sha256,
          ...(onDisk !== undefined
            ? {
                outcome: onDisk.outcome,
                exit_code: onDisk.verifier.exit_code ?? null,
                evidence: onDisk.evidence.length,
              }
            : {}),
        };
      });
      if (verification.length > 0) detail.verification = verification;
      revisionDetail = detail;
    }
  }
  return {
    axis: axis.id,
    result: {
      name: registry.name,
      ...(registry.superseded_by ? { superseded_by: registry.superseded_by } : {}),
      ...(registry.current_revision ? { current_revision: registry.current_revision } : {}),
      revisions: registry.revisions,
    },
    ...(revisionDetail !== undefined ? { revision: revisionDetail } : {}),
  };
}

// ---------------------------------------------------------------------------
// result select
// ---------------------------------------------------------------------------

export interface SelectResultData {
  axis: string;
  result: string;
  previous_current?: string;
  current_revision: string;
  operation: string;
}

/**
 * The public `result select` mutation (spec §2 user stories 20/22): an exact
 * existing revision becomes current. Deliberate selection only — there is no
 * newest-directory fallback, and superseded results keep their revisions
 * selectable (pins and explicit selections stay valid).
 */
export function selectResultRevisionV4(workdirDir: string, rawSelector: string): SelectResultData {
  const sel = parseResultSelector(rawSelector, true);
  return commitUnderLockV4(workdirDir, 'result-select', (dag, lock) => {
    const axis = findAxisOrRefuse(dag, sel.axis);
    const registry = resultOf(axis, sel.result);
    if (!registry) {
      const names = (axis.results ?? []).map((r) => r.name);
      throw new UsageRefusedError(
        `no such result in axis ${axis.id}: ${sel.result} (results: ${names.join(', ') || 'none'})`,
      );
    }
    const record = registry.revisions.find((r) => r.revision === sel.revision);
    if (!record) {
      throw new UsageRefusedError(
        `result ${axis.id}/${sel.result} has no revision ${sel.revision}`
          + ` (registered: ${registry.revisions.map((r) => r.revision).join(', ') || 'none'})`
          + ' — selection reselects existing revisions only',
      );
    }
    const previous = registry.current_revision ?? undefined;
    registry.current_revision = sel.revision;
    // Re-pointing current moves follower edges to this revision's producer —
    // refuse when that would close a cross-axis step-DAG cycle (the check
    // judges the dag with the NEW resolution). A followed branch consumer
    // whose anchor range the new revision leaves keeps moving by design
    // (spec §1 US21/US29); staleness surfaces through the freshness model.
    assertAcyclicStepDag(dag, `selection '${axis.id}/${sel.result}@${sel.revision}'`);
    return {
      axis: axis.id,
      result: registry.name,
      ...(previous !== undefined ? { previous_current: previous } : {}),
      current_revision: sel.revision,
      operation: lock.operation_uuid,
    };
  });
}

// ---------------------------------------------------------------------------
// result supersede
// ---------------------------------------------------------------------------

export interface SupersedeResultData {
  axis: string;
  result: string;
  superseded_by: string;
  operation: string;
}

/**
 * The public `result supersede` mutation (spec §2): marks an old result name
 * superseded by a corrected result that already exists in the same axis.
 * Historical revisions stay registered and selectable; current pickers hide
 * the old name by default.
 */
export function supersedeResultV4(workdirDir: string, oldRaw: string, newRaw: string): SupersedeResultData {
  const oldSel = parseResultSelector(oldRaw, false);
  const newSel = parseResultSelector(newRaw, false);
  if (oldSel.axis !== newSel.axis) {
    throw new UsageRefusedError(
      `result supersession stays within one axis: '${oldSel.axis}' vs '${newSel.axis}'`,
    );
  }
  if (oldSel.result === newSel.result) {
    throw new UsageRefusedError(`a result cannot supersede itself: ${oldSel.result}`);
  }
  return commitUnderLockV4(workdirDir, 'result-supersede', (dag, lock) => {
    const axis = findAxisOrRefuse(dag, oldSel.axis);
    const oldRegistry = resultOf(axis, oldSel.result);
    if (!oldRegistry) {
      const names = (axis.results ?? []).map((r) => r.name);
      throw new UsageRefusedError(
        `no such result in axis ${axis.id}: ${oldSel.result} (results: ${names.join(', ') || 'none'})`,
      );
    }
    const newRegistry = resultOf(axis, newSel.result);
    if (!newRegistry) {
      throw new UsageRefusedError(
        `corrected result ${axis.id}/${newSel.result} does not exist yet`
          + ` — publish it first (workdir result publish --as ${newSel.result} ...), then supersede ${oldSel.result}`,
      );
    }
    if (newRegistry.superseded_by) {
      throw new UsageRefusedError(
        `corrected result ${axis.id}/${newSel.result} is itself superseded by '${newRegistry.superseded_by}'`,
      );
    }
    oldRegistry.superseded_by = newSel.result;
    return {
      axis: axis.id,
      result: oldSel.result,
      superseded_by: newSel.result,
      operation: lock.operation_uuid,
    };
  });
}

// ---------------------------------------------------------------------------
// Read-only doctor: publication integrity and registry references (spec §5)
// ---------------------------------------------------------------------------

function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

interface FindingBase {
  severity: 'blocker' | 'informational';
  scope: 'root';
  target: string;
  subject: string;
}

/**
 * Immutable-byte integrity for one registered revision (spec §5): every
 * manifest/member/README/contract byte is checked against the manifest
 * descriptors and the registered identity, and bytes outside the settled
 * layout are unexpected. Read-only — findings carry restore actions, never
 * repairs.
 */
function revisionIntegrityFindings(
  axisId: string,
  resultName: string,
  rev: ResultRevision,
  workdirDir: string,
): DoctorFinding[] {
  const base: FindingBase = {
    severity: 'blocker',
    scope: 'root',
    target: `${axisId}/${resultName}`,
    subject: `${axisId}/${resultName}@${rev.revision}`,
  };
  const findings: DoctorFinding[] = [];
  const revAbs = join(workdirDir, ...rev.path.split('/'));
  const revStat = existsSync(revAbs) ? statSync(revAbs) : undefined;
  if (revStat === undefined || !revStat.isDirectory()) {
    findings.push({
      ...base,
      code: 'PUBLICATION_MISSING_BYTES',
      path: rev.path,
      expected: 'installed revision directory',
      actual: 'missing',
      reason: 'the registered revision directory is missing from disk',
      required_action: `restore the revision bytes at ${rev.path} or hand-edit the registry — doctor never repairs`,
    });
    return findings;
  }
  const manifestAbs = join(revAbs, MANIFEST_NAME);
  let manifest: PublicationManifest | null = null;
  if (!existsSync(manifestAbs)) {
    findings.push({
      ...base,
      code: 'PUBLICATION_MISSING_BYTES',
      path: `${rev.path}/${MANIFEST_NAME}`,
      expected: `sha256:${rev.manifest_sha256}`,
      actual: 'missing',
      reason: 'the revision manifest is missing — revision identity cannot be verified',
      required_action: `restore ${rev.path}/${MANIFEST_NAME} — doctor never repairs`,
    });
  } else {
    try {
      const parsed: unknown = JSON.parse(readFileSync(manifestAbs, 'utf8'));
      const digest = sha256Hex(Buffer.from(jcsStringify(parsed), 'utf8'));
      if (digest !== rev.manifest_sha256) {
        findings.push({
          ...base,
          code: 'PUBLICATION_CHANGED_BYTES',
          path: `${rev.path}/${MANIFEST_NAME}`,
          expected: `sha256:${rev.manifest_sha256}`,
          actual: `sha256:${digest}`,
          reason: 'the manifest no longer hashes to the registered revision identity',
          required_action: `restore the manifest bytes of ${rev.revision} — doctor never repairs`,
        });
      } else if (!isPublicationManifest(parsed)) {
        findings.push({
          ...base,
          code: 'PUBLICATION_CHANGED_BYTES',
          path: `${rev.path}/${MANIFEST_NAME}`,
          expected: 'a v1 publication manifest',
          actual: 'canonical hash matches but the manifest shape is not a v1 publication manifest',
          reason: 'the manifest content does not match the settled descriptor layout',
          required_action: `restore the manifest bytes of ${rev.revision} — doctor never repairs`,
        });
      } else {
        manifest = parsed;
      }
    } catch (e) {
      findings.push({
        ...base,
        code: 'PUBLICATION_CHANGED_BYTES',
        path: `${rev.path}/${MANIFEST_NAME}`,
        expected: `sha256:${rev.manifest_sha256}`,
        actual: `unparseable: ${(e as Error).message}`,
        reason: 'the manifest is not valid JSON',
        required_action: `restore ${rev.path}/${MANIFEST_NAME} — doctor never repairs`,
      });
    }
  }
  if (!manifest) return findings; // deeper checks need the manifest descriptors

  for (const m of manifest.members) {
    const actual = fileMismatch(join(revAbs, MEMBERS_DIR, ...m.path.split('/')), m);
    if (actual !== null) {
      findings.push({
        ...base,
        code: actual === 'missing' ? 'PUBLICATION_MISSING_BYTES' : 'PUBLICATION_CHANGED_BYTES',
        path: `${rev.path}/${MEMBERS_DIR}/${m.path}`,
        expected: `sha256:${m.sha256} length ${m.length}`,
        actual,
        reason: actual === 'missing'
          ? 'a published member is missing'
          : 'a published member changed after registration',
        required_action: `restore ${rev.path}/${MEMBERS_DIR}/${m.path} — doctor never repairs`,
      });
    }
  }
  const readmeActual = fileMismatch(join(revAbs, README_NAME), manifest.readme);
  if (readmeActual !== null) {
    findings.push({
      ...base,
      code: readmeActual === 'missing' ? 'PUBLICATION_MISSING_BYTES' : 'PUBLICATION_CHANGED_BYTES',
      path: `${rev.path}/${README_NAME}`,
      expected: `sha256:${manifest.readme.sha256} length ${manifest.readme.length}`,
      actual: readmeActual,
      reason: readmeActual === 'missing'
        ? 'the consumer README is missing'
        : 'the consumer README changed after registration',
      required_action: `restore ${rev.path}/${README_NAME} — doctor never repairs`,
    });
  }
  for (const c of manifest.contracts) {
    const actual = fileMismatch(join(revAbs, CONTRACTS_DIR, ...c.path.split('/')), c);
    if (actual !== null) {
      findings.push({
        ...base,
        code: actual === 'missing' ? 'PUBLICATION_MISSING_BYTES' : 'PUBLICATION_CHANGED_BYTES',
        path: `${rev.path}/${CONTRACTS_DIR}/${c.path}`,
        expected: `sha256:${c.sha256} length ${c.length}`,
        actual,
        reason: actual === 'missing'
          ? 'a published contract file is missing'
          : 'a published contract file changed after registration',
        required_action: `restore ${rev.path}/${CONTRACTS_DIR}/${c.path} — doctor never repairs`,
      });
    }
  }
  // Unexpected bytes: everything outside the settled layout is an integrity
  // finding, even when every declared byte is intact. verification/ has its
  // own settled checks/evidence layout (ticket 06) — validated by the
  // verification findings, not flagged here as a whole.
  const declaredMembers = new Set(manifest.members.map((m) => m.path));
  for (const f of walkFiles(join(revAbs, MEMBERS_DIR))) {
    if (!declaredMembers.has(f.rel)) {
      findings.push({
        ...base,
        code: 'PUBLICATION_UNEXPECTED_BYTES',
        path: `${rev.path}/${MEMBERS_DIR}/${f.rel}`,
        actual: 'undeclared file',
        reason: 'the members directory contains a file outside the manifest',
        required_action: `move or remove ${rev.path}/${MEMBERS_DIR}/${f.rel} — doctor never repairs`,
      });
    }
  }
  const declaredContracts = new Set(manifest.contracts.map((c) => c.path));
  for (const f of walkFiles(join(revAbs, CONTRACTS_DIR))) {
    if (!declaredContracts.has(f.rel)) {
      findings.push({
        ...base,
        code: 'PUBLICATION_UNEXPECTED_BYTES',
        path: `${rev.path}/${CONTRACTS_DIR}/${f.rel}`,
        actual: 'undeclared file',
        reason: 'the contracts directory contains a file outside the manifest',
        required_action: `move or remove ${rev.path}/${CONTRACTS_DIR}/${f.rel} — doctor never repairs`,
      });
    }
  }
  const contractsDeclared = manifest.contracts.length > 0;
  for (const entry of readdirSync(revAbs, { withFileTypes: true })) {
    const allowed = entry.name === MANIFEST_NAME
      || entry.name === README_NAME
      || (entry.isDirectory() && entry.name === MEMBERS_DIR)
      || (entry.isDirectory() && entry.name === CONTRACTS_DIR && contractsDeclared)
      || (entry.isDirectory() && entry.name === VERIFICATION_DIR);
    if (!allowed) {
      findings.push({
        ...base,
        code: 'PUBLICATION_UNEXPECTED_BYTES',
        path: `${rev.path}/${entry.name}`,
        actual: entry.isDirectory() ? 'unexpected directory' : 'unexpected file',
        reason: 'the revision directory contains bytes outside the settled layout'
          + ` (${MANIFEST_NAME}, ${README_NAME}, ${MEMBERS_DIR}/, ${CONTRACTS_DIR}/ when contracts are declared,`
          + ` ${VERIFICATION_DIR}/)`,
        required_action: `move or remove ${rev.path}/${entry.name} — doctor never repairs`,
      });
    }
  }
  return findings;
}

/**
 * Root-scope publication findings (ticket 05, spec §5): immutable-byte
 * integrity for every registered revision, dangling registry references, and
 * informational visibility for unregistered publication directories. Read-only
 * — nothing is repaired, deleted or rehashed on disk.
 */
export function publicationFindingsV4(dag: DagFileV4, workdirDir: string): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  const publicationsAbs = join(workdirDir, 'publications');
  const unregistered = (path: string, actual: string): void => {
    findings.push({
      code: 'PUBLICATION_UNREGISTERED_DIRECTORY',
      severity: 'informational',
      scope: 'root',
      target: path,
      subject: path,
      path,
      actual,
      reason: 'an unregistered publication directory is invisible to consumers (registry-last visibility)'
        + ' — an interrupted publication leaves no authoritative state',
      required_action: 'inspect it, then remove it manually or re-run the publication —'
        + ' an existing orphan path is never overwritten and doctor never deletes',
    });
  };
  for (const axisDir of listDirs(publicationsAbs)) {
    const axis = storageNamespaceOwnerV4(dag, axisDir);
    if (!axis) {
      unregistered(`publications/${axisDir}`, 'no axis registers publications here');
      continue;
    }
    const results = axis.results ?? [];
    const registeredPaths = new Set(results.flatMap((r) => r.revisions.map((rev) => rev.path)));
    for (const resultDir of listDirs(join(publicationsAbs, axisDir))) {
      if (![...registeredPaths].some((path) => path.startsWith(`publications/${axisDir}/${resultDir}/`))
        && !results.some((result) => result.name === resultDir)) {
        unregistered(`publications/${axisDir}/${resultDir}`, 'no result registry shares this name');
        continue;
      }
      const revisionsAbs = join(publicationsAbs, axisDir, resultDir, 'revisions');
      for (const tokenDir of listDirs(revisionsAbs)) {
        if (!registeredPaths.has(`publications/${axisDir}/${resultDir}/revisions/${tokenDir}`)) {
          unregistered(`publications/${axisDir}/${resultDir}/revisions/${tokenDir}`, 'no registered revision uses this directory');
        }
      }
    }
  }
  for (const axis of dag.axes) {
    const results = axis.results ?? [];
    for (const result of results) {
      if (result.superseded_by && !results.some((r) => r.name === result.superseded_by)) {
        findings.push({
          code: 'RESULT_SUPERSEDED_TARGET_MISSING',
          severity: 'blocker',
          scope: 'root',
          target: `${axis.id}/${result.name}`,
          subject: `${axis.id}/${result.name}`,
          expected: `superseding result '${result.superseded_by}' registered in axis ${axis.id}`,
          actual: 'no such result registered',
          reason: 'the result names a superseding result that is not registered',
          required_action: `publish ${axis.id}/${result.superseded_by} first or hand-edit workdir-dag.yaml — doctor never repairs`,
        });
      }
      if (result.current_revision && !result.revisions.some((r) => r.revision === result.current_revision)) {
        findings.push({
          code: 'RESULT_CURRENT_REVISION_MISSING',
          severity: 'blocker',
          scope: 'root',
          target: `${axis.id}/${result.name}`,
          subject: `${axis.id}/${result.name}@${result.current_revision}`,
          expected: 'the current revision to be registered',
          actual: 'no registered revision carries this id',
          reason: 'the explicit current-revision selector names an unregistered revision',
          required_action: `select a registered revision: workdir result select ${axis.id}/${result.name}@r<index>:sha256:<hash>`,
        });
      }
      for (const rev of result.revisions) {
        findings.push(...revisionIntegrityFindings(axis.id, result.name, rev, workdirDir));
        findings.push(...revisionVerificationFindings(axis.id, result.name, rev, workdirDir));
      }
    }
  }
  return findings;
}

/**
 * Verification-chain findings for one registered revision (ticket 06, spec
 * §5). Only contract files whose bytes match the manifest descriptors count
 * as intact for requirement derivation — tampered contract bytes are already
 * publication-integrity findings, and a broken manifest leaves no intact
 * contracts while registry-bound records and unexpected verification bytes
 * are still checked.
 */
function revisionVerificationFindings(
  axisId: string,
  resultName: string,
  rev: ResultRevision,
  workdirDir: string,
): DoctorFinding[] {
  const revAbs = join(workdirDir, ...rev.path.split('/'));
  const manifestAbs = join(revAbs, MANIFEST_NAME);
  const intact: Array<{ name: string; bytes: Buffer }> = [];
  if (existsSync(manifestAbs)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(manifestAbs, 'utf8'));
      const digest = sha256Hex(Buffer.from(jcsStringify(parsed), 'utf8'));
      if (digest === rev.manifest_sha256 && isPublicationManifest(parsed)) {
        for (const c of parsed.contracts) {
          const abs = join(revAbs, CONTRACTS_DIR, ...c.path.split('/'));
          try {
            if (fileMismatch(abs, c) === null) intact.push({ name: c.path, bytes: readFileSync(abs) });
          } catch {
            // unreadable contract bytes are not intact — the integrity walk reports them
          }
        }
      }
    } catch {
      // manifest-level findings already cover an unparseable manifest
    }
  }
  return verificationFindingsV4(axisId, resultName, rev, workdirDir, intact);
}
