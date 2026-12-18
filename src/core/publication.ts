import path from "node:path";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import type { PackageManifest, PackageRole, TreeEntry } from "../schemas/package.ts";
import { BlobNotVerifiedError, BlobSourceError } from "./blob-read.ts";
import { resolveRustFsObject } from "./blob-remote.ts";
import type { BlobWorkTarget } from "./blob-work-queue.ts";
import { resolveWorkdirsRoot } from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { sha256Prefixed } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { packRecovery, PublicationSchema, unpackRecovery, type ExactRecord, type Publication, type Readback } from "./publication-archive.ts";
import { committedLocation, publishOutput, readOutput, type TransferEvidence } from "./publication-blobs.ts";
import { createObject, readMetadata, recordLocations, type PublicationRemote } from "./publication-remote.ts";
import { catalogLocation, parseCatalog } from "./publication-catalog.ts";
import { readPushReceipt } from "./publication-receipts.ts";
import { readOriginalArchive } from "./publication-repairs.ts";
import type { TitleReport } from "./publication-title.ts";
import type { RecoveryManifest } from "./record-evidence.ts";
import { RecordInspection, type VerifiedRecord } from "./records.ts";

export interface PublicationReport {
  target: BlobWorkTarget;
  pkgId: string;
  recordId: string;
  hostId?: string;
  history: "published" | "unpublished" | "unknown";
  current: "recoverable" | "unchecked" | "missing" | "corrupt" | "unknown";
  checkedAt: string;
  publishedAt?: string;
  commit?: Readback;
  role?: PackageRole;
  reason?: string;
  attempts?: BlobNotVerifiedError["attempts"];
  blockedBy?: string[];
  archive?: Readback;
  expected?: { bucket: string; key: string; sha256?: string; size?: number };
  probes: { hostId: string; status: string; checkedAt: string }[];
  unchecked: string[];
  transfers: TransferEvidence[];
  outputs?: TreeEntry[];
  inputs?: Publication["inputs"];
  write?: string;
  destination?: string;
  display?: TitleReport;
}

export type Selection = Pick<ExactRecord, "pkgId" | "recordId"> & { hostId?: string };

export interface PublishedRecord {
  ref: ExactRecord;
  commit: Publication;
  report: PublicationReport;
  manifest: PackageManifest;
  recovery: RecoveryManifest;
  files: Map<string, File>;
  proofs: Map<string, Readback>;
  archive: Readback;
}

export class PublicationFailure extends WpkgError {
  constructor(readonly report: PublicationReport, code: WpkgError["exitCode"]) {
    super(code, "PACKAGE_PUBLICATION_INCOMPLETE",
      `${report.recordId}: publication ${report.history}, recovery ${report.current} (${report.reason}).`, report);
  }
}

function reportFor(remote: PublicationRemote, selected: Selection): PublicationReport {
  return { target: remote.target, ...selected, history: "unknown", current: "unchecked", checkedAt: new Date().toISOString(),
    probes: [], transfers: [], unchecked: ["commit", "archive", "outputs"] };
}

function failure(report: PublicationReport, error: unknown): never {
  if (error instanceof PublicationFailure || (error instanceof WpkgError && (error.exitCode === EXIT_USAGE_OR_FREEZE || error.code.startsWith("BLOB_DESTINATION_")))) throw error;
  const attempts = error instanceof BlobNotVerifiedError ? error.attempts : undefined;
  const reason = attempts?.find(item => item.status === "corrupt")?.status ?? attempts?.find(item => item.status !== "missing")?.status ??
    attempts?.[0]?.status ?? (error instanceof BlobSourceError ? error.status : error instanceof WpkgError ? error.code : "read_error");
  report.current = reason === "corrupt" ? "corrupt" : reason === "missing" && report.history === "published" ? "missing" : "unknown";
  report.checkedAt = new Date().toISOString();
  const code = error instanceof WpkgError ? error.exitCode : reason === "corrupt" || reason === "read_error" ? EXIT_IO_OR_CORRUPT : EXIT_PRECONDITION;
  report.reason = reason;
  if (attempts) report.attempts = attempts;
  throw new PublicationFailure(report, code);
}

function conflict(): never {
  throw new BlobSourceError("corrupt", "Existing publication conflicts with the requested record");
}

export function parsePublicationCommit(remote: PublicationRemote, ref: Pick<ExactRecord, "hostId" | "recordId"> & { pkgId?: string }, bytes: Uint8Array) {
  const locations = recordLocations(ref.hostId, ref.recordId);
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { conflict(); }
  const parsed = PublicationSchema.safeParse(raw);
  if (!parsed.success) conflict();
  const commit = parsed.data;
  const archive = resolveRustFsObject(remote.reader, locations.archive);
  if (commit.recordId !== ref.recordId || (ref.pkgId && commit.pkgId !== ref.pkgId) || commit.hostId !== ref.hostId ||
      commit.target.bucket !== remote.target.bucket || commit.target.prefix !== remote.target.prefix ||
      commit.archive.bucket !== archive.bucket || commit.archive.key !== archive.key) conflict();
  return commit;
}

async function probeCommit(remote: PublicationRemote, ref: ExactRecord, report: PublicationReport) {
  const locations = recordLocations(ref.hostId, ref.recordId);
  const address = resolveRustFsObject(remote.reader, locations.commit);
  report.expected = address;
  const response = await readMetadata(remote, locations.commit);
  const commit = parsePublicationCommit(remote, ref, response.bytes);
  return observeCommit(report, address, response, commit);
}

function observeCommit(report: PublicationReport, address: { bucket: string; key: string },
  { bytes, ...observation }: { bytes: Uint8Array; checkedAt: string; versionId?: string }, commit: Publication) {
  report.commit = { ...address, ...observation, sha256: sha256Prefixed(bytes), size: bytes.length, status: "verified" };
  report.history = "published";
  report.publishedAt = commit.publishedAt;
  report.inputs = commit.inputs;
  report.hostId = commit.hostId;
  report.unchecked = ["archive", "outputs"];
  return commit;
}

async function locateCommit(remote: PublicationRemote, selected: Selection, report: PublicationReport) {
  const hosts = selected.hostId ? [selected.hostId] : remote.sources;
  let inconclusive: BlobSourceError | undefined;
  for (const hostId of hosts) {
    if (!remote.sources.includes(hostId)) throw new BlobSourceError("invalid_location", "Source not in packageRemote.sources");
    const ref = { ...selected, hostId };
    try {
      const commit = await probeCommit(remote, ref, report);
      report.probes.push({ hostId, status: "published", checkedAt: report.commit!.checkedAt });
      return { ref, commit };
    } catch (error) {
      if (!(error instanceof BlobSourceError)) throw error;
      report.probes.push({ hostId, status: error.status, checkedAt: new Date().toISOString() });
      if (error.status !== "missing") inconclusive ??= error;
    }
  }
  if (inconclusive) throw inconclusive;
  const receipt = readPushReceipt(remote, selected.recordId);
  if (receipt && hosts.includes(receipt.hostId) && receipt.pkgId === selected.pkgId) {
    report.expected = receipt.commit;
    report.publishedAt = receipt.publishedAt;
    report.hostId = receipt.hostId;
    report.current = "missing";
    report.reason = "missing_historical_commit";
    throw new PublicationFailure(report, EXIT_PRECONDITION);
  }
  // A directory hint cannot prove publication, but it can contradict a bare 404.
  for (const hostId of hosts) {
    try {
      const { bytes } = await readMetadata(remote, catalogLocation(hostId));
      const row = parseCatalog(hostId, bytes).find(item => item.recordId === selected.recordId && item.pkgId === selected.pkgId);
      if (!row) continue;
      report.hostId = hostId;
      report.expected = { ...resolveRustFsObject(remote.reader, recordLocations(hostId, selected.recordId).commit), sha256: row.commitSha256 };
      report.current = "missing";
      report.reason = "missing_historical_commit";
      throw new PublicationFailure(report, EXIT_PRECONDITION);
    } catch (error) {
      if (!(error instanceof BlobSourceError)) throw error;
      if (error.status !== "missing") report.unchecked.push(`${hostId}/index/catalog.jsonl`);
    }
  }
  report.history = "unpublished";
  report.unchecked = report.unchecked.filter(item => item !== "commit");
}

async function recoverArchive(remote: PublicationRemote, ref: ExactRecord, report: PublicationReport, commit?: Publication, local?: VerifiedRecord) {
  const { archive } = recordLocations(ref.hostId, ref.recordId);
  const address = resolveRustFsObject(remote.reader, archive);
  report.expected = commit?.archive ?? address;
  let response;
  try {
    response = commit ? await readOriginalArchive(remote, ref, commit.archive) : await readMetadata(remote, archive);
  } catch (error) {
    if (!(error instanceof BlobSourceError) || error.status !== "missing" || !local || !remote.writer) throw error;
    if (commit && ref.hostId !== remote.config.hostId) throw error;
    const bytes = await packRecovery(local);
    const digest = sha256Prefixed(bytes);
    if (commit && (commit.archive.size !== bytes.length || commit.archive.sha256 !== digest)) throw error;
    const body = bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : Uint8Array.from(bytes);
    const outcome = await createObject(remote.writer, remote.env, archive, body, digest);
    if (outcome === "forbidden") throw new BlobSourceError("forbidden", "Archive write refused");
    response = await readMetadata(remote, archive);
  }
  const { bytes, ...observation } = response;
  const sha256 = commit && "key" in response ? commit.archive.sha256 : sha256Prefixed(bytes);
  if (commit && (commit.archive.size !== bytes.length || commit.archive.sha256 !== sha256)) conflict();
  return validateRecovery(ref, report, bytes, { ...address, ...observation, size: bytes.length, sha256, status: "verified" }, commit);
}

async function validateRecovery(ref: ExactRecord, report: PublicationReport, bytes: Uint8Array, proof: Readback, commit?: Publication) {
  const recovered = await unpackRecovery(ref, bytes);
  const { inputs } = recovered.recovery;
  const { outputs } = recovered.manifest;
  const proofs = new Map<string, Readback>();
  if (commit) {
    if (jcsStringify(inputs) !== jcsStringify(commit.inputs)) conflict();
    for (const proof of commit.blobs) proofs.set(proof.sha256, proof);
    if (proofs.size !== commit.blobs.length || proofs.size !== new Set(outputs.map(entry => entry.sha256)).size ||
        outputs.some(entry => proofs.get(entry.sha256)?.size !== entry.size)) conflict();
  }
  report.archive = proof;
  report.outputs = outputs;
  report.role = recovered.manifest.identity.role;
  report.inputs = inputs;
  report.unchecked = outputs.map(entry => entry.path);
  delete report.expected;
  return { ...recovered, proofs, archive: proof };
}

/** A replacement archive must satisfy the original compressed digest and every binding before a write. */
export async function verifyArchiveBackup(remote: PublicationRemote, ref: ExactRecord, commit: Publication, bytes: Uint8Array) {
  if (bytes.length !== commit.archive.size || sha256Prefixed(bytes) !== commit.archive.sha256) conflict();
  await validateRecovery(ref, reportFor(remote, ref), bytes, commit.archive, commit);
}

/** A list key supplies only host and Record ID. Learn the Package ID from that exact commit, not a catalog. */
export async function readListedRecord(remote: PublicationRemote, hostId: string, recordId: string): Promise<PublishedRecord> {
  if (!remote.sources.includes(hostId) || !/^sha256:[0-9a-f]{64}$/.test(recordId)) {
    throw new BlobSourceError("invalid_location", "Invalid listed publication key");
  }
  const location = recordLocations(hostId, recordId).commit;
  const response = await readMetadata(remote, location);
  const commit = parsePublicationCommit(remote, { hostId, recordId }, response.bytes);
  const ref = { hostId, recordId, pkgId: commit.pkgId };
  const report = reportFor(remote, ref);
  observeCommit(report, resolveRustFsObject(remote.reader, location), response, commit);
  try {
    const metadata = await recoverArchive(remote, ref, report, commit);
    report.checkedAt = new Date().toISOString();
    return { ...metadata, ref, commit, report };
  } catch (error) { failure(report, error); }
}

/** Exact metadata API for recursive readers. Does not materialize output placeholders or contact the producer. */
export async function readPublishedRecord(remote: PublicationRemote, selected: Selection): Promise<PublishedRecord> {
  const report = reportFor(remote, selected);
  try {
    const located = await locateCommit(remote, selected, report);
    if (!located) throw new BlobSourceError("missing", "No publication at the exact key");
    const { ref, commit } = located;
    const metadata = await recoverArchive(remote, ref, report, commit);
    report.checkedAt = new Date().toISOString();
    return { ...metadata, ref, commit, report };
  } catch (error) { failure(report, error); }
}

/** Readback reuse is limited to the current closure, the same physical object and the same expected bytes. */
function reuseReadback(shared: ReadonlyMap<string, Readback>, evidence: TransferEvidence, expected?: Readback) {
  const proof = shared.get(evidence.sha256);
  if (!proof || (expected && (proof.key !== expected.key || proof.bucket !== expected.bucket))) return;
  if (proof.size !== evidence.size) conflict();
  evidence.location = { bucket: proof.bucket, key: proof.key };
  evidence.state = "verified";
  evidence.proof = proof;
  return proof;
}

export async function verifyPublishedOutputs(remote: PublicationRemote, record: PublishedRecord,
  shared: Map<string, Readback>, fetch?: { path: string; destination: string; cwd: string }) {
  const { report, manifest, proofs } = record;
  const entries = fetch ? manifest.outputs.filter(entry => entry.path === fetch.path) : manifest.outputs;
  if (!entries.length) throw new WpkgError(EXIT_USAGE_OR_FREEZE, "PACKAGE_OUTPUT_UNKNOWN", "Choose an exact output path from the recovered Manifest.");
  const verified = new Set<string>();
  try {
    for (const entry of entries) {
      if (verified.has(entry.sha256)) continue;
      const evidence: TransferEvidence = { ...entry, state: "checking" };
      report.transfers.push(evidence);
      const proof = proofs.get(entry.sha256)!;
      report.expected = proof;
      if (fetch || !reuseReadback(shared, evidence, proof)) {
        shared.set(entry.sha256, await readOutput(remote, entry, [committedLocation(remote, proof)], evidence, fetch));
      }
      verified.add(entry.sha256);
    }
  } catch (error) {
    report.unchecked = manifest.outputs.filter(entry => !verified.has(entry.sha256)).map(entry => entry.path);
    failure(report, error);
  }
  delete report.expected;
  if (fetch) report.destination = path.resolve(fetch.cwd, fetch.destination);
  else report.current = "recoverable";
  report.unchecked = fetch ? manifest.outputs.filter(entry => !verified.has(entry.sha256)).map(entry => entry.path) : [];
  report.checkedAt = new Date().toISOString();
  return report;
}

export function pinnedPackage(remote: PublicationRemote, cwd: string, caseDir: string, pkgRef: string) {
  const root = resolveWorkdirsRoot(remote.config, cwd);
  assertNotFrozenLegacy([root, caseDir], cwd);
  if (!remote.config.hostId || path.relative(root, path.dirname(path.dirname(caseDir))) !== "") {
    throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_ROOT_REQUIRED", "Select a Case under the configured workdirs root and set hostId.");
  }
  const inspection = RecordInspection.forUse(remote.config.hostId);
  const record = inspection.inspect(caseDir, pkgRef);
  const records = inspection.records;
  for (const { record: item, pinned } of inspection.packages) {
    if (!pinned) {
      throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_NOT_PINNED", "Run pkg verify with the required onboarding checks before Push.", { pkgId: item.pkgId });
    }
  }
  inspection.assertStable();
  return { record, records };
}

/** Validate exact edges, not just Package IDs. A terminal Verify may never become a parent. */
export function dependencyEvidence(inputs: Publication["inputs"], reports: ReadonlyMap<string, PublicationReport>,
  expected?: Publication, requireRecoverable = false) {
  const dependencies = new Map<string, Readback>();
  for (const input of inputs) {
    const parent = reports.get(input.recordId);
    if (!parent?.commit || parent.hostId !== input.hostId || parent.pkgId !== input.pkgId ||
        parent.role === "verify" || parent.history !== "published" ||
        (requireRecoverable && parent.current !== "recoverable") ||
        (input.path !== undefined && !parent.outputs?.some(output =>
          output.path === input.path || output.path.startsWith(`${input.path}/`)))) conflict();
    dependencies.set(input.recordId, parent.commit);
  }
  if (expected) {
    const historical = expected.dependencies ?? [];
    if (historical.length !== dependencies.size || new Set(historical.map(item => item.recordId)).size !== dependencies.size) conflict();
    for (const { recordId, commit } of historical) {
      const now = dependencies.get(recordId);
      if (!now || now.bucket !== commit.bucket || now.key !== commit.key || now.size !== commit.size || now.sha256 !== commit.sha256) conflict();
    }
  }
  return Array.from(dependencies, ([recordId, commit]) => ({ recordId, commit }));
}

export interface PendingPublication {
  ref: ExactRecord;
  record: VerifiedRecord;
  report: PublicationReport;
  previous: Publication | undefined;
}

/** Probe downstream references first: an upstream commit known by digest must never be invented anew. */
export async function preparePublication(remote: PublicationRemote, record: VerifiedRecord): Promise<PendingPublication> {
  if (!remote.writer) throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_WRITER_REQUIRED", "Push requires an explicit publishing configuration.");
  const ref = { hostId: record.manifest.origin.hostId, recordId: record.recordId, pkgId: record.pkgId };
  const report = reportFor(remote, ref);
  report.inputs = record.manifest.inputs;
  report.role = record.role;
  try {
    const previous = (await locateCommit(remote, ref, report))?.commit;
    if (previous && jcsStringify(previous.inputs) !== jcsStringify(record.manifest.inputs)) conflict();
    return { ref, record, report, previous };
  } catch (error) { failure(report, error); }
}

/** Commit exactly one pinned record after the same target's upstream readbacks. */
export async function publishRecord(remote: PublicationRemote, cwd: string, pending: PendingPublication,
  reports: ReadonlyMap<string, PublicationReport>, shared: Map<string, Readback>, checkpoint: (report: PublicationReport) => void) {
  const { record, report, ref, previous } = pending;
  const blobs = new Map<string, Readback>();
  try {
    const dependencies = dependencyEvidence(record.manifest.inputs, reports, previous, true);
    const { manifest, recovery, archive, proofs } = await recoverArchive(remote, ref, report, previous, record);
    for (const entry of manifest.outputs) {
      if (blobs.has(entry.sha256)) continue;
      const evidence: TransferEvidence = { ...entry, state: "checking" };
      report.transfers.push(evidence);
      const committed = proofs.get(entry.sha256);
      const proof = reuseReadback(shared, evidence, committed) ??
        await publishOutput(remote, cwd, record, entry, evidence, committed);
      shared.set(entry.sha256, proof);
      blobs.set(entry.sha256, proof);
    }
    report.unchecked = [];
    if (!previous) {
      const { bucket, prefix } = remote.target;
      const candidate: Publication = { version: 1, ...ref, target: { bucket, prefix }, inputs: recovery.inputs,
        ...(dependencies.length ? { dependencies } : {}), archive, blobs: Array.from(blobs.values()), publishedAt: new Date().toISOString() };
      const body = jcsStringify(candidate);
      const location = recordLocations(ref.hostId, ref.recordId).commit;
      report.history = "unknown";
      report.unchecked = ["commit"];
      checkpoint(report);
      report.write = await createObject(remote.writer!, remote.env, location, body, sha256Prefixed(body));
      const confirmed = await locateCommit(remote, ref, report);
      if (!confirmed) throw new BlobSourceError(report.write === "forbidden" ? "forbidden" : "missing", "Commit not visible");
      const commit = confirmed.commit;
      dependencyEvidence(recovery.inputs, reports, commit, true);
      if (commit.archive.sha256 !== archive.sha256 || commit.archive.size !== archive.size ||
          jcsStringify(commit.inputs) !== jcsStringify(candidate.inputs) || commit.blobs.length !== blobs.size ||
          new Set(commit.blobs.map(item => item.sha256)).size !== blobs.size || commit.blobs.some(item => {
            const observed = blobs.get(item.sha256);
            return !observed || observed.size !== item.size || observed.bucket !== item.bucket || observed.key !== item.key;
          })) conflict();
    }
    delete report.expected;
    report.unchecked = [];
    report.current = "recoverable";
    report.checkedAt = new Date().toISOString();
    return report;
  } catch (error) {
    if (report.outputs) report.unchecked = report.write ? ["commit"] : report.outputs.filter(entry => !blobs.has(entry.sha256)).map(entry => entry.path);
    failure(report, error);
  }
}
