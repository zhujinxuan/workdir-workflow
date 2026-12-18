import path from "node:path";
import type { StoreBlobLocation } from "../schemas/blob-remote.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import type { TreeEntry } from "../schemas/package.ts";
import { openLocalBlob } from "./blob-local.ts";
import { BlobNotVerifiedError, BlobSourceError, readBlobCandidates, withVerifiedBlobSnapshot, type BlobCandidate } from "./blob-read.ts";
import { managedBlobLocation, requestRustFsObject, resolveRustFsObject } from "./blob-remote.ts";
import { lookupSharedBlobRecord } from "./blob-shared.ts";
import { enqueueBlobBackfill } from "./blob-work.ts";
import { drainBlobWork } from "./blob-work-queue.ts";
import { withBlobWriteLock } from "./blob-write-lock.ts";
import { resolveWorkdirsRoot } from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { jcsStringify } from "./jcs.ts";
import type { Readback } from "./publication-archive.ts";
import { createObject, objectVersion, type PublicationRemote } from "./publication-remote.ts";
import { isRepairCopy, listRepairEvidence, readRepairEvidence, type RepairEvidence } from "./publication-repairs.ts";
import type { VerifiedRecord } from "./records.ts";

export interface TransferEvidence {
  path: string;
  sha256: string;
  size: number;
  location?: { bucket: string; key: string };
  taskId?: string;
  state: "checking" | "queued" | "uploaded_unverified" | "verified";
  proof?: Readback;
  repair?: RepairEvidence;
  observedVersion?: string;
}

/** A commit names a physical object, never a machine-local alias or a URL supplied by a peer. */
export function committedLocation(remote: PublicationRemote, proof: Readback) {
  const managed = managedBlobLocation(remote.reader, proof);
  const address = resolveRustFsObject(remote.reader, managed);
  if (isRepairCopy(remote, proof)) return managed;
  if (address.key === proof.key && address.bucket === proof.bucket) return { ...managed, versionId: proof.versionId };
  for (const [store, { bucket, prefix }] of Object.entries(remote.reader.stores)) {
    if (store === remote.reader.managedStore || store === "wpkg-packages" || bucket !== proof.bucket) continue;
    const base = prefix ? `${prefix}/` : "";
    if (!proof.key.startsWith(base)) continue;
    const location = { kind: "store" as const, store, path: proof.key.slice(base.length) };
    resolveRustFsObject(remote.reader, location);
    return { ...location, versionId: proof.versionId };
  }
  throw new BlobSourceError("invalid_location", "Publication does not name a configured managed or archive object");
}

type ReadLocation = StoreBlobLocation & { versionId?: string | undefined };

export async function readOutput(remote: PublicationRemote, entry: TreeEntry, locations: ReadLocation[],
  evidence: TransferEvidence, output?: { destination: string; cwd: string }, findRepairs = true) {
  let version: { versionId?: string } = {};
  const candidate = (location: StoreBlobLocation, versionId?: string): BlobCandidate => ({ location, async open() {
    version = {};
    evidence.location = resolveRustFsObject(remote.reader, location);
    const response = await requestRustFsObject(remote.reader, remote.env, location, "GET", versionId);
    if (!response.body) throw new BlobSourceError("read_error", "No output stream");
    version = objectVersion(response);
    return response.body.getReader();
  } });
  async function* candidates() {
    for (const { versionId, ...location } of locations) {
      yield candidate(location);
      if (version.versionId) evidence.observedVersion = version.versionId;
      if (versionId && version.versionId !== versionId) yield candidate(location, versionId);
    }
    // Reached only if all primary candidates failed. Never redirect a registered archive.
    if (!findRepairs || !locations.some(item => item.store === remote.reader.managedStore)) return;
    let invalid: BlobSourceError | undefined;
    for (const location of await listRepairEvidence(remote, entry)) {
      try {
        const { copy, record } = await readRepairEvidence(remote, entry, location);
        evidence.repair = record;
        yield candidate(copy);
        const id = record.replacement.versionId;
        if (id && id !== version.versionId) yield candidate(copy, id);
        delete evidence.repair;
      } catch (error) {
        if (!(error instanceof BlobSourceError)) throw error;
        invalid ??= error;
      }
    }
    if (invalid) throw invalid;
  }
  const result = await readBlobCandidates(entry, candidates(), output);
  const proof: Readback = { ...evidence.location!, ...version, sha256: entry.sha256, size: result.size, status: "verified", checkedAt: result.checkedAt };
  evidence.state = "verified";
  evidence.proof = proof;
  return proof;
}

async function registration(remote: PublicationRemote, entry: TreeEntry) {
  const lookup = await lookupSharedBlobRecord(remote.writer!, remote.env, entry);
  if ("error" in lookup) throw lookup.error;
  if (lookup.status === "absent") return;
  if (lookup.record.size !== entry.size) throw new BlobSourceError("corrupt", "Registered size conflicts with the sealed output");
  return lookup.record.locations;
}

/** A foreground Push may claim only its own digest, never drain unrelated queued transfers. */
export async function publishOutput(remote: PublicationRemote, cwd: string, record: VerifiedRecord, entry: TreeEntry,
  evidence: TransferEvidence, committed?: Readback) {
  const writer = remote.writer!;
  const managed = managedBlobLocation(writer, entry);
  const previous = committed ? committedLocation(remote, committed) : managed;
  if (previous.store !== managed.store) return readOutput(remote, entry, [previous], evidence);
  const registered = await registration(remote, entry);
  if (registered) {
    if (committed) throw new BlobSourceError("corrupt", "Registration conflicts with the managed publication binding");
    return readOutput(remote, entry, registered, evidence);
  }
  const root = resolveWorkdirsRoot(remote.config, cwd);
  const { taskId } = enqueueBlobBackfill(root, remote.config, remote.env, entry);
  evidence.taskId = taskId;
  evidence.state = "queued";
  let failure: unknown;
  const { tasks } = await drainBlobWork(root, { backfill: async (task, noteUpload) => {
    try {
      if (task.sha256 !== entry.sha256 || task.size !== entry.size || jcsStringify(task.target) !== jcsStringify(remote.target)) {
        throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_TARGET_CHANGED", "Queued transfer no longer matches this exact target and output.");
      }
      if (task.result !== null) evidence.state = "uploaded_unverified";
      try {
        return { state: "verified", result: await readOutput(remote, entry, [previous], evidence, undefined, !!committed) };
      } catch (error) {
        if (!(error instanceof BlobNotVerifiedError)) throw error;
        if (!committed && error.attempts[0]?.status === "corrupt") {
          return { state: "verified", result: await readOutput(remote, entry, [managed], evidence) };
        }
        if (!error.attempts.every(item => item.status === "missing")) throw error;
      }
      const dir = path.join(record.caseDir, "store", record.dirName, "out");
      const source: BlobCandidate = {
        location: { kind: "host", host: remote.config.hostId!, root: record.recordId, path: entry.path },
        open: () => openLocalBlob(dir, entry.path),
      };
      const result = await withVerifiedBlobSnapshot(entry, [source], staged =>
        withBlobWriteLock(writer, remote.env, entry, async () => {
          const registeredNow = await registration(remote, entry);
          if (registeredNow) {
            if (committed) throw new BlobSourceError("corrupt", "Concurrent registration conflicts with the published object");
            return readOutput(remote, entry, registeredNow, evidence);
          }
          try {
            await requestRustFsObject(writer, remote.env, managed, "HEAD");
          } catch (error) {
            if (!(error instanceof BlobSourceError) || error.status !== "missing") throw error;
            const outcome = await createObject(writer, remote.env, managed, Bun.file(staged), entry.sha256);
            if (outcome === "forbidden") throw new BlobSourceError("forbidden", "Managed write refused");
            if (outcome === "created") {
              evidence.state = "uploaded_unverified";
              noteUpload({ status: evidence.state, sha256: entry.sha256, size: entry.size, location: managed, checkedAt: new Date().toISOString() });
            }
          }
          return readOutput(remote, entry, [managed], evidence, undefined, false);
        }));
      return { state: "verified", result };
    } catch (error) {
      failure = error;
      if (error instanceof BlobNotVerifiedError && error.attempts.some(attempt => attempt.status === "corrupt")) {
        throw new WpkgError(EXIT_IO_OR_CORRUPT, "BLOB_BACKFILL_CONFLICT", "Existing bytes conflict with the sealed digest.");
      }
      throw error;
    }
  } }, taskId);
  if (failure) throw failure;
  if (tasks[0]?.state !== "verified" || !evidence.proof) {
    throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_TRANSFER_PENDING", "No verified transfer; retry the selected Push.");
  }
  return evidence.proof;
}
