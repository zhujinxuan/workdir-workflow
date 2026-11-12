/**
 * Human review instances and immutable intake snapshots (ticket 07, spec §4).
 *
 * A review instance is an independent editable `live/` copy of selected
 * published revision members at `reviews/<axis>/<result>/review-<n>/`, with
 * exact source revision/member provenance anchored in the root review
 * registry (the workdir DAG). Live bytes are ordinary copies — never
 * hardlinks — and their later drift is expected: it never enters publication
 * or intake identity.
 *
 * Explicit `review intake` copies the saved live members into a new immutable
 * numbered snapshot under `intakes/<decimal>/`, allocated monotonically
 * without reuse. Capture verifies live hashes before and after copying: an
 * Office/sharing lock (unreadable live member) or a mid-capture byte change
 * aborts the whole intake without touching live bytes or leaving a usable
 * snapshot. Each intake record binds every snapshot member by path, length
 * and SHA-256 and carries independent reconciliation state — resolving one
 * intake never resolves a later one.
 *
 * Doctor findings are read-only (spec §5): provenance corruption and intake
 * snapshot damage are blockers; live/reconciliation drift is expected and
 * informational. Nothing is repaired, rehashed back or deleted.
 *
 * All mutations go through the ticket-01 locked commit path: computation,
 * hashing and copying stay outside the lock; the critical section revalidates
 * the latest root, allocates the monotonically unique id, installs the
 * complete artifact at its final path and registers it atomically.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { UsageRefusedError } from './contract.ts';
import { NonCommitError, StalePreconditionError } from './lock.ts';
import { commitUnderLockV4, readDagV4OrThrow } from './v4.ts';
import { findAxisOrRefuse } from './refusals.ts';
import { walkFiles } from './fsutil.ts';
import { axisStorageNamespaceV4, storageNamespaceOwnerV4 } from './storage.ts';
import { isPublicationManifest, parseResultSelector, type ByteDescriptor, type PublicationManifest } from './results.ts';
import { jcsStringify, sha256Hex } from './canonical.ts';
import type { DoctorFinding } from './handoffs.ts';
import {
  SlugSchema,
  type AxisSpec,
  type DagFileV4,
  type ResultRevision,
  type ReviewByteDescriptor,
  type ReviewDisposition,
  type ReviewIntakeRecord,
  type ReviewIntakeState,
  type ReviewRecord,
  type ReviewRegistry,
} from './schema.ts';

/** Review intake capture aborted on a sharing lock or a mid-capture change:
 *  nothing was committed, live bytes are untouched, no snapshot is usable
 *  (spec exit 3 — a non-commit, not an error). */
export class CaptureAbortedError extends NonCommitError {
  constructor(message: string) {
    super('capture-aborted', message);
  }
}

// ---------------------------------------------------------------------------
// Storage layout and shared helpers
// ---------------------------------------------------------------------------

const LIVE_DIR = 'live';
const INTAKES_DIR = 'intakes';
const MEMBERS_DIR = 'members';
const MANIFEST_NAME = 'manifest.json';
const STAGING_PREFIX = '.staging-';

function findRegistryOrRefuse(axis: AxisSpec, result: string): ReviewRegistry {
  const registry = (axis.reviews ?? []).find((r) => r.result === result);
  if (!registry) {
    const names = (axis.reviews ?? []).map((r) => r.result);
    throw new UsageRefusedError(
      `no reviews for result ${axis.id}/${result} (reviewed results: ${names.join(', ') || 'none'})`
        + ' — create one first: workdir review new ' + `${axis.id}/${result}`,
    );
  }
  return registry;
}

function findReviewOrRefuse(registry: ReviewRegistry, review: number): ReviewRecord {
  const record = registry.reviews.find((r) => r.review === review);
  if (!record) {
    const ids = registry.reviews.map((r) => `review-${r.review}`);
    throw new UsageRefusedError(
      `no such review: ${registry.result}/review-${review} (registered: ${ids.join(', ') || 'none'})`,
    );
  }
  return record;
}

function findIntakeOrRefuse(review: ReviewRecord, intake: number): ReviewIntakeRecord {
  const record = review.intakes.find((i) => i.intake === intake);
  if (!record) {
    const ids = review.intakes.map((i) => String(i.intake));
    throw new UsageRefusedError(
      `no such intake: review-${review.review}/intake-${intake} (captured: ${ids.join(', ') || 'none'})`,
    );
  }
  return record;
}

/** Directories of dir, names only; [] when dir is absent. */
function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** Remove an aborted capture's staging tree. When this capture created the
 *  `intakes/` parent itself and nothing else lives there (no snapshots, no
 *  orphan numbers), the parent goes too: an aborted intake must not leave
 *  bytes that could read as a snapshot. A populated parent survives — its
 *  snapshots are registered or doctor-visible orphans. */
function discardCapture(intakesRoot: string, staging: string, createdIntakesRoot: boolean): void {
  rmSync(staging, { recursive: true, force: true });
  if (createdIntakesRoot) {
    try {
      if (readdirSync(intakesRoot).length === 0) rmSync(intakesRoot, { recursive: true });
    } catch {
      // parent not listable — leave it for doctor's orphan findings
    }
  }
}

/** Read one live review member. A missing file is a usage refusal (the saved
 *  review is incomplete); a sharing/permission lock aborts the capture
 *  (exit 3 non-commit) — never a partial snapshot, never touched live bytes. */
function readLiveBytes(abs: string, canon: string): Buffer {
  let stat: Stats;
  try {
    stat = statSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new UsageRefusedError(
        `live member missing: ${canon} — a review intake captures every saved live member;`
          + ' restore or remove the member first',
      );
    }
    throw new CaptureAbortedError(
      `live member is locked or unreadable: ${canon} (${code ?? 'unknown error'})`
        + ' — close the document in the editing application and retry the intake',
    );
  }
  if (!stat.isFile()) {
    throw new UsageRefusedError(`live member is not a file: ${canon}`);
  }
  try {
    return readFileSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new CaptureAbortedError(
      `live member is locked or unreadable: ${canon} (${code ?? 'unknown error'})`
        + ' — close the document in the editing application and retry the intake',
    );
  }
}

/** Read and verify a revision's canonical manifest: null when missing,
 *  changed or malformed — publication doctor findings own that corruption. */
function readRevisionManifest(workdirDir: string, rev: ResultRevision): PublicationManifest | null {
  try {
    const abs = join(workdirDir, ...rev.path.split('/'), MANIFEST_NAME);
    const parsed: unknown = JSON.parse(readFileSync(abs, 'utf8'));
    if (sha256Hex(Buffer.from(jcsStringify(parsed), 'utf8')) !== rev.manifest_sha256) return null;
    if (!isPublicationManifest(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Read published member bytes and verify them against the manifest
 *  descriptor before they become review live copies (provenance exactness). */
function readVerifiedMember(workdirDir: string, rev: ResultRevision, d: ByteDescriptor): Buffer {
  const abs = join(workdirDir, ...rev.path.split('/'), MEMBERS_DIR, ...d.path.split('/'));
  let bytes: Buffer;
  try {
    bytes = readFileSync(abs);
  } catch {
    throw new UsageRefusedError(
      `published member missing on disk: ${rev.path}/${MEMBERS_DIR}/${d.path}`
        + ` — the source revision ${rev.revision} is damaged; run workdir doctor for the full report`,
    );
  }
  if (sha256Hex(bytes) !== d.sha256 || bytes.length !== d.length) {
    throw new UsageRefusedError(
      `published member does not match its manifest descriptor: ${rev.path}/${MEMBERS_DIR}/${d.path}`
        + ` — the source revision ${rev.revision} is damaged; run workdir doctor for the full report`,
    );
  }
  return bytes;
}

/**
 * Parse a review selector: `AXIS/RESULT`, `AXIS/RESULT/review-N` or
 * `AXIS/RESULT/review-N/intake-K` (decimal). `review new` additionally accepts
 * the `AXIS/RESULT@r<index>:sha256:<hash>` form — parse it with
 * `parseResultSelector` there.
 */
export interface ParsedReviewSelector {
  axis: string;
  result: string;
  review?: number;
  intake?: number;
}

export function parseReviewSelector(raw: string): ParsedReviewSelector {
  if (raw.includes('@')) {
    throw new UsageRefusedError(
      `invalid review selector '${raw}' — only 'workdir review new' takes a revision`
        + " (@r<index>:sha256:<hash>); show/intake/resolve address existing reviews",
    );
  }
  const parts = raw.split('/');
  if (parts.length < 2 || parts.length > 4) {
    throw new UsageRefusedError(
      `invalid review selector '${raw}' — use AXIS/RESULT, AXIS/RESULT/review-N`
        + ' or AXIS/RESULT/review-N/intake-K',
    );
  }
  const [axis, result, reviewPart, intakePart] = parts;
  if (!SlugSchema.safeParse(axis).success || !SlugSchema.safeParse(result).success) {
    throw new UsageRefusedError(
      `invalid review selector '${raw}' — axis and result names are lowercase slugs (a-z, 0-9, hyphens)`,
    );
  }
  let review: number | undefined;
  let intake: number | undefined;
  if (reviewPart !== undefined) {
    const m = /^review-([1-9][0-9]*)$/.exec(reviewPart);
    if (!m) {
      throw new UsageRefusedError(
        `invalid review selector '${raw}' — reviews are addressed as review-<decimal>`,
      );
    }
    review = Number.parseInt(m[1], 10);
  }
  if (intakePart !== undefined) {
    if (!/^[1-9][0-9]*$/.test(intakePart)) {
      throw new UsageRefusedError(
        `invalid review selector '${raw}' — intakes are addressed by their decimal snapshot number`,
      );
    }
    intake = Number.parseInt(intakePart, 10);
  }
  return { axis, result, review, intake };
}

/** Test instrumentation only: widen the capture window between the pre-capture
 *  hash and the post-capture verification so a mid-capture live change is
 *  deterministically observable. Default: no sleep. */
function raceWindow(): void {
  const raw = process.env['WORKDIR_INTAKE_RACE_MS'];
  if (raw === undefined || raw === '') return;
  const ms = Number.parseInt(raw, 10);
  if (Number.isFinite(ms) && ms > 0) Bun.sleepSync(ms);
}

// ---------------------------------------------------------------------------
// review new
// ---------------------------------------------------------------------------

export interface ReviewNewOptions {
  /** Subset of the source revision's members to review; default: every
   *  published member. */
  members?: string[];
}

export interface ReviewNewResult {
  axis: string;
  result: string;
  review: number;
  source_revision: string;
  /** Workdir-root-relative review directory. */
  path: string;
  /** Selected source members with their exact published bytes. */
  members: ReviewByteDescriptor[];
  created: string;
  operation: string;
}

/**
 * The public `review new` mutation (spec §4): bind an exact source revision,
 * copy its selected members into an independent editable `live/` working
 * copy (ordinary writes — never hardlinks) inside a fresh per-result
 * `review-<n>` instance, and register the exact provenance in the root
 * review registry. The live copy is user-owned from here on: its edits are
 * expected and never enter intake or publication identity.
 */
export function createReviewV4(workdirDir: string, rawSelector: string, opts: ReviewNewOptions = {}): ReviewNewResult {
  const sel = parseResultSelector(rawSelector, false);
  const pre = readDagV4OrThrow(workdirDir);
  const axis = findAxisOrRefuse(pre, sel.axis);
  const registry = (axis.results ?? []).find((r) => r.name === sel.result);
  if (!registry) {
    const names = (axis.results ?? []).map((r) => r.name);
    throw new UsageRefusedError(
      `no such result in axis ${axis.id}: ${sel.result} (results: ${names.join(', ') || 'none'})`
        + ' — reviews bind published revisions',
    );
  }
  const sourceRevision = sel.revision ?? registry.current_revision ?? undefined;
  if (sourceRevision === undefined) {
    throw new UsageRefusedError(
      `result ${axis.id}/${sel.result} has no current revision — pass an exact one:`
        + ` workdir review new ${axis.id}/${sel.result}@r<index>:sha256:<hash>`,
    );
  }
  const rev = registry.revisions.find((r) => r.revision === sourceRevision);
  if (!rev) {
    throw new UsageRefusedError(
      `result ${axis.id}/${sel.result} has no revision ${sourceRevision}`
        + ` (registered: ${registry.revisions.map((r) => r.revision).join(', ') || 'none'})`,
    );
  }
  const manifest = readRevisionManifest(workdirDir, rev);
  if (!manifest) {
    throw new UsageRefusedError(
      `source revision ${sourceRevision} is missing or its bytes no longer match the registered identity`
        + ' — run workdir doctor for the integrity report; reviews bind intact published bytes only',
    );
  }
  const selected = opts.members !== undefined && opts.members.length > 0
    ? [...new Set(opts.members)]
    : manifest.members.map((m) => m.path);
  for (const member of selected) {
    if (!manifest.members.some((m) => m.path === member)) {
      throw new UsageRefusedError(
        `member '${member}' is not part of ${axis.id}/${sel.result}@${sourceRevision}`
          + ` (published members: ${manifest.members.map((m) => m.path).join('; ')})`,
      );
    }
  }
  const members = manifest.members.filter((m) => selected.includes(m.path));

  // Private staging of the independent live copy (spec §6) — the instance
  // directory appears at its final path only when it registers.
  const namespace = axisStorageNamespaceV4(pre, axis);
  const reviewsRoot = join(workdirDir, 'reviews', namespace, sel.result);
  const staging = join(reviewsRoot, `${STAGING_PREFIX}${randomUUID()}`);
  mkdirSync(join(staging, LIVE_DIR), { recursive: true });
  try {
    for (const d of members) {
      const bytes = readVerifiedMember(workdirDir, rev, d);
      const target = join(staging, LIVE_DIR, ...d.path.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes); // ordinary copy — never a hardlink
    }
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }
  const created = new Date().toISOString();

  // -- inside the lock: revalidate, allocate the review number, install,
  // -- register the exact provenance
  try {
    return commitUnderLockV4(workdirDir, 'review-new', (dag, lock) => {
      const freshAxis = dag.axes.find((candidate) => candidate.id === axis.id);
      if (!freshAxis || freshAxis.path !== axis.path
        || axisStorageNamespaceV4(dag, freshAxis) !== namespace) {
        throw new StalePreconditionError(`axis ${axis.id} changed identity or working path before review registration`);
      }
      freshAxis.storage_namespace = namespace;
      const freshRegistry = (freshAxis.results ?? []).find((r) => r.name === sel.result);
      if (!freshRegistry || !freshRegistry.revisions.some((r) => r.revision === sourceRevision && r.path === rev.path)) {
        throw new StalePreconditionError(
          `source revision ${sourceRevision} of ${axis.id}/${sel.result} is no longer registered`,
        );
      }
      // Monotonic per-result allocation without reuse: the next number above
      // every registered review and every on-disk review-N directory, so an
      // orphan path from an interrupted creation is never overwritten. The
      // numbers live on the axis review registry, not the result registry.
      const freshReviews = (freshAxis.reviews ?? []).find((r) => r.result === sel.result);
      let n = freshReviews !== undefined
        ? freshReviews.reviews.reduce((max, r) => Math.max(max, r.review), 0)
        : 0;
      for (const name of listDirs(reviewsRoot)) {
        const m = /^review-([1-9][0-9]*)$/.exec(name);
        if (m) n = Math.max(n, Number.parseInt(m[1], 10));
      }
      n += 1;
      const reviewPathRel = ['reviews', namespace, sel.result, `review-${n}`].join('/');
      const finalAbs = join(workdirDir, ...reviewPathRel.split('/'));
      if (existsSync(finalAbs)) {
        throw new StalePreconditionError(`review path already exists: ${reviewPathRel}`);
      }
      renameSync(staging, finalAbs);
      const record: ReviewRecord = {
        review: n,
        source_revision: sourceRevision,
        members,
        path: reviewPathRel,
        created,
        intakes: [],
      };
      if (freshReviews) freshReviews.reviews = [...freshReviews.reviews, record];
      else freshAxis.reviews = [...(freshAxis.reviews ?? []), { result: sel.result, reviews: [record] }];
      return {
        axis: axis.id,
        result: sel.result,
        review: n,
        source_revision: sourceRevision,
        path: reviewPathRel,
        members,
        created,
        operation: lock.operation_uuid,
      };
    });
  } catch (e) {
    // stale precondition or platform failure — the staged live copy never
    // became a review instance; nothing partial is registered or visible
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}

// ---------------------------------------------------------------------------
// review show
// ---------------------------------------------------------------------------

export interface ReviewShowData {
  axis: string;
  result: string;
  /** Registry form: one summary per registered review. */
  reviews: Array<{
    review: number;
    source_revision: string;
    path: string;
    created: string;
    intakes: Array<{ intake: number; state: ReviewIntakeState; created: string }>;
  }>;
  /** `AXIS/RESULT/review-N` form: the full record. */
  review?: ReviewRecord;
  /** `AXIS/RESULT/review-N` form: derived live-copy status against the
   *  reconciliation baseline (latest intake, else the source members).
   *  Live edits are expected — informational, never blockers. */
  live?: {
    baseline: string;
    members: Array<{ path: string; status: 'unchanged' | 'changed' | 'missing' }>;
    edits: 'none' | 'uncaptured';
  };
  /** `AXIS/RESULT/review-N/intake-K` form: the single intake record. */
  intake?: ReviewIntakeRecord;
}

/**
 * Read-only review inspection (spec §8): the per-result registry by default,
 * one review's record plus derived live status at `AXIS/RESULT/review-N`,
 * one intake record at `AXIS/RESULT/review-N/intake-K`.
 */
export function showReviewV4(workdirDir: string, rawSelector: string): ReviewShowData {
  const sel = parseReviewSelector(rawSelector);
  const dag = readDagV4OrThrow(workdirDir);
  const axis = findAxisOrRefuse(dag, sel.axis);
  const registry = findRegistryOrRefuse(axis, sel.result);

  const summaries = registry.reviews.map((r) => ({
    review: r.review,
    source_revision: r.source_revision,
    path: r.path,
    created: r.created,
    intakes: r.intakes.map((i) => ({ intake: i.intake, state: i.reconciliation.state, created: i.created })),
  }));
  const data: ReviewShowData = { axis: axis.id, result: registry.result, reviews: summaries };
  if (sel.review === undefined) return data;

  const record = findReviewOrRefuse(registry, sel.review);
  data.review = record;
  if (sel.intake !== undefined) {
    data.intake = findIntakeOrRefuse(record, sel.intake);
    return data;
  }

  // Derived live status: compare live bytes against the reconciliation
  // baseline (the latest intake's working baseline, else the source bytes).
  const baseline = record.intakes.length > 0
    ? record.intakes[record.intakes.length - 1].working_baseline
    : record.members;
  const reviewAbs = join(workdirDir, ...record.path.split('/'));
  const members = baseline.map((b) => {
    const abs = join(reviewAbs, LIVE_DIR, ...b.path.split('/'));
    let status: 'unchanged' | 'changed' | 'missing';
    try {
      const bytes = readFileSync(abs);
      status = sha256Hex(bytes) === b.sha256 && bytes.length === b.length ? 'unchanged' : 'changed';
    } catch {
      status = 'missing';
    }
    return { path: b.path, status };
  });
  data.live = {
    baseline: record.intakes.length > 0 ? `intake-${record.intakes[record.intakes.length - 1].intake}` : 'review-source',
    members,
    edits: members.some((m) => m.status !== 'unchanged') ? 'uncaptured' : 'none',
  };
  return data;
}

// ---------------------------------------------------------------------------
// review intake — explicit capture of saved live bytes
// ---------------------------------------------------------------------------

export interface IntakeCaptureResult {
  axis: string;
  result: string;
  review: number;
  intake: number;
  source_revision: string;
  /** Review-relative snapshot directory (`intakes/<decimal>`). */
  snapshot: string;
  /** Verified snapshot member descriptors (the transitive byte binding). */
  members: ReviewByteDescriptor[];
  created: string;
  operation: string;
}

/**
 * The public `review intake` mutation (spec §4): copy the saved live members
 * of one review into a new immutable numbered snapshot — only when the user
 * says the review is ready. Every live member is hashed before the capture
 * and re-hashed afterwards; the staged bytes are verified against the same
 * descriptors. An Office/sharing lock (unreadable member) or any mid-capture
 * byte change aborts the whole intake: live bytes are never modified and no
 * usable snapshot remains. The critical section revalidates the review,
 * allocates the next decimal snapshot number monotonically without reuse
 * (orphan paths included), installs the complete snapshot and registers the
 * intake record with its reconciliation state `pending`.
 */
export function captureReviewIntakeV4(workdirDir: string, rawSelector: string): IntakeCaptureResult {
  const sel = parseReviewSelector(rawSelector);
  if (sel.review === undefined || sel.intake !== undefined) {
    throw new UsageRefusedError(
      `review intake needs a review selector: AXIS/RESULT/review-N (got '${rawSelector}')`,
    );
  }
  const pre = readDagV4OrThrow(workdirDir);
  const axis = findAxisOrRefuse(pre, sel.axis);
  const registry = findRegistryOrRefuse(axis, sel.result);
  const review = findReviewOrRefuse(registry, sel.review);
  const reviewPathRel = review.path;
  const reviewAbs = join(workdirDir, ...reviewPathRel.split('/'));
  const intakesRoot = join(reviewAbs, INTAKES_DIR);

  // -- outside the lock: hash, stage, re-hash, verify -----------------------
  const preBytes = review.members.map((m) => {
    const canon = `${reviewPathRel}/${LIVE_DIR}/${m.path}`;
    return { member: m.path, bytes: readLiveBytes(join(reviewAbs, LIVE_DIR, ...m.path.split('/')), canon) };
  });
  const descriptors = preBytes.map(({ member, bytes }) => ({
    path: member,
    length: bytes.length,
    sha256: sha256Hex(bytes),
  }));
  const staging = join(intakesRoot, `${STAGING_PREFIX}${randomUUID()}`);
  const intakesRootExisted = existsSync(intakesRoot);
  mkdirSync(staging, { recursive: true });
  try {
    for (const { member, bytes } of preBytes) {
      const target = join(staging, ...member.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
  } catch (e) {
    discardCapture(intakesRoot, staging, !intakesRootExisted);
    throw e;
  }
  // The capture window: live bytes may change underneath a still-open
  // document. Re-hash every live member and the staged bytes; any drift
  // aborts without commit.
  raceWindow();
  try {
    for (const { member, bytes } of preBytes) {
      const canon = `${reviewPathRel}/${LIVE_DIR}/${member}`;
      const after = readLiveBytes(join(reviewAbs, LIVE_DIR, ...member.split('/')), canon);
      if (after.length !== bytes.length || sha256Hex(after) !== sha256Hex(bytes)) {
        throw new CaptureAbortedError(
          `live member changed during capture: ${canon} — nothing was committed;`
            + ' finish saving the document and run the intake again',
        );
      }
    }
    for (const d of descriptors) {
      const stagedAbs = join(staging, ...d.path.split('/'));
      let staged: Buffer;
      try {
        staged = readFileSync(stagedAbs);
      } catch {
        throw new CaptureAbortedError(
          `staged snapshot member became unreadable: ${d.path} — nothing was committed`,
        );
      }
      if (staged.length !== d.length || sha256Hex(staged) !== d.sha256) {
        throw new CaptureAbortedError(
          `staged snapshot member does not match the verified live bytes: ${d.path} — nothing was committed`,
        );
      }
    }
  } catch (e) {
    discardCapture(intakesRoot, staging, !intakesRootExisted);
    throw e;
  }
  const created = new Date().toISOString();

  // -- inside the lock: revalidate, allocate the snapshot number, install,
  // -- register the intake record
  try {
    return commitUnderLockV4(workdirDir, 'review-intake', (dag, lock) => {
      const freshAxis = dag.axes.find((candidate) => candidate.id === axis.id);
      const freshRegistry = (freshAxis?.reviews ?? []).find((candidate) => candidate.result === sel.result);
      const freshReview = freshRegistry?.reviews.find((candidate) => candidate.review === sel.review);
      if (!freshAxis || freshAxis.path !== axis.path || !freshReview) {
        throw new StalePreconditionError(`review ${rawSelector} changed owner identity or working path before registration`);
      }
      if (freshReview.path !== reviewPathRel) {
        throw new StalePreconditionError(
          `review ${sel.result}/review-${sel.review} moved from '${reviewPathRel}' to '${freshReview.path}' before registration`,
        );
      }
      if (JSON.stringify(freshReview.members) !== JSON.stringify(review.members)) {
        throw new StalePreconditionError(
          `members of ${sel.result}/review-${sel.review} changed before registration — re-run the intake`,
        );
      }
      if (freshReview.source_revision !== review.source_revision) {
        throw new StalePreconditionError(
          `source revision of ${sel.result}/review-${sel.review} changed before registration — re-run the intake`,
        );
      }
      // Monotonic decimal allocation without reuse: the next number above
      // every registered intake and every on-disk intakes/<decimal>
      // directory, so an orphan snapshot path is never overwritten.
      let n = freshReview.intakes.reduce((max, i) => Math.max(max, i.intake), 0);
      for (const name of listDirs(intakesRoot)) {
        if (/^[1-9][0-9]*$/.test(name)) n = Math.max(n, Number.parseInt(name, 10));
      }
      n += 1;
      const snapshotRel = `${INTAKES_DIR}/${n}`;
      const finalAbs = join(intakesRoot, String(n));
      if (existsSync(finalAbs)) {
        throw new StalePreconditionError(`intake snapshot path already exists: ${reviewPathRel}/${snapshotRel}`);
      }
      renameSync(staging, finalAbs);
      const record: ReviewIntakeRecord = {
        intake: n,
        created,
        source_revision: review.source_revision,
        snapshot: snapshotRel,
        members: descriptors,
        working_baseline: descriptors.map((d) => ({ ...d })),
        reconciliation: { state: 'pending', dispositions: [], references: [] },
      };
      freshReview.intakes = [...freshReview.intakes, record];
      return {
        axis: axis.id,
        result: sel.result,
        review: sel.review,
        intake: n,
        source_revision: review.source_revision,
        snapshot: snapshotRel,
        members: descriptors,
        created,
        operation: lock.operation_uuid,
      };
    });
  } catch (e) {
    // stale precondition or platform failure — no usable snapshot remains
    // (after a successful rename the parent is populated and survives)
    discardCapture(intakesRoot, staging, !intakesRootExisted);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// review resolve — explicit reconciliation dispositions
// ---------------------------------------------------------------------------

export interface ResolveOptions {
  /** `member` or `member=note` items recorded as comment dispositions. */
  comment?: string[];
  /** `member` or `member=note` items recorded as conflict dispositions. */
  conflict?: string[];
  /** Overall reconciliation note. */
  note?: string;
  /** Free-form references to changed working sources or resulting
   *  publications. */
  reference?: string[];
  /** Move the intake to `in-progress` instead of resolving it finally. */
  state?: string;
}

export interface ResolveResult {
  axis: string;
  result: string;
  review: number;
  intake: number;
  state: ReviewIntakeState;
  dispositions: ReviewDisposition[];
  note?: string;
  references: string[];
  operation: string;
}

function parseDispositions(items: string[] | undefined, kind: 'comment' | 'conflict'): ReviewDisposition[] {
  if (items === undefined) return [];
  return items.map((item) => {
    const eq = item.indexOf('=');
    const member = eq === -1 ? item : item.slice(0, eq);
    const note = eq === -1 ? undefined : item.slice(eq + 1);
    if (member.length === 0) {
      throw new UsageRefusedError(`invalid --${kind} disposition '${item}' — use member or member=note`);
    }
    if (note !== undefined && note.length === 0) {
      throw new UsageRefusedError(`invalid --${kind} disposition '${item}' — empty note (pass the member without '=')`);
    }
    return { member, kind, ...(note !== undefined ? { note } : {}) };
  });
}

/**
 * The public `review resolve` mutation (spec §4): explicit reconciliation of
 * one captured intake. Dispositions are comment/conflict records bound to
 * snapshot members; `--state in-progress` records ongoing reconciliation
 * without resolving; the default resolves the intake terminally. Reconciling
 * one intake never touches a later one — every intake carries its own state,
 * so a late intake reopens its review blocker independently.
 */
export function resolveReviewIntakeV4(workdirDir: string, rawSelector: string, opts: ResolveOptions = {}): ResolveResult {
  const sel = parseReviewSelector(rawSelector);
  if (sel.review === undefined || sel.intake === undefined) {
    throw new UsageRefusedError(
      `review resolve needs an intake selector: AXIS/RESULT/review-N/intake-K (got '${rawSelector}')`,
    );
  }
  if (opts.state !== undefined && opts.state !== 'in-progress') {
    throw new UsageRefusedError(
      `invalid --state '${opts.state}' — the only intermediate state is in-progress`
        + ' (omitting --state resolves the intake)',
    );
  }
  const dispositions = [
    ...parseDispositions(opts.comment, 'comment'),
    ...parseDispositions(opts.conflict, 'conflict'),
  ];
  const finalResolution = opts.state === undefined;
  return commitUnderLockV4(workdirDir, 'review-resolve', (dag, lock) => {
    const axis = findAxisOrRefuse(dag, sel.axis);
    const registry = findRegistryOrRefuse(axis, sel.result);
    const review = findReviewOrRefuse(registry, sel.review);
    const intake = findIntakeOrRefuse(review, sel.intake);
    if (intake.reconciliation.state === 'resolved') {
      throw new UsageRefusedError(
        `intake ${sel.intake} of ${sel.result}/review-${sel.review} is already resolved — resolution is terminal`,
      );
    }
    // Dispositions bind snapshot members — an unknown member is a refusal,
    // not a silent binding.
    for (const d of dispositions) {
      if (!intake.members.some((m) => m.path === d.member)) {
        throw new UsageRefusedError(
          `member '${d.member}' is not a member of intake ${sel.intake}`
            + ` (snapshot members: ${intake.members.map((m) => m.path).join('; ')})`,
        );
      }
      if (intake.reconciliation.dispositions.some((x) => x.member === d.member && x.kind === d.kind)) {
        throw new UsageRefusedError(
          `intake ${sel.intake} already records a ${d.kind} disposition for '${d.member}'`
            + ' — dispositions are explicit; resolve a different member or use a different kind',
        );
      }
    }
    const rec = intake.reconciliation;
    rec.dispositions = [...rec.dispositions, ...dispositions];
    for (const ref of opts.reference ?? []) {
      if (!rec.references.includes(ref)) rec.references = [...rec.references, ref];
    }
    if (opts.note !== undefined) rec.note = opts.note;
    if (finalResolution) {
      rec.state = 'resolved';
      rec.resolved_at = new Date().toISOString();
    } else {
      rec.state = 'in-progress';
    }
    return {
      axis: axis.id,
      result: sel.result,
      review: sel.review,
      intake: sel.intake,
      state: rec.state,
      dispositions: rec.dispositions,
      ...(rec.note !== undefined ? { note: rec.note } : {}),
      references: rec.references,
      operation: lock.operation_uuid,
    };
  });
}

// ---------------------------------------------------------------------------
// Read-only doctor: review provenance, snapshots and reconciliation (spec §5)
// ---------------------------------------------------------------------------

/** Compare one file against a descriptor; null when intact, else the actual. */
function fileMismatch(abs: string, expected: { length: number; sha256: string }): string | null {
  let stat: Stats;
  try {
    stat = statSync(abs);
  } catch {
    return 'missing';
  }
  if (!stat.isFile()) return 'not a regular file';
  const bytes = readFileSync(abs);
  const digest = sha256Hex(bytes);
  if (digest !== expected.sha256 || bytes.length !== expected.length) {
    return `sha256:${digest} length ${bytes.length}`;
  }
  return null;
}

const unregisteredFinding = (path: string, why: string): DoctorFinding => ({
  code: 'REVIEW_UNREGISTERED_DIRECTORY',
  severity: 'informational',
  scope: 'root',
  target: path,
  subject: path,
  path,
  actual: 'unregistered directory',
  reason: why
    + ' — registry-last visibility: an interrupted operation leaves no authoritative state',
  required_action: 'inspect it, then remove it manually or re-run the command'
    + ' — an existing path is never overwritten and doctor never deletes',
});

/**
 * Root-scope review findings (ticket 07, spec §4/§5). Expected live-copy and
 * reconciliation drift is informational; provenance corruption (review
 * record vs source registry/manifest), missing or changed intake snapshot
 * bytes, unexpected snapshot bytes and dispositions bound to unknown members
 * are blockers. Read-only — nothing is repaired, rehashed or deleted.
 */
export function reviewFindingsV4(dag: DagFileV4, workdirDir: string): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  const reviewsRootAbs = join(workdirDir, 'reviews');
  // Directory trees with no review registry at all are invisible orphans.
  for (const axisDir of listDirs(reviewsRootAbs)) {
    const axis = storageNamespaceOwnerV4(dag, axisDir);
    if (!axis) {
      findings.push(unregisteredFinding(`reviews/${axisDir}`, 'no axis registers reviews here'));
      continue;
    }
    const registeredPaths = new Set((axis.reviews ?? []).flatMap((r) => r.reviews.map((review) => review.path)));
    for (const resultDir of listDirs(join(reviewsRootAbs, axisDir))) {
      if (![...registeredPaths].some((path) => path.startsWith(`reviews/${axisDir}/${resultDir}/`))) {
        findings.push(unregisteredFinding(
          `reviews/${axisDir}/${resultDir}`,
          'no review registry shares this result name',
        ));
      } else {
        for (const dir of listDirs(join(reviewsRootAbs, axisDir, resultDir))) {
          const path = `reviews/${axisDir}/${resultDir}/${dir}`;
          if (!registeredPaths.has(path)) {
            findings.push(unregisteredFinding(path, 'no registered review uses this directory'));
          }
        }
      }
    }
  }
  for (const axis of dag.axes) {
    for (const registry of axis.reviews ?? []) {
      const target = `${axis.id}/${registry.result}`;
      const result = (axis.results ?? []).find((r) => r.name === registry.result);
      // Registered paths, not the current axis ID, locate historical storage.
      for (const review of registry.reviews) {
        const subject = review.path;
        // -- provenance: the exact source revision and member binding --------
        const rev = result?.revisions.find((r) => r.revision === review.source_revision);
        if (!result) {
          findings.push({
            code: 'REVIEW_SOURCE_RESULT_MISSING',
            severity: 'blocker',
            scope: 'root',
            target,
            subject,
            expected: `source result '${registry.result}' registered in axis ${axis.id}`,
            actual: 'no such result registered',
            reason: `review-${review.review} names source result '${registry.result}' which is not registered`,
            required_action: `restore the result registry in workdir-dag.yaml or hand-edit the review record — doctor never repairs`,
          });
        } else if (!rev) {
          findings.push({
            code: 'REVIEW_SOURCE_REVISION_MISSING',
            severity: 'blocker',
            scope: 'root',
            target,
            subject,
            expected: `source revision ${review.source_revision} registered on ${target}`,
            actual: 'no registered revision carries this id',
            reason: `review-${review.review} names source revision ${review.source_revision} which is not registered`,
            required_action: `restore the revision registration in workdir-dag.yaml — doctor never repairs`,
          });
        } else {
          // Member binding is checked only against an intact source manifest;
          // a damaged manifest is already a PUBLICATION_* finding.
          const manifest = readRevisionManifest(workdirDir, rev);
          if (manifest) {
            for (const m of review.members) {
              if (!manifest.members.some((x) => x.path === m.path)) {
                findings.push({
                  code: 'REVIEW_MEMBER_NOT_IN_SOURCE',
                  severity: 'blocker',
                  scope: 'root',
                  target,
                  subject: `${subject}:${m.path}`,
                  expected: `member '${m.path}' in the manifest of ${review.source_revision}`,
                  actual: 'not part of the source revision',
                  reason: `review-${review.review} records a member the source revision never published`,
                  required_action: `restore the review record in workdir-dag.yaml — doctor never repairs`,
                });
              }
            }
          }
        }
        // -- instance directory and expected live drift -----------------------
        const reviewAbs = join(workdirDir, ...review.path.split('/'));
        const reviewStat = existsSync(reviewAbs) ? statSync(reviewAbs) : undefined;
        if (reviewStat === undefined || !reviewStat.isDirectory()) {
          findings.push({
            code: 'REVIEW_MISSING_BYTES',
            severity: 'blocker',
            scope: 'root',
            target,
            subject,
            path: review.path,
            expected: 'review instance directory with live copies',
            actual: 'missing',
            reason: `the registered review-${review.review} directory is missing from disk`,
            required_action: `restore ${review.path} — doctor never repairs`,
          });
          continue;
        }
        // Live bytes are expected to drift after editing or intake — always
        // informational (uncaptured live edits never block by themselves).
        const baseline = review.intakes.length > 0
          ? { source: `intake ${review.intakes[review.intakes.length - 1].intake}`, members: review.intakes[review.intakes.length - 1].working_baseline }
          : { source: `the source revision ${review.source_revision}`, members: review.members };
        for (const b of baseline.members) {
          const actual = fileMismatch(join(reviewAbs, LIVE_DIR, ...b.path.split('/')), b);
          if (actual !== null) {
            findings.push({
              code: 'REVIEW_LIVE_DRIFT',
              severity: 'informational',
              scope: 'root',
              target,
              subject: `${subject}:${b.path}`,
              path: `${review.path}/${LIVE_DIR}/${b.path}`,
              expected: `sha256:${b.sha256} length ${b.length} (${baseline.source})`,
              actual,
              reason: 'the editable live copy drifted from the reconciliation baseline —'
                + ' live edits are expected and uncaptured edits stay informational'
                + ' (a review intake refuses until every live member is readable again)',
              required_action: `capture the saved feedback with workdir review intake ${target}/review-${review.review}`
                + ' or keep editing — doctor never repairs',
            });
          }
        }
        // -- intake snapshots: immutable bytes, transitive binding ------------
        const intakesAbs = join(reviewAbs, INTAKES_DIR);
        const registeredIntakes = new Set(review.intakes.map((i) => String(i.intake)));
        for (const dir of listDirs(intakesAbs)) {
          if (dir.startsWith(STAGING_PREFIX)) {
            findings.push(unregisteredFinding(
              `${review.path}/${INTAKES_DIR}/${dir}`,
              'a staging directory from an interrupted intake remains',
            ));
            continue;
          }
          if (!registeredIntakes.has(dir)) {
            findings.push(unregisteredFinding(
              `${review.path}/${INTAKES_DIR}/${dir}`,
              'no registered intake uses this snapshot number',
            ));
          }
        }
        for (const intake of review.intakes) {
          const snapshotSubject = `${subject}/intake-${intake.intake}`;
          const snapAbs = join(reviewAbs, INTAKES_DIR, String(intake.intake));
          const snapStat = existsSync(snapAbs) ? statSync(snapAbs) : undefined;
          if (snapStat === undefined || !snapStat.isDirectory()) {
            findings.push({
              code: 'REVIEW_INTAKE_MISSING_BYTES',
              severity: 'blocker',
              scope: 'root',
              target,
              subject: snapshotSubject,
              path: `${review.path}/${intake.snapshot}`,
              expected: 'immutable intake snapshot directory',
              actual: 'missing',
              reason: 'the registered intake snapshot is missing from disk — the transitive'
                + ' byte binding of the intake record cannot be honored',
              required_action: `restore ${review.path}/${intake.snapshot} — doctor never repairs`,
            });
            continue;
          }
          for (const m of intake.members) {
            const actual = fileMismatch(join(snapAbs, ...m.path.split('/')), m);
            if (actual !== null) {
              findings.push({
                code: actual === 'missing' ? 'REVIEW_INTAKE_MISSING_BYTES' : 'REVIEW_INTAKE_CHANGED_BYTES',
                severity: 'blocker',
                scope: 'root',
                target,
                subject: `${snapshotSubject}:${m.path}`,
                path: `${review.path}/${intake.snapshot}/${m.path}`,
                expected: `sha256:${m.sha256} length ${m.length}`,
                actual,
                reason: actual === 'missing'
                  ? 'an intake snapshot member is missing'
                  : 'an immutable intake snapshot member changed after capture',
                required_action: `restore ${review.path}/${intake.snapshot}/${m.path} — doctor never repairs`,
              });
            }
          }
          const declared = new Set(intake.members.map((m) => m.path));
          for (const rel of walkFiles(snapAbs).map((f) => f.rel)) {
            if (!declared.has(rel)) {
              findings.push({
                code: 'REVIEW_INTAKE_UNEXPECTED_BYTES',
                severity: 'blocker',
                scope: 'root',
                target,
                subject: `${snapshotSubject}:${rel}`,
                path: `${review.path}/${intake.snapshot}/${rel}`,
                actual: 'undeclared file',
                reason: 'the immutable snapshot contains bytes outside the intake record',
                required_action: `move or remove ${review.path}/${intake.snapshot}/${rel} — doctor never repairs`,
              });
            }
          }
          for (const d of intake.reconciliation.dispositions) {
            if (!declared.has(d.member)) {
              findings.push({
                code: 'REVIEW_DISPOSITION_UNKNOWN_MEMBER',
                severity: 'blocker',
                scope: 'root',
                target,
                subject: `${snapshotSubject}:${d.member}`,
                expected: `disposition member '${d.member}' to be a snapshot member`,
                actual: 'no snapshot member carries this path',
                reason: 'a reconciliation disposition binds a member the intake never captured',
                required_action: `restore the disposition record in workdir-dag.yaml — doctor never repairs`,
              });
            }
          }
          // Reconciliation visibility (ticket 09, spec §4): a captured but
          // unresolved intake is work in progress, never corruption. It stays
          // informational until a review_required delivery target (ticket 10)
          // turns it into a gate blocker; resolving one intake never resolves
          // a later one, so a late capture reopens its own finding.
          if (intake.reconciliation.state !== 'resolved') {
            findings.push({
              code: 'REVIEW_INTAKE_UNRESOLVED',
              severity: 'informational',
              scope: 'root',
              target,
              subject: snapshotSubject,
              expected: `intake ${intake.intake} reconciliation to reach 'resolved'`,
              actual: `state '${intake.reconciliation.state}'`,
              reason: 'captured feedback is not reconciled yet — every captured intake on a'
                + ' required review must be resolved before delivery, and resolving one intake'
                + ' never resolves a later one',
              required_action: `reconcile it: workdir review resolve ${target}/review-${review.review}`
                + `/${intake.intake} --comment <member>[=<note>] --conflict <member>[=<note>] --note <text>`
                + ' — doctor never repairs',
            });
          }
        }
      }
    }
  }
  return findings;
}
