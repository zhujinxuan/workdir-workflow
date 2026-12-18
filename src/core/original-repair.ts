import path from "node:path";
import type { StoreBlobLocation } from "../schemas/blob-remote.ts";
import type { TreeEntry } from "../schemas/package.ts";
import { EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { openLocalBlob } from "./blob-local.ts";
import { BlobNotVerifiedError, BlobSourceError, withVerifiedBlobSnapshot, type BlobCandidate } from "./blob-read.ts";
import { managedBlobLocation, resolveRustFsObject } from "./blob-remote.ts";
import { lookupSharedBlobRecord } from "./blob-shared.ts";
import { withBlobWriteLock } from "./blob-write-lock.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { sha256Prefixed } from "./hash.ts";
import { parsePublicationCommit, readPublishedRecord, verifyArchiveBackup } from "./publication.ts";
import type { ExactRecord, Readback } from "./publication-archive.ts";
import { committedLocation, readOutput, type TransferEvidence } from "./publication-blobs.ts";
import { readPushReceipt } from "./publication-receipts.ts";
import { createObject, readMetadata, recordLocations, type PublicationRemote } from "./publication-remote.ts";
import { appendRepair, isRepairCopy, readOriginalArchive, readRepairEvidence, repairLocations, type RepairEvidence } from "./publication-repairs.ts";

export type RepairSubject = { kind: "output"; sha256: string } | { kind: "archive" | "commit" };

function refuse(message: string): never {
  throw new WpkgError(EXIT_PRECONDITION, "REPAIR_UNPROVEN", message);
}

async function putAndVerify(remote: PublicationRemote, location: StoreBlobLocation, expected: Readback, body: BodyInit) {
  const outcome = await createObject(remote.writer!, remote.env, location, body, expected.sha256);
  if (outcome === "forbidden") throw new BlobSourceError("forbidden", "Repair write refused");
  const entry = { path: location.path, sha256: expected.sha256, size: expected.size };
  // Neither the old version nor another repair can certify this particular write, even after a lost reply.
  return readOutput(remote, entry, [location], { ...entry, state: "checking" }, undefined, false);
}

async function replace(remote: PublicationRemote, original: Readback, location: StoreBlobLocation, body: BodyInit,
  failure: RepairEvidence["failure"] | undefined, archive?: ExactRecord) {
  if (!failure) return { status: "restored", proof: await putAndVerify(remote, location, original, body) };
  const { copy, evidence } = repairLocations(remote, original, crypto.randomUUID(), archive);
  const replacement = await putAndVerify(remote, copy, original, body);
  const record = await appendRepair(remote, evidence, { version: 1, original, failure, replacement }, archive);
  return { status: "alternate", proof: replacement, record, evidence };
}

async function inspectOutput(remote: PublicationRemote, entry: TreeEntry, original: Readback) {
  const evidence: TransferEvidence = { ...entry, state: "checking" };
  try {
    const proof = await readOutput(remote, entry, [committedLocation(remote, original)], evidence);
    return { proof };
  } catch (error) {
    if (!(error instanceof BlobNotVerifiedError) || !error.attempts.every(a => a.status === "missing" || a.status === "corrupt")) throw error;
    const first = error.attempts[0]!;
    if (first.status === "missing") return {};
    return { failure: { status: "corrupt" as const, reason: first.reason, checkedAt: new Date().toISOString(),
      ...(evidence.observedVersion ? { versionId: evidence.observedVersion } : {}) } };
  }
}

async function repairOutput(remote: PublicationRemote, ref: ExactRecord, sha256: string, source: BlobCandidate) {
  const item = await readPublishedRecord(remote, ref);
  const entry = item.manifest.outputs.find(output => output.sha256 === sha256);
  if (!entry) refuse("The named digest must be an output of the exact published record.");
  let original = item.proofs.get(sha256)!;
  if (committedLocation(remote, original).store !== remote.reader.managedStore) refuse("Registered originals are read-only.");
  if (isRepairCopy(remote, original)) {
    const location = repairLocations(remote, original, original.key.split("/").at(-1)!).evidence;
    original = (await readRepairEvidence(remote, original, location)).record.original;
  }
  const before = await inspectOutput(remote, entry, original);
  if (before.proof) return { status: "already_verified", proof: before.proof };
  return withVerifiedBlobSnapshot(entry, [source], staged => withBlobWriteLock(remote.writer!, remote.env, entry, async () => {
    const registration = await lookupSharedBlobRecord(remote.writer!, remote.env, entry);
    if ("error" in registration) throw registration.error;
    if (registration.status !== "absent") refuse("Registered originals are read-only.");
    const now = await inspectOutput(remote, entry, original);
    if (now.proof) return { status: "already_verified", proof: now.proof };
    return replace(remote, original, managedBlobLocation(remote.reader, entry), Bun.file(staged), now.failure);
  }));
}

async function repairArchive(remote: PublicationRemote, ref: ExactRecord, source: BlobCandidate) {
  const locations = recordLocations(ref.hostId, ref.recordId);
  const commit = parsePublicationCommit(remote, ref, (await readMetadata(remote, locations.commit)).bytes);
  const expected = commit.archive;
  let failure: RepairEvidence["failure"] | undefined;
  try {
    const { bytes, ...address } = await readOriginalArchive(remote, ref, expected);
    return { status: "already_verified", proof: { ...expected, ...address } };
  } catch (error) {
    if (!(error instanceof BlobSourceError) || (error.status !== "missing" && error.status !== "corrupt")) throw error;
    if (error.status === "corrupt") {
      const { bytes, checkedAt, versionId } = await readMetadata(remote, locations.archive);
      const actual = sha256Prefixed(bytes);
      if (actual === expected.sha256) refuse("The archive changed during inspection; inspect the original reference again.");
      failure = { status: "corrupt", reason: `Read ${bytes.length} bytes, ${actual}`, checkedAt, ...(versionId ? { versionId } : {}) };
    }
  }
  return withVerifiedBlobSnapshot(expected, [source], async staged => {
    const bytes = await Bun.file(staged).bytes();
    await verifyArchiveBackup(remote, ref, commit, bytes);
    return replace(remote, expected, locations.archive, bytes, failure, ref);
  });
}

async function repairCommit(remote: PublicationRemote, ref: ExactRecord, source: BlobCandidate, witness?: Readback) {
  const receipt = readPushReceipt(remote, ref.recordId);
  const expected = receipt?.commit ?? witness;
  const location = recordLocations(ref.hostId, ref.recordId).commit;
  const address = resolveRustFsObject(remote.reader, location);
  if (!expected || expected.bucket !== address.bucket || expected.key !== address.key ||
      (receipt && (receipt.hostId !== ref.hostId || receipt.pkgId !== ref.pkgId)) || (witness && expected.sha256 !== witness.sha256)) {
    refuse("An original publication receipt or exact downstream commit witness is required. Do not reconstruct history from loose files.");
  }
  try {
    const { bytes, ...observation } = await readMetadata(remote, location);
    if (bytes.length !== expected.size || sha256Prefixed(bytes) !== expected.sha256) refuse("The original commit key is occupied by conflicting evidence.");
    return { status: "already_verified", proof: { ...expected, ...observation } };
  } catch (error) {
    if (!(error instanceof BlobSourceError) || error.status !== "missing") throw error;
  }
  return withVerifiedBlobSnapshot(expected, [source], async staged => {
    const bytes = await Bun.file(staged).bytes();
    parsePublicationCommit(remote, ref, bytes);
    return replace(remote, expected, location, bytes, undefined);
  });
}

/** Only the CLI's explicit --authorize branch supplies a writer and a selected original file. */
export async function repairOriginal(remote: PublicationRemote, ref: ExactRecord, subject: RepairSubject, file: string, witness?: Readback) {
  if (!remote.writer || !remote.sources.includes(ref.hostId)) refuse("Select an allowed source and authorize this exact repair.");
  assertNotFrozenLegacy([file], process.cwd());
  const source: BlobCandidate = {
    location: { kind: "host", host: remote.config.hostId!, root: path.dirname(file), path: path.basename(file) },
    open: () => openLocalBlob(path.dirname(file), path.basename(file)),
  };
  if (subject.kind === "output") return repairOutput(remote, ref, subject.sha256, source);
  if (remote.config.hostId !== ref.hostId) refuse("Only the original Host can restore a Package record from verified backup evidence.");
  return subject.kind === "archive" ? repairArchive(remote, ref, source) : repairCommit(remote, ref, source, witness);
}
