/**
 * Explicit orphan recovery (ticket 11, spec §6 — mutation/staging/recovery
 * protocol). Every v4 mutation stages into private operation-UUID staging and
 * installs complete bytes at the final path before the registry entry exists,
 * so an interrupted operation leaves exactly two orphan shapes:
 *
 *  - a private staging directory (death mid-copy — bytes cannot be proven
 *    complete, because the identity-binding manifest is written last), and
 *  - a final-path artifact that was installed atomically (complete rename of
 *    complete staging) but never registered — consumer-invisible.
 *
 * `workdir recover orphans` inventories them; `recover discard <path>`
 * removes one explicitly; `recover resume <path>` completes the original
 * operation by registering the existing bytes after full byte/precondition
 * revalidation. Provenance that bytes cannot carry (the producing step, the
 * source revision of a review) is supplied explicitly with `--producer` /
 * `--revision` — recovery never guesses. Imports (ticket 14) follow the same
 * protocol: a staged tree carries a written-first completeness manifest, an
 * installed import tree is provenance-less until the root commits.
 *
 * Hard boundaries (spec §6): registered publications, integrations, intakes
 * and deliveries are never modified or re-registered; allocation still never
 * overwrites an existing orphan path while it exists, so a never-registered
 * index becomes reusable only after explicit discard; there is no age-based
 * cleanup, no doctor repair and no automatic retry — every action here is an
 * explicit CLI command. Recovery is v4-only (ADR-0008): a legacy root refuses
 * with the conversion instruction, and conversion journals are retained
 * evidence that recovery never reads or inspects at runtime — their
 * resume/finalize path is `workdir convert` alone.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { UsageRefusedError } from './contract.ts';
import { refuseLegacyRoot } from './refusals.ts';
import { StalePreconditionError, withWorkdirLock } from './lock.ts';
import { commitUnderLockV4, readDagV4OrThrow } from './v4.ts';
import { peekIsV4 } from './parse-v4.ts';
import { jcsStringify, sha256Hex } from './canonical.ts';
import { walkFiles } from './fsutil.ts';
import { axisStorageNamespaceV4, storageNamespaceOwnerV4 } from './storage.ts';
import { isPublicationManifest, type PublicationManifest } from './results.ts';
import {
  VERIFICATION_CHECKS_DIR,
  VERIFICATION_DIR,
  fileMismatch,
  readVerificationRecord,
} from './verification.ts';
import { assertAcyclicStepDag, type DoctorFinding } from './handoffs.ts';
import { deliveryGateV4, findDeliveryTargetV4, findIntegrationV4 } from './delivery.ts';
import {
  DAG_FILENAME,
  SlugSchema,
  type AxisSpec,
  type ByteDescriptor,
  type DagFileV4,
  type DeliveryRecord,
  type ImportedFromEdge,
  type ResultRevision,
  type ReviewByteDescriptor,
  type ReviewIntakeRecord,
  type ReviewRecord,
  type StepSpecV4,
  type VerificationBinding,
} from './schema.ts';

// ---------------------------------------------------------------------------
// Settled on-disk layout names (mirrored from the owning modules)
// ---------------------------------------------------------------------------

const PUBLICATIONS_DIR = 'publications';
const REVISIONS_DIR = 'revisions';
const REVIEWS_DIR = 'reviews';
const INTAKES_DIR = 'intakes';
const LIVE_DIR = 'live';
const MEMBERS_DIR = 'members';
const CONTRACTS_DIR = 'contracts';
const DELIVERIES_DIR = 'deliveries';
const MANIFEST_NAME = 'manifest.json';
const README_NAME = 'README.md';
const STAGING_PREFIX = '.staging-';
const DELIVERY_DIR_PREFIX = 'delivery-';
const IMPORTED_DIR = 'imported';
const IMPORT_MANIFEST_NAME = 'import-manifest.json';
const IMPORT_TREE_DIR = 'tree';
const REVISION_TOKEN_PATTERN = /^r([1-9][0-9]*)-sha256-([0-9a-f]{64})$/;
const REVIEW_DIR_PATTERN = /^review-([1-9][0-9]*)$/;
const INTAKE_DIR_PATTERN = /^([1-9][0-9]*)$/;

/** Staged-import completeness manifest (ticket 14): written into the private
 *  staging shell BEFORE the lock is taken, after the copy completed — so a
 *  crashed import leaves either "manifest + tree" (provably complete) or a
 *  pre-manifest shell (provably incomplete). Never installed at a final path. */
export interface ImportStagingManifest {
  operation: 'import';
  created_at: string;
  source: { workdir: string; step: string };
  /** Workdir-root-relative posix destination of the installed tree. */
  dest: string;
  /** Source-step-relative files with their exact copied bytes. */
  files: ByteDescriptor[];
}

/** Directories of dir, names only; [] when dir is absent. */
function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

/** True when the revision directory contains exactly the settled layout the
 *  manifest and the verification records describe (spec §3). */
function revisionLayoutIsSettled(abs: string, manifest: PublicationManifest): boolean {
  const contractsDeclared = manifest.contracts.length > 0;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const allowed = entry.name === MANIFEST_NAME
      || entry.name === README_NAME
      || (entry.isDirectory() && entry.name === MEMBERS_DIR)
      || (entry.isDirectory() && entry.name === CONTRACTS_DIR && contractsDeclared)
      || (entry.isDirectory() && entry.name === VERIFICATION_DIR);
    if (!allowed) return false;
  }
  for (const d of manifest.members) {
    if (fileMismatch(join(abs, MEMBERS_DIR, ...d.path.split('/')), d) !== null) return false;
  }
  for (const c of manifest.contracts) {
    if (fileMismatch(join(abs, CONTRACTS_DIR, ...c.path.split('/')), c) !== null) return false;
  }
  if (fileMismatch(join(abs, README_NAME), manifest.readme) !== null) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

export type OrphanKind =
  | 'publication-staging'
  | 'publication-revision'
  | 'review-staging'
  | 'review-instance'
  | 'intake-snapshot'
  | 'delivery-staging'
  | 'delivery-bundle'
  | 'import-staging'
  | 'import-installation';

export interface OrphanEntry {
  kind: OrphanKind;
  /** Workdir-root-relative posix path, exactly as resume/discard take it. */
  path: string;
  /** True when `recover resume <path>` can complete the original operation
   *  after full byte/precondition revalidation. */
  resumable: boolean;
  /** True when `recover discard <path>` may remove the tree. */
  discardable: boolean;
  note: string;
}

export interface RecoveryInventory {
  ok: true;
  workdir: string;
  count: number;
  orphans: OrphanEntry[];
}

const manifestIdentity = (abs: string): PublicationManifest | null => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(abs, MANIFEST_NAME), 'utf8'));
    if (!isPublicationManifest(parsed)) return null;
    // The manifest binds itself: its canonical form hashes to the value every
    // integrity consumer re-derives. Identity binding to the directory token
    // happens in resumePublicationRevision.
    return parsed;
  } catch {
    return null;
  }
};

type inventoryAdd = (kind: OrphanKind, path: string, resumable: boolean, discardable: boolean, note: string) => void;

/** Parsed staged-import manifest, or null when absent/unparseable/malformed. */
function readImportStagingManifest(abs: string): ImportStagingManifest | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(abs, IMPORT_MANIFEST_NAME), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const m = parsed as Partial<ImportStagingManifest>;
    if (m.operation !== 'import' || typeof m.dest !== 'string') return null;
    if (typeof m.source?.workdir !== 'string' || typeof m.source?.step !== 'string') return null;
    if (!Array.isArray(m.files) || m.files.length === 0) return null;
    return parsed as ImportStagingManifest;
  } catch {
    return null;
  }
}

/** Provenance coverage of one installed import tree: an import destBase
 *  `<stepPath>/imported/<srcWorkdir>/<srcStep>` is registered exactly when the
 *  owning step carries an imported_from edge for that source pair. */
function importEdgeCovers(dag: DagFileV4, stepPath: string, srcWorkdir: string, srcStep: string): boolean {
  for (const axis of dag.axes) {
    for (const step of axis.steps) {
      if (step.path !== stepPath) continue;
      for (const e of step.imported_from ?? []) {
        if (e.workdir === srcWorkdir && e.step === srcStep) return true;
      }
    }
  }
  return false;
}

/** Read-only inventory of every consumer-invisible unregistered operation
 *  artifact under one v4 root (spec §6: orphans are doctor-reported,
 *  consumer-invisible and nonblocking). Legacy roots refuse with the
 *  conversion instruction (ADR-0008 — recovery is v4-only), and conversion
 *  journals are never read or listed here: retained evidence whose only
 *  resume/finalize path is `workdir convert` (ADR-0008: journals are never
 *  consulted at runtime). No lock, no writes — the same read-only posture as
 *  doctor. Other unregistered bytes (unknown junk directories) remain
 *  doctor-reported and are not recovery targets. */
export function inventoryOrphansV4(workdirDir: string, workdirName: string): RecoveryInventory {
  const dagPath = join(workdirDir, DAG_FILENAME);
  if (!existsSync(dagPath)) {
    throw new UsageRefusedError(`no workdir-dag.yaml found in ${workdirDir}`);
  }
  if (!peekIsV4(readFileSync(dagPath, 'utf8'))) refuseLegacyRoot(workdirDir);
  const dag = readDagV4OrThrow(workdirDir);
  const orphans: OrphanEntry[] = [];
  const registeredPaths = [
    ...dag.axes.flatMap((axis) => [
      ...(axis.results ?? []).flatMap((result) => result.revisions.map((revision) => revision.path)),
      ...(axis.reviews ?? []).flatMap((registry) => registry.reviews.map((review) => review.path)),
    ]),
    ...(dag.deliveries ?? []).map((delivery) => delivery.path),
  ];
  const add: inventoryAdd = (kind, path, resumable, discardable, note) => {
    // No aggregate orphan may make registered historical bytes discardable,
    // including valid registered paths outside the usual directory layout.
    if (registeredPaths.some((registered) => registered === path || registered.startsWith(`${path}/`))) return;
    orphans.push({ kind, path, resumable, discardable, note });
  };

  // -- publications ----------------------------------------------------------
  const publicationsAbs = join(workdirDir, PUBLICATIONS_DIR);
  for (const axisDir of listDirs(publicationsAbs)) {
    const axis = storageNamespaceOwnerV4(dag, axisDir);
    if (!axis) {
      add('publication-revision', `${PUBLICATIONS_DIR}/${axisDir}`, false, true,
        'no axis registers publications here — the whole tree is unregistered');
      continue;
    }
    for (const resultDir of listDirs(join(publicationsAbs, axisDir))) {
      const registry = (axis.results ?? []).find((r) => r.name === resultDir);
      const revisionsAbs = join(publicationsAbs, axisDir, resultDir, REVISIONS_DIR);
      const registeredPaths = new Set((axis.results ?? []).flatMap((r) => r.revisions.map((rev) => rev.path)));
      for (const dir of listDirs(revisionsAbs)) {
        const rel = [PUBLICATIONS_DIR, axisDir, resultDir, REVISIONS_DIR, dir].join('/');
        if (registeredPaths.has(rel)) continue;
        if (dir.startsWith(STAGING_PREFIX)) {
          add('publication-staging', rel, false, true,
            'private operation staging from an interrupted publication — the identity manifest is'
            + ' written last, so the bytes cannot be proven complete; discard it or re-run publish');
          continue;
        }
        if (!REVISION_TOKEN_PATTERN.test(dir)) continue;
        const registryShape = registry;
        add('publication-revision', rel, registryShape?.superseded_by === undefined, true,
          registryShape === undefined
            ? 'an installed but unregistered revision — resumable with --producer AXIS/STEP'
            : registryShape.superseded_by !== undefined
              ? `an installed but unregistered revision of a result superseded by '${registryShape.superseded_by}'`
              : 'an installed but unregistered revision — resumable with --producer AXIS/STEP');
      }
    }
  }

  // -- reviews ----------------------------------------------------------------
  const reviewsRootAbs = join(workdirDir, REVIEWS_DIR);
  for (const axisDir of listDirs(reviewsRootAbs)) {
    const axis = storageNamespaceOwnerV4(dag, axisDir);
    if (!axis) {
      add('review-instance', `${REVIEWS_DIR}/${axisDir}`, false, true,
        'no axis registers reviews here — the whole tree is unregistered');
      continue;
    }
    for (const resultDir of listDirs(join(reviewsRootAbs, axisDir))) {
      const resultRegistry = (axis.results ?? []).find((r) => r.name === resultDir);
      const resultReviewsAbs = join(reviewsRootAbs, axisDir, resultDir);
      const registeredPaths = new Set((axis.reviews ?? []).flatMap((r) => r.reviews.map((review) => review.path)));
      if (!resultRegistry && ![...registeredPaths].some((path) => path.startsWith(`${REVIEWS_DIR}/${axisDir}/${resultDir}/`))) {
        add('review-instance', [REVIEWS_DIR, axisDir, resultDir].join('/'), false, true,
          'no result registry shares this name — review copies cannot be provenanced to a source revision');
        continue;
      }
      // Exact registered paths, not equal-numbered directories elsewhere.
      for (const dir of listDirs(resultReviewsAbs)) {
        const rel = [REVIEWS_DIR, axisDir, resultDir, dir].join('/');
        if (registeredPaths.has(rel)) continue;
        if (dir.startsWith(STAGING_PREFIX)) {
          add('review-staging', rel, false, true,
            'private operation staging from an interrupted review creation — discard it or re-run review new');
          continue;
        }
        if (!REVIEW_DIR_PATTERN.test(dir)) continue;
        add('review-instance', rel, true, true,
          'an installed but unregistered review instance — resumable with --revision <source revision id>');
      }
      for (const review of (axis.reviews ?? []).flatMap((registry) => registry.reviews)
        .filter((record) => record.path.startsWith(`${REVIEWS_DIR}/${axisDir}/${resultDir}/`))) {
        const intakesAbs = join(workdirDir, ...review.path.split('/'), INTAKES_DIR);
        const registeredIntakes = new Set(review.intakes.map((i) => String(i.intake)));
        for (const dir of listDirs(intakesAbs)) {
          const rel = [review.path, INTAKES_DIR, dir].join('/');
          if (dir.startsWith(STAGING_PREFIX)) {
            add('review-staging', rel, false, true,
              'private operation staging from an interrupted intake capture — discard it or re-run review intake');
            continue;
          }
          if (!INTAKE_DIR_PATTERN.test(dir) || registeredIntakes.has(dir)) continue;
          add('intake-snapshot', rel, true, true,
            'an installed but unregistered intake snapshot — resumable as a pending intake of its review');
        }
      }
    }
  }

  // -- deliveries ---------------------------------------------------------------
  const deliveriesRootAbs = join(workdirDir, DELIVERIES_DIR);
  for (const targetDir of listDirs(deliveriesRootAbs)) {
    const target = findDeliveryTargetV4(dag, targetDir);
    const targetAbs = join(deliveriesRootAbs, targetDir);
    if (!target) {
      add('delivery-bundle', `${DELIVERIES_DIR}/${targetDir}`, false, true,
        'no delivery target registers deliveries here — the whole tree is unregistered');
      continue;
    }
    const registeredNumbers = new Set((dag.deliveries ?? []).filter((d) => d.target === targetDir)
      .map((d) => String(d.delivery)));
    for (const dir of listDirs(targetAbs)) {
      const rel = [DELIVERIES_DIR, targetDir, dir].join('/');
      const num = new RegExp(`^${DELIVERY_DIR_PREFIX}([1-9][0-9]*)$`).exec(dir);
      if (dir.startsWith(STAGING_PREFIX)) {
        add('delivery-staging', rel, false, true,
          'private operation staging from an interrupted delivery — discard it or re-run delivery deliver');
        continue;
      }
      if (num === null || registeredNumbers.has(num[1])) continue;
      add('delivery-bundle', rel, true, true,
        'an installed but unregistered delivery bundle — resumable when the target still gates ready');
    }
  }

  // -- imports (ticket 14): staged trees and installed-but-unprovenanced trees
  // Every registered step with an `imported/` directory is scanned: private
  // `.staging-<uuid>/` shells and destination trees (`<src-workdir>/<src-step>`)
  // with no covering provenance edge are the two interrupted-import classes.
  // Two passes per step: all staging manifests are collected before the
  // destination scan, so correlation never depends on directory order.
  for (const axis of dag.axes) {
    for (const step of axis.steps) {
      const importedAbs = join(workdirDir, ...step.path.split('/'), IMPORTED_DIR);
      const stepRel = step.path;
      const stagedDests: Array<{ manifest: ImportStagingManifest; stagingRel: string; treePresent: boolean }> = [];
      const destTrees: Array<{ destRel: string; srcWorkdir: string; srcStepDir: string }> = [];
      for (const dir of listDirs(importedAbs)) {
        const rel = [stepRel, IMPORTED_DIR, dir].join('/');
        if (dir.startsWith(STAGING_PREFIX)) {
          const abs = join(importedAbs, dir);
          const manifest = readImportStagingManifest(abs);
          if (manifest === null) {
            add('import-staging', rel, false, true,
              'private import staging without a completeness manifest — the copy died before it'
                + ' could be proven complete; discard it and re-run: workdir import');
            continue;
          }
          stagedDests.push({ manifest, stagingRel: rel, treePresent: listDirs(abs).includes(IMPORT_TREE_DIR) });
          continue;
        }
        for (const srcStepDir of listDirs(join(importedAbs, dir))) {
          destTrees.push({
            destRel: [stepRel, IMPORTED_DIR, dir, srcStepDir].join('/'),
            srcWorkdir: dir,
            srcStepDir,
          });
        }
      }
      for (const { destRel, srcWorkdir, srcStepDir } of destTrees) {
        if (importEdgeCovers(dag, stepRel, srcWorkdir, srcStepDir)) continue;
        const correlated = stagedDests.find((s) => s.manifest.dest === destRel);
        const correlatedNote = correlated
          ? ` a correlated staging manifest exists at ${correlated.stagingRel}`
          : ' no correlated staging manifest exists';
        add('import-installation', destRel, correlated !== undefined, true,
          'an installed but unprovenanced import tree — its complete bytes landed at the final'
            + ' path but the root never committed.'
            + correlatedNote
            + ' — resume through the staging path when correlated, otherwise discard and re-run: workdir import');
      }
      for (const { manifest, stagingRel, treePresent } of stagedDests) {
        const destRegistered = importEdgeCovers(dag, stepRel, manifest.source.workdir, manifest.source.step);
        if (destRegistered) {
          add('import-staging', stagingRel, false, true,
            `leftover import staging whose destination ${manifest.dest} is already registered`
              + ' — the import committed; discard the shell (its manifest stays as evidence until then)');
          continue;
        }
        if (treePresent) {
          add('import-staging', stagingRel, true, true,
            `a complete staged import for ${manifest.dest} (manifest + tree) — resumable:`
              + ' workdir recover resume ' + stagingRel);
        } else {
          add('import-staging', stagingRel, true, true,
            `a staged import whose tree was already installed at ${manifest.dest} but never provenanced`
              + ' — resumable after byte revalidation: workdir recover resume ' + stagingRel);
        }
      }
    }
  }

  orphans.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ok: true, workdir: workdirName, count: orphans.length, orphans };
}

// ---------------------------------------------------------------------------
// Shared path handling
// ---------------------------------------------------------------------------

/** Normalize a caller-supplied orphan path to workdir-root-relative posix.
 *  Absolute paths, drive letters, parent traversal and empty segments refuse. */
export function normalizeOrphanPath(raw: string): string {
  const p = raw.replaceAll('\\', '/').replace(/^\.\/+/, '');
  if (p.length === 0 || p.startsWith('/') || /^[a-zA-Z]:/.test(p)
    || p.split('/').some((s) => s.length === 0 || s === '.' || s === '..')) {
    throw new UsageRefusedError(
      `invalid orphan path: '${raw}' — pass a workdir-root-relative path exactly as shown by: workdir recover orphans`,
    );
  }
  return p;
}

/** The live inventory entry for one normalized path, or a refusal. */
function findOrphan(workdirDir: string, rel: string): OrphanEntry {
  const inventory = inventoryOrphansV4(workdirDir, '');
  const entry = inventory.orphans.find((o) => o.path === rel);
  if (!entry) {
    throw new UsageRefusedError(
      `'${rel}' is not an unregistered orphan path — registered artifacts are immutable and are never`
        + ' recovery targets; run: workdir recover orphans',
    );
  }
  return entry;
}

// ---------------------------------------------------------------------------
// Discard
// ---------------------------------------------------------------------------

export interface DiscardResult {
  ok: true;
  discarded: boolean;
  path: string;
  kind: OrphanKind;
  operation: string;
}

/**
 * Explicitly remove one unregistered orphan path (spec §6: recovery discards
 * only unregistered artifacts). Classified fresh under the lock against the
 * latest root — registered paths always refuse, and the removal itself is the
 * only write. No parent scaffolding is touched: recovery modifies nothing
 * beyond the named unregistered tree.
 */
export function discardOrphanV4(workdirDir: string, rawPath: string): DiscardResult {
  const rel = normalizeOrphanPath(rawPath);
  return withWorkdirLock(workdirDir, 'recover-discard', (lock) => {
    const entry = findOrphan(workdirDir, rel);
    if (!entry.discardable) {
      throw new UsageRefusedError(
        `'${rel}' cannot be discarded (${entry.kind}) — ${entry.note}`,
      );
    }
    const abs = join(workdirDir, ...rel.split('/'));
    let stat: Stats;
    try {
      stat = statSync(abs);
    } catch {
      throw new UsageRefusedError(`orphan path vanished before discard: ${rel}`);
    }
    if (!stat.isDirectory()) {
      throw new UsageRefusedError(`orphan path is not a directory: ${rel}`);
    }
    rmSync(abs, { recursive: true, force: true });
    if (existsSync(abs)) {
      throw new Error(`discard failed: ${rel} still exists after removal`);
    }
    return { ok: true, discarded: true, path: rel, kind: entry.kind, operation: lock.operation_uuid };
  });
}

// ---------------------------------------------------------------------------
// Resume: full byte revalidation, then the shared locked commit path
// ---------------------------------------------------------------------------

export interface ResumeOptions {
  /** Publication resume: the producing step (`AXIS/STEP`) — provenance the
   *  manifest deliberately excludes from its hash preimage. */
  producer?: string;
  /** Publication resume: the producer's declared output name (default: the
   *  result name, matching `result publish` without `--as`). */
  output?: string;
  /** Review resume: the exact source revision id (`r<n>:sha256:<hash>`). */
  revision?: string;
}

export interface ResumeResult {
  ok: true;
  resumed: string;
  kind: OrphanKind;
  operation: string;
  registration: Record<string, unknown>;
}

const refuseResume = (entry: OrphanEntry, rel: string): never => {
  throw new UsageRefusedError(
    `'${rel}' cannot be resumed (${entry.kind}) — ${entry.note}`,
  );
};

/**
 * Complete the original operation behind one orphan (spec §6: recovery
 * explicitly resumes after complete byte/precondition revalidation). Byte
 * revalidation happens outside the lock; registration runs through the one
 * locked commit path with every precondition revalidated against the latest
 * root. Provenance the bytes cannot carry is taken explicitly from `opts` —
 * recovery never guesses.
 */
export function resumeOrphanV4(workdirDir: string, rawPath: string, opts: ResumeOptions = {}): ResumeResult {
  const rel = normalizeOrphanPath(rawPath);
  const entry = findOrphan(workdirDir, rel);
  if (!entry.resumable) refuseResume(entry, rel);
  switch (entry.kind) {
    case 'publication-revision': return resumePublicationRevision(workdirDir, rel, opts);
    case 'review-instance': return resumeReviewInstance(workdirDir, rel, opts);
    case 'intake-snapshot': return resumeIntakeSnapshot(workdirDir, rel);
    case 'delivery-bundle': return resumeDeliveryBundle(workdirDir, rel);
    case 'import-staging': return resumeImportStaging(workdirDir, rel);
    case 'import-installation': return resumeImportInstallation(workdirDir, rel);
    default: refuseResume(entry, rel);
  }
}

// -- publication revisions ----------------------------------------------------

function resumePublicationRevision(workdirDir: string, rel: string, opts: ResumeOptions): ResumeResult {
  const parts = rel.split('/');
  // publications/<axis>/<result>/revisions/<token>
  if (parts.length !== 5 || parts[0] !== PUBLICATIONS_DIR || parts[3] !== REVISIONS_DIR) {
    throw new UsageRefusedError(`'${rel}' is not a publication revision orphan path`);
  }
  const [_, namespace, resultName, , token] = parts;
  const tokenMatch = REVISION_TOKEN_PATTERN.exec(token);
  if (!tokenMatch) throw new UsageRefusedError(`'${rel}' does not carry a revision directory token`);
  const revision = `r${tokenMatch[1]}:sha256:${tokenMatch[2]}`;
  const manifestSha = tokenMatch[2];
  if (!SlugSchema.safeParse(resultName).success) {
    throw new UsageRefusedError(`result name '${resultName}' is not a lowercase ASCII slug`);
  }
  if (opts.producer === undefined) {
    throw new UsageRefusedError(
      `resuming a publication revision needs the producing step:`
        + ` workdir recover resume ${rel} --producer <axis>/<step>`,
    );
  }
  const producerParts = opts.producer.split('/');
  if (producerParts.length !== 2 || producerParts.some((s) => s.length === 0)) {
    throw new UsageRefusedError(`--producer must be a canonical AXIS/STEP selector (got '${opts.producer}')`);
  }
  const [producerAxisId, producerStepId] = producerParts;
  const initial = readDagV4OrThrow(workdirDir);
  const storageOwner = storageNamespaceOwnerV4(initial, namespace);
  if (!storageOwner || producerAxisId !== storageOwner.id) {
    throw new UsageRefusedError(
      `--producer axis '${producerAxisId}' does not own storage namespace '${namespace}' — use its current owning axis`,
    );
  }
  const outputName = opts.output ?? resultName;
  const abs = join(workdirDir, ...rel.split('/'));

  // -- full byte revalidation (outside the lock) -----------------------------
  const manifest = manifestIdentity(abs);
  if (!manifest) {
    throw new UsageRefusedError(
      `'${rel}' has no self-binding canonical manifest.json — the bytes cannot be revalidated;`
        + ' discard the orphan and re-run the publication',
    );
  }
  if (sha256Hex(Buffer.from(jcsStringify(manifest), 'utf8')) !== manifestSha) {
    throw new UsageRefusedError(
      `'${rel}' manifest does not hash to its directory token identity — the bytes cannot be revalidated;`
        + ' discard the orphan and re-run the publication',
    );
  }
  if (!revisionLayoutIsSettled(abs, manifest)) {
    throw new UsageRefusedError(
      `'${rel}' bytes do not match the manifest (or the layout carries unexpected bytes)`
        + ' — the revision cannot be revalidated; discard the orphan and re-run the publication',
    );
  }
  // Verification records: every on-disk record must bind exactly this
  // revision and manifest, and every evidence byte must match its descriptor.
  const verification: VerificationBinding[] = [];
  const checksAbs = join(abs, ...VERIFICATION_CHECKS_DIR.split('/'));
  for (const f of walkFiles(checksAbs)) {
    const record = readVerificationRecord(f.abs);
    if (!record) {
      throw new UsageRefusedError(`unreadable verification record: ${rel}/${f.rel} — the bytes cannot be revalidated`);
    }
    if (record.revision !== revision || record.manifest_sha256 !== manifestSha) {
      throw new UsageRefusedError(
        `verification record ${rel}/${f.rel} binds another revision or manifest (${record.revision})`
          + ' — the revision cannot be revalidated; discard the orphan and re-run the publication',
      );
    }
    const bytes = readFileSync(f.abs);
    verification.push({
      check: record.check,
      path: f.rel,
      length: bytes.length,
      sha256: sha256Hex(bytes),
    });
    for (const e of record.evidence) {
      if (fileMismatch(join(abs, ...e.path.split('/')), e) !== null) {
        throw new UsageRefusedError(
          `verification evidence does not match its descriptor: ${rel}/${e.path}`
            + ' — the revision cannot be revalidated; discard the orphan and re-run the publication',
        );
      }
    }
  }
  for (const f of walkFiles(join(abs, VERIFICATION_DIR))) {
    if (!f.rel.startsWith(`${VERIFICATION_CHECKS_DIR}/`) && !f.rel.startsWith('verification/evidence/')) {
      throw new UsageRefusedError(
        `unexpected verification bytes: ${rel}/${f.rel} — the revision cannot be revalidated`,
      );
    }
  }
  const pre = readDagV4OrThrow(workdirDir);
  const producerAxis = pre.axes.find((a) => a.id === producerAxisId);
  const producerStep = producerAxis?.steps.find((s) => s.id === producerStepId);
  if (!producerAxis || !producerStep || producerAxis.path !== storageOwner.path) {
    throw new UsageRefusedError(
      `producer step '${opts.producer}' does not exist — recovery never guesses provenance;`
        + ' discard the orphan or restore the step record',
    );
  }
  const declared = (producerStep.declared_outputs ?? []).find((d) => d.name === outputName);
  if (!declared) {
    const names = (producerStep.declared_outputs ?? []).map((d) => d.name);
    throw new UsageRefusedError(
      `producer step '${opts.producer}' declares no output '${outputName}' (declared: ${names.join(', ') || 'none'})`
        + ' — pass the exact output with --output',
    );
  }
  const declaredNames = [...declared.members].sort();
  const manifestNames = manifest.members.map((m) => m.path).sort();
  if (JSON.stringify(declaredNames) !== JSON.stringify(manifestNames)) {
    throw new UsageRefusedError(
      `declared output '${outputName}' of '${opts.producer}' no longer matches the orphan's manifest members`
        + ' — the publication cannot be revalidated; discard the orphan and re-run publish',
    );
  }
  const preRegistry = (producerAxis.results ?? []).find((r) => r.name === resultName);
  if (preRegistry?.superseded_by) {
    throw new UsageRefusedError(
      `result '${producerAxisId}/${resultName}' is superseded by '${preRegistry.superseded_by}'`
        + ' — discard the orphan and publish under the corrected result name',
    );
  }
  if (preRegistry?.revisions.some((r) => r.revision === revision)) {
    throw new UsageRefusedError(`revision ${revision} is already registered on '${producerAxisId}/${resultName}'`);
  }

  // -- locked registration (spec §6: registry-last completion) ---------------
  return commitUnderLockV4(workdirDir, 'recover-resume', (dag, lock) => {
    const freshAxis = dag.axes.find((a) => a.id === producerAxisId);
    if (!freshAxis) throw new StalePreconditionError(`axis ${producerAxisId} disappeared before registration`);
    if (freshAxis.path !== producerAxis.path || storageNamespaceOwnerV4(dag, namespace)?.id !== producerAxisId) {
      throw new StalePreconditionError(`axis ${producerAxisId} changed identity, working path or storage ownership before registration`);
    }
    const freshStep = freshAxis.steps.find((s) => s.id === producerStepId);
    if (!freshStep || freshStep.path !== producerStep.path) {
      throw new StalePreconditionError(`producer step ${opts.producer} disappeared before registration`);
    }
    const freshDeclared = (freshStep.declared_outputs ?? []).find((d) => d.name === outputName);
    if (!freshDeclared) {
      throw new StalePreconditionError(
        `declared output '${outputName}' of ${opts.producer} was removed before registration`,
      );
    }
    if (
      JSON.stringify([...freshDeclared.members].sort()) !== JSON.stringify(manifestNames)
    ) {
      throw new StalePreconditionError(
        `declared output '${outputName}' members changed before registration — re-run: workdir recover resume ${rel} --producer ${opts.producer}`,
      );
    }
    const freshRegistry = (freshAxis.results ?? []).find((r) => r.name === resultName);
    if (freshRegistry?.superseded_by) {
      throw new StalePreconditionError(
        `result '${resultName}' was superseded by '${freshRegistry.superseded_by}' before registration`,
      );
    }
    if (freshRegistry?.revisions.some((r) => r.revision === revision)) {
      throw new StalePreconditionError(`revision ${revision} was registered concurrently`);
    }
    if (!existsSync(abs)) {
      throw new StalePreconditionError(`orphan path vanished before registration: ${rel}`);
    }
    const registry = freshRegistry ?? { name: resultName, revisions: [] };
    freshAxis.storage_namespace = axisStorageNamespaceV4(dag, freshAxis);
    const created = new Date().toISOString();
    const record: ResultRevision = {
      revision,
      produced_by: { axis: producerAxisId, step: producerStepId },
      path: rel,
      manifest_sha256: manifestSha,
      created,
      ...(verification.length > 0 ? { verification } : {}),
    };
    registry.revisions = [...registry.revisions, record];
    // Advance current BEFORE the cycle refusal (the follower edge must be
    // re-pointed when the cycle check runs). A followed branch consumer whose
    // anchor range the revision leaves is a doctor finding, not a refusal.
    registry.current_revision = revision;
    if (!freshRegistry) freshAxis.results = [...(freshAxis.results ?? []), registry];
    // Advancing current re-points follower edges exactly like a fresh
    // publication — the same cycle refusal applies to a resumed one.
    assertAcyclicStepDag(dag, `recovered publication '${producerAxisId}/${resultName}@${revision}'`);
    return {
      ok: true as const,
      resumed: rel,
      kind: 'publication-revision' as const,
      operation: lock.operation_uuid,
      registration: {
        axis: producerAxisId,
        result: resultName,
        revision,
        path: rel,
        manifest_sha256: manifestSha,
        current_revision: revision,
        members: manifest.members,
        verification: verification.map((v) => v.check),
        created,
      },
    };
  });
}

// -- review instances -----------------------------------------------------------

function resumeReviewInstance(workdirDir: string, rel: string, opts: ResumeOptions): ResumeResult {
  const parts = rel.split('/');
  // reviews/<axis>/<result>/review-<n>
  if (parts.length !== 4 || parts[0] !== REVIEWS_DIR) {
    throw new UsageRefusedError(`'${rel}' is not a review instance orphan path`);
  }
  const [_, namespace, resultName, token] = parts;
  const reviewMatch = REVIEW_DIR_PATTERN.exec(token);
  if (!reviewMatch) throw new UsageRefusedError(`'${rel}' does not carry a review directory token`);
  const reviewNumber = Number.parseInt(reviewMatch[1], 10);
  if (opts.revision === undefined) {
    throw new UsageRefusedError(
      `resuming a review instance needs its exact source revision:`
        + ` workdir recover resume ${rel} --revision r<index>:sha256:<hash>`,
    );
  }
  const abs = join(workdirDir, ...rel.split('/'));
  const liveAbs = join(abs, LIVE_DIR);

  // -- full byte revalidation (outside the lock) -----------------------------
  const pre = readDagV4OrThrow(workdirDir);
  const axis = storageNamespaceOwnerV4(pre, namespace);
  const axisId = axis?.id ?? namespace;
  const registry = (axis?.results ?? []).find((r) => r.name === resultName);
  const rev = registry?.revisions.find((r) => r.revision === opts.revision);
  if (!axis || !rev) {
    throw new UsageRefusedError(
      `source revision ${opts.revision} is not registered on ${axisId}/${resultName}`
        + ' — recovery never guesses provenance; discard the orphan',
    );
  }
  const manifest = manifestIdentity(join(workdirDir, ...rev.path.split('/')));
  if (!manifest
    || sha256Hex(Buffer.from(jcsStringify(manifest), 'utf8')) !== rev.manifest_sha256) {
    throw new UsageRefusedError(
      `source revision ${opts.revision} has no self-binding manifest — provenance cannot be revalidated;`
        + ' run workdir doctor for the integrity report',
    );
  }
  const liveFiles = walkFiles(liveAbs);
  if (liveFiles.length === 0) {
    throw new UsageRefusedError(`'${rel}' has no live copies — nothing to resume; discard the orphan`);
  }
  const members: ByteDescriptor[] = [];
  for (const f of liveFiles) {
    const d = manifest.members.find((m) => m.path === f.rel);
    if (!d) {
      throw new UsageRefusedError(
        `live copy '${f.rel}' was never part of ${opts.revision} — the review cannot be revalidated;`
          + ' discard the orphan',
      );
    }
    if (fileMismatch(f.abs, d) !== null) {
      throw new UsageRefusedError(
        `live copy '${f.rel}' no longer matches ${opts.revision} — the review cannot be revalidated;`
          + ' discard the orphan',
      );
    }
    members.push(d);
  }

  // -- locked registration -----------------------------------------------------
  return commitUnderLockV4(workdirDir, 'recover-resume', (dag, lock) => {
    const freshAxis = dag.axes.find((a) => a.id === axisId);
    if (!freshAxis) throw new StalePreconditionError(`axis ${axisId} disappeared before registration`);
    if (freshAxis.path !== axis.path || storageNamespaceOwnerV4(dag, namespace)?.id !== axisId) {
      throw new StalePreconditionError(`axis ${axisId} changed identity, working path or storage ownership before registration`);
    }
    const freshResults = (freshAxis.results ?? []).find((r) => r.name === resultName);
    if (!freshResults?.revisions.some((r) => r.revision === opts.revision && r.path === rev.path)) {
      throw new StalePreconditionError(
        `source revision ${opts.revision} is no longer registered on ${axisId}/${resultName}`,
      );
    }
    const freshReviews = (freshAxis.reviews ?? []).find((r) => r.result === resultName);
    if (freshReviews?.reviews.some((r) => r.review === reviewNumber)) {
      throw new StalePreconditionError(`review ${reviewNumber} of ${resultName} was registered concurrently`);
    }
    if (!existsSync(abs)) {
      throw new StalePreconditionError(`orphan path vanished before registration: ${rel}`);
    }
    const created = new Date().toISOString();
    freshAxis.storage_namespace = axisStorageNamespaceV4(dag, freshAxis);
    const record: ReviewRecord = {
      review: reviewNumber,
      source_revision: opts.revision!,
      members,
      path: rel,
      created,
      intakes: [],
    };
    if (freshReviews) freshReviews.reviews = [...freshReviews.reviews, record];
    else freshAxis.reviews = [...(freshAxis.reviews ?? []), { result: resultName, reviews: [record] }];
    return {
      ok: true as const,
      resumed: rel,
      kind: 'review-instance' as const,
      operation: lock.operation_uuid,
      registration: {
        axis: axisId,
        result: resultName,
        review: reviewNumber,
        source_revision: opts.revision,
        path: rel,
        members,
        created,
      },
    };
  });
}

// -- intake snapshots -------------------------------------------------------------

function resumeIntakeSnapshot(workdirDir: string, rel: string): ResumeResult {
  const parts = rel.split('/');
  // reviews/<axis>/<result>/review-<n>/intakes/<k>
  if (parts.length !== 6 || parts[0] !== REVIEWS_DIR || parts[4] !== INTAKES_DIR) {
    throw new UsageRefusedError(`'${rel}' is not an intake snapshot orphan path`);
  }
  const [_, namespace, resultName, reviewToken, , intakeToken] = parts;
  const reviewMatch = REVIEW_DIR_PATTERN.exec(reviewToken);
  const intakeMatch = INTAKE_DIR_PATTERN.exec(intakeToken);
  if (!reviewMatch || !intakeMatch) {
    throw new UsageRefusedError(`'${rel}' does not carry review/intake directory tokens`);
  }
  const reviewNumber = Number.parseInt(reviewMatch[1], 10);
  const intakeNumber = Number.parseInt(intakeMatch[1], 10);
  const abs = join(workdirDir, ...rel.split('/'));

  // -- full byte revalidation (outside the lock) -----------------------------
  const pre = readDagV4OrThrow(workdirDir);
  const axis = storageNamespaceOwnerV4(pre, namespace);
  const axisId = axis?.id ?? namespace;
  const reviews = (axis?.reviews ?? []).find((r) => r.result === resultName);
  const review = reviews?.reviews.find((r) => r.review === reviewNumber && `${r.path}/${INTAKES_DIR}/${intakeToken}` === rel);
  if (!review) {
    throw new UsageRefusedError(
      `the snapshot's review ${axisId}/${resultName}/review-${reviewNumber} is not registered`
        + ' — recovery never guesses; discard the snapshot',
    );
  }
  const snapshotFiles = walkFiles(abs);
  const memberPaths = snapshotFiles.map((f) => f.rel).sort();
  const registeredPaths = review.members.map((m) => m.path).sort();
  if (JSON.stringify(memberPaths) !== JSON.stringify(registeredPaths)) {
    throw new UsageRefusedError(
      `snapshot members do not match the review's registered members — the capture cannot be revalidated;`
        + ' discard the snapshot and re-run review intake',
    );
  }
  const members: ReviewByteDescriptor[] = snapshotFiles.map((f) => {
    const bytes = readFileSync(f.abs);
    return { path: f.rel, length: bytes.length, sha256: sha256Hex(bytes) };
  });

  // -- locked registration ------------------------------------------------------
  return commitUnderLockV4(workdirDir, 'recover-resume', (dag, lock) => {
    const freshAxis = dag.axes.find((a) => a.id === axisId);
    if (!freshAxis || !axis || freshAxis.path !== axis.path
      || storageNamespaceOwnerV4(dag, namespace)?.id !== axisId) {
      throw new StalePreconditionError(`axis ${axisId} changed identity, working path or storage ownership before registration`);
    }
    const freshReviews = (freshAxis?.reviews ?? []).find((r) => r.result === resultName);
    const freshReview = freshReviews?.reviews.find((r) => r.review === reviewNumber);
    if (!freshReview || freshReview.path !== review!.path) {
      throw new StalePreconditionError(
        `review ${axisId}/${resultName}/review-${reviewNumber} is no longer registered at ${review!.path}`,
      );
    }
    if (freshReview.intakes.some((i) => i.intake === intakeNumber)) {
      throw new StalePreconditionError(`intake ${intakeNumber} was registered concurrently`);
    }
    if (!existsSync(abs)) {
      throw new StalePreconditionError(`orphan path vanished before registration: ${rel}`);
    }
    const created = new Date().toISOString();
    const record: ReviewIntakeRecord = {
      intake: intakeNumber,
      created,
      source_revision: freshReview.source_revision,
      snapshot: `${INTAKES_DIR}/${intakeNumber}`,
      members,
      working_baseline: members.map((d) => ({ ...d })),
      reconciliation: { state: 'pending', dispositions: [], references: [] },
    };
    freshReview.intakes = [...freshReview.intakes, record];
    return {
      ok: true as const,
      resumed: rel,
      kind: 'intake-snapshot' as const,
      operation: lock.operation_uuid,
      registration: {
        axis: axisId,
        result: resultName,
        review: reviewNumber,
        intake: intakeNumber,
        source_revision: record.source_revision,
        snapshot: record.snapshot,
        reconciliation: record.reconciliation.state,
        created,
      },
    };
  });
}

// -- delivery bundles ---------------------------------------------------------------

function resumeDeliveryBundle(workdirDir: string, rel: string): ResumeResult {
  const parts = rel.split('/');
  // deliveries/<target>/delivery-<n>
  if (parts.length !== 3 || parts[0] !== DELIVERIES_DIR) {
    throw new UsageRefusedError(`'${rel}' is not a delivery bundle orphan path`);
  }
  const [_, targetName, token] = parts;
  const numMatch = new RegExp(`^${DELIVERY_DIR_PREFIX}([1-9][0-9]*)$`).exec(token);
  if (!numMatch) throw new UsageRefusedError(`'${rel}' does not carry a delivery directory token`);
  const deliveryNumber = Number.parseInt(numMatch[1], 10);
  const abs = join(workdirDir, ...rel.split('/'));

  // -- full byte revalidation against the current gate (outside the lock) -----
  const pre = readDagV4OrThrow(workdirDir);
  if (!findDeliveryTargetV4(pre, targetName)) {
    throw new UsageRefusedError(
      `delivery target '${targetName}' is not registered — the bundle cannot be revalidated; discard it`,
    );
  }
  const gate = deliveryGateV4(pre, workdirDir, targetName);
  if (gate.blockers > 0) {
    const summary = gate.findings
      .filter((f: DoctorFinding) => f.severity === 'blocker')
      .slice(0, 3)
      .map((f) => `${f.code}@${f.subject}`)
      .join('; ');
    throw new UsageRefusedError(
      `delivery target '${targetName}' does not currently gate ready (${summary}) — the interrupted`
        + ` bundle cannot be revalidated; discard it and re-run: workdir delivery deliver ${targetName}`,
    );
  }
  const axisId = gate.axis!;
  const resultName = gate.result!;
  const revision = gate.revision!;
  const axis = pre.axes.find((a) => a.id === axisId)!;
  const registry = (axis.results ?? []).find((r) => r.name === resultName)!;
  const rev = registry.revisions.find((r) => r.revision === revision)!;
  const manifest = manifestIdentity(join(workdirDir, ...rev.path.split('/')));
  if (!manifest) {
    throw new UsageRefusedError(
      `the gated revision ${revision} has no self-binding manifest — run workdir doctor for the integrity report`,
    );
  }
  const bundleFiles = walkFiles(abs);
  const bundlePaths = bundleFiles.map((f) => f.rel).sort();
  const memberPaths = manifest.members.map((m) => m.path).sort();
  if (JSON.stringify(bundlePaths) !== JSON.stringify(memberPaths)) {
    throw new UsageRefusedError(
      `bundle contents no longer match the manifest members of ${revision} — the delivery cannot be`
        + ' revalidated; discard the bundle and re-run: workdir delivery deliver ' + targetName,
    );
  }
  for (const d of manifest.members) {
    if (fileMismatch(join(abs, ...d.path.split('/')), d) !== null) {
      throw new UsageRefusedError(
        `bundle member '${d.path}' no longer matches ${revision} — the delivery cannot be revalidated;`
          + ' discard the bundle and re-run: workdir delivery deliver ' + targetName,
      );
    }
  }
  const integration = findIntegrationV4(pre, axisId, resultName, revision);
  if (!integration) {
    throw new UsageRefusedError(
      `${axisId}/${resultName}@${revision} has no exact integration — the delivery cannot be revalidated`,
    );
  }

  // -- locked registration -------------------------------------------------------
  return commitUnderLockV4(workdirDir, 'recover-resume', (dag, lock) => {
    if (!findDeliveryTargetV4(dag, targetName)) {
      throw new StalePreconditionError(`delivery target '${targetName}' was removed before registration`);
    }
    const fresh = deliveryGateV4(dag, workdirDir, targetName);
    if (fresh.blockers > 0) {
      const summary = fresh.findings
        .filter((f: DoctorFinding) => f.severity === 'blocker')
        .slice(0, 3)
        .map((f) => `${f.code}@${f.subject}`)
        .join('; ');
      throw new StalePreconditionError(
        `delivery expectations drifted during recovery: ${summary} — re-run: workdir delivery deliver ${targetName}`,
      );
    }
    if (fresh.revision !== revision || fresh.basis !== gate.basis) {
      throw new StalePreconditionError(
        `the target selection moved during recovery (${gate.basis} ${revision} →`
          + ` ${fresh.basis} ${fresh.revision}) — re-run: workdir delivery deliver ${targetName}`,
      );
    }
    if ((dag.deliveries ?? []).some((d) => d.target === targetName && d.delivery === deliveryNumber)) {
      throw new StalePreconditionError(`delivery ${deliveryNumber} of '${targetName}' was registered concurrently`);
    }
    if (!existsSync(abs)) {
      throw new StalePreconditionError(`orphan path vanished before registration: ${rel}`);
    }
    const created = new Date().toISOString();
    const record: DeliveryRecord = {
      delivery: deliveryNumber,
      target: targetName,
      axis: axisId,
      result: resultName,
      revision,
      integration: {
        step: integration.step.id,
        output: {
          result: integration.record.output.result,
          revision: integration.record.output.revision,
        },
        inputs: integration.record.inputs,
      },
      path: rel,
      members: [...manifest.members].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      created,
    };
    dag.deliveries = [...(dag.deliveries ?? []), record];
    return {
      ok: true as const,
      resumed: rel,
      kind: 'delivery-bundle' as const,
      operation: lock.operation_uuid,
      registration: {
        target: targetName,
        delivery: deliveryNumber,
        axis: axisId,
        result: resultName,
        revision,
        basis: gate.basis,
        integration: record.integration,
        path: rel,
        members: record.members,
        created,
      },
    };
  });
}

// -- imports (ticket 14) ---------------------------------------------------------

/** Shape guard: `<stepPath>/imported/<...tail>`; returns the owning step path
 *  and the tail segments, or null. */
function parseImportPath(parts: string[]): { stepPath: string; tail: string[] } | null {
  const at = parts.lastIndexOf(IMPORTED_DIR);
  if (at <= 0 || at === parts.length - 1) return null;
  return { stepPath: parts.slice(0, at).join('/'), tail: parts.slice(at + 1) };
}

/** Locate the step (and its axis) registered at `stepPath` in `dag`. */
function stepAt(dag: DagFileV4, stepPath: string): { axis: AxisSpec; step: StepSpecV4 } | undefined {
  for (const axis of dag.axes) {
    const step = axis.steps.find((s) => s.path === stepPath);
    if (step) return { axis, step };
  }
  return undefined;
}

/** Every staging shell under the same `imported/` dir whose manifest names
 *  `destRel` as its destination (correlation is explicit in the manifest —
 *  recovery never guesses one). */
function correlatedStagingShells(workdirDir: string, stepPath: string, destRel: string): Array<{ rel: string; manifest: ImportStagingManifest }> {
  const importedAbs = join(workdirDir, ...stepPath.split('/'), IMPORTED_DIR);
  const hits: Array<{ rel: string; manifest: ImportStagingManifest }> = [];
  for (const dir of listDirs(importedAbs)) {
    if (!dir.startsWith(STAGING_PREFIX)) continue;
    const manifest = readImportStagingManifest(join(importedAbs, dir));
    if (manifest?.dest === destRel) {
      hits.push({ rel: [stepPath, IMPORTED_DIR, dir].join('/'), manifest });
    }
  }
  return hits;
}

/** Revalidate one installed/copied import tree against its manifest
 *  (outside the lock): every manifest file must exist byte-exact and the tree
 *  must carry nothing beyond the manifest. Returns null on the first mismatch
 *  with the reason filled in `why`. */
function importTreeMatches(rootAbs: string, manifest: ImportStagingManifest): string | null {
  const present = walkFiles(rootAbs);
  const byPath = new Map(manifest.files.map((f) => [f.path, f]));
  for (const f of present) {
    const expected = byPath.get(f.rel);
    if (!expected) return `unexpected file '${f.rel}' — the tree carries bytes the manifest does not bind`;
    if (fileMismatch(f.abs, expected) !== null) return `file '${f.rel}' does not match its manifest descriptor`;
  }
  for (const f of manifest.files) {
    if (!present.some((p) => p.rel === f.path)) return `manifest file '${f.path}' is missing`;
  }
  return null;
}

/**
 * Complete one staged import (ticket 14, spec §6): full byte revalidation of
 * the staged tree (or the already-installed destination) against the staging
 * manifest outside the lock, then the locked commit revalidates the target
 * step and provenance coverage, installs the tree atomically when needed and
 * appends the provenance edges. Registry-last: the root never names bytes
 * that are not already at their final paths.
 */
function completeStagedImport(workdirDir: string, stagingRel: string, manifest: ImportStagingManifest, treePresent: boolean): ResumeResult {
  const stagingAbs = join(workdirDir, ...stagingRel.split('/'));
  const destBase = join(workdirDir, ...manifest.dest.split('/'));
  const stepPath = manifest.dest.split('/').slice(0, -3).join('/');

  // -- full byte revalidation (outside the lock) -----------------------------
  const sourceBytesFrom = treePresent ? join(stagingAbs, IMPORT_TREE_DIR) : destBase;
  const where = treePresent ? 'staging tree' : 'installed destination';
  const mismatch = importTreeMatches(sourceBytesFrom, manifest);
  if (mismatch) {
    throw new UsageRefusedError(
      `the staged import cannot be revalidated (${where}): ${mismatch} — discard the orphan and re-run: workdir import`,
    );
  }
  const pre = readDagV4OrThrow(workdirDir);
  const preOwner = stepAt(pre, stepPath);
  if (importEdgeCovers(pre, stepPath, manifest.source.workdir, manifest.source.step)) {
    throw new UsageRefusedError(
      `the import destination ${manifest.dest} is already registered — nothing to resume; discard the staging shell ${stagingRel}`,
    );
  }

  // -- locked installation + registration ------------------------------------
  return commitUnderLockV4(workdirDir, 'recover-resume', (dag, lock) => {
    const owner = stepAt(dag, stepPath);
    if (!owner || !preOwner || owner.axis.id !== preOwner.axis.id
      || owner.axis.path !== preOwner.axis.path || owner.step.id !== preOwner.step.id) {
      throw new StalePreconditionError(`the target step at '${stepPath}' disappeared before registration`);
    }
    if (importEdgeCovers(dag, stepPath, manifest.source.workdir, manifest.source.step)) {
      throw new StalePreconditionError(
        `the import destination ${manifest.dest} was registered concurrently — discard the staging shell ${stagingRel}`,
      );
    }
    if (treePresent) {
      if (existsSync(destBase)) {
        throw new StalePreconditionError(
          `import destination ${manifest.dest} came to exist before registration — an existing orphan path is never overwritten; discard one of the trees via: workdir recover discard`,
        );
      }
      mkdirSync(dirname(destBase), { recursive: true });
      renameSync(join(stagingAbs, IMPORT_TREE_DIR), destBase);
    } else if (!existsSync(destBase)) {
      throw new StalePreconditionError(`import destination ${manifest.dest} vanished before registration`);
    }
    const edges: ImportedFromEdge[] = manifest.files.map((f) => ({
      workdir: manifest.source.workdir,
      step: manifest.source.step,
      path: f.path,
      copied_at: manifest.created_at,
    }));
    const freshStep = stepAt(dag, stepPath)!.step;
    freshStep.imported_from = [...(freshStep.imported_from ?? []), ...edges];
    rmSync(stagingAbs, { recursive: true, force: true });
    return {
      ok: true as const,
      resumed: stagingRel,
      kind: 'import-staging' as const,
      operation: lock.operation_uuid,
      registration: {
        step: `${stepAt(dag, stepPath)!.axis.id}/${freshStep.id}`,
        dest: manifest.dest,
        source: manifest.source,
        files: manifest.files.length,
        edges: edges.length,
      },
    };
  });
}

/** Resume through one staging shell path: manifest present, tree may or may
 *  not have been installed already. */
function resumeImportStaging(workdirDir: string, rel: string): ResumeResult {
  const parts = rel.split('/');
  const parsed = parseImportPath(parts);
  if (!parsed || !parts[parts.length - 1].startsWith(STAGING_PREFIX)) {
    throw new UsageRefusedError(`'${rel}' is not an import staging orphan path`);
  }
  const manifest = readImportStagingManifest(join(workdirDir, ...parts));
  if (manifest === null) {
    throw new UsageRefusedError(
      `'${rel}' has no completeness manifest — the bytes cannot be revalidated; discard the orphan and re-run: workdir import`,
    );
  }
  return completeStagedImport(workdirDir, rel, manifest, listDirs(join(workdirDir, ...parts)).includes(IMPORT_TREE_DIR));
}

/** Resume through one installed destination tree: the completeness manifest
 *  lives in a correlated staging shell — with no shell the bytes cannot be
 *  revalidated and recovery refuses (never guesses). */
function resumeImportInstallation(workdirDir: string, rel: string): ResumeResult {
  const parsed = parseImportPath(rel.split('/'));
  if (!parsed || parsed.tail.length !== 2) {
    throw new UsageRefusedError(`'${rel}' is not an import destination orphan path (imported/<src-workdir>/<src-step>)`);
  }
  const stepPath = parsed.stepPath;
  const shells = correlatedStagingShells(workdirDir, stepPath, rel);
  if (shells.length === 0) {
    throw new UsageRefusedError(
      `'${rel}' has no correlated staging manifest — the bytes cannot be revalidated after the crash;`
        + ' discard the orphan and re-run: workdir import',
    );
  }
  if (shells.length > 1) {
    throw new UsageRefusedError(
      `'${rel}' matches ${shells.length} staging manifests (${shells.map((s) => s.rel).join(', ')})`
        + ' — resume through exactly one staging path',
    );
  }
  return completeStagedImport(workdirDir, shells[0].rel, shells[0].manifest, false);
}
