import { z } from "zod";
import type { StoreBlobLocation } from "../schemas/blob-remote.ts";
import { BlobSourceError } from "./blob-read.ts";
import { managedBlobLocation, resolveRustFsObject } from "./blob-remote.ts";
import { sha256Prefixed } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { ReadbackSchema, type ExactRecord, type Readback } from "./publication-archive.ts";
import { listObjects } from "./publication-objects.ts";
import { createObject, readMetadata, recordLocations, type PublicationRemote } from "./publication-remote.ts";

const RepairSchema = z.object({
  version: z.literal(1), original: ReadbackSchema,
  failure: z.object({ status: z.literal("corrupt"), checkedAt: z.string().datetime(), reason: z.string().min(1),
    versionId: z.string().min(1).optional() }).strict(),
  replacement: ReadbackSchema,
}).strict();
export type RepairEvidence = z.infer<typeof RepairSchema>;
type Expected = Pick<Readback, "sha256" | "size">;

function repairPrefix(remote: PublicationRemote, expected: Expected, archive?: ExactRecord): StoreBlobLocation {
  const hex = expected.sha256.slice(7);
  if (archive) return { kind: "store", store: "wpkg-packages", path: `${archive.hostId}/repairs/${archive.recordId.slice(7)}/${hex}/` };
  return { kind: "store", store: remote.reader.managedStore, path: `repairs/${hex.slice(0, 2)}/${hex}/` };
}

export function repairLocations(remote: PublicationRemote, expected: Expected, id: string, archive?: ExactRecord) {
  const prefix = repairPrefix(remote, expected, archive);
  return {
    evidence: { ...prefix, path: `${prefix.path}records/${id}.json` },
    copy: { ...prefix, path: `${prefix.path}copies/${id}` },
  };
}

export function isRepairCopy(remote: PublicationRemote, proof: Readback) {
  const id = proof.key.split("/").at(-1)!;
  if (!z.string().uuid().safeParse(id).success) return false;
  const address = resolveRustFsObject(remote.reader, repairLocations(remote, proof, id).copy);
  return address.bucket === proof.bucket && address.key === proof.key;
}

function invalid(): never { throw new BlobSourceError("corrupt", "Invalid repair record or target binding"); }

/** Preserve the exact evidence bytes for independent backups; a copy alone is not a repair. */
export async function readRepairEvidence(remote: PublicationRemote, expected: Expected, location: StoreBlobLocation, archive?: ExactRecord) {
  const id = location.path.split("/").at(-1)!.slice(0, -5);
  if (!z.string().uuid().safeParse(id).success) invalid();
  const { evidence, copy } = repairLocations(remote, expected, id, archive);
  if (location.store !== evidence.store || location.path !== evidence.path) invalid();
  const { bytes } = await readMetadata(remote, location);
  let record: RepairEvidence;
  try { record = RepairSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
  catch { invalid(); }
  const matches = (proof: Readback, at: StoreBlobLocation) => {
    const address = resolveRustFsObject(remote.reader, at);
    return proof.bucket === address.bucket && proof.key === address.key && proof.sha256 === expected.sha256 && proof.size === expected.size;
  };
  const original = archive ? recordLocations(archive.hostId, archive.recordId).archive : managedBlobLocation(remote.reader, expected);
  if (!matches(record.original, original) || !matches(record.replacement, copy)) invalid();
  return { location, bytes, record, copy };
}

export function listRepairEvidence(remote: PublicationRemote, expected: Expected, archive?: ExactRecord) {
  const prefix = repairPrefix(remote, expected, archive);
  return listObjects(remote, { ...prefix, path: `${prefix.path}records/` });
}

/** Read the original object, its recorded version, then any authenticated, Host-scoped alternate. */
export async function readOriginalArchive(remote: PublicationRemote, ref: ExactRecord, expected: Readback) {
  const original = recordLocations(ref.hostId, ref.recordId).archive;
  let failure: BlobSourceError | undefined;
  async function probe(location: StoreBlobLocation, versionId?: string) {
    try {
      const response = await readMetadata(remote, location, versionId);
      if (response.bytes.length !== expected.size || sha256Prefixed(response.bytes) !== expected.sha256) invalid();
      return { ...response, ...resolveRustFsObject(remote.reader, location) };
    } catch (error) {
      if (!(error instanceof BlobSourceError)) throw error;
      if (!failure || failure.status === "missing") failure = error;
    }
  }
  const direct = await probe(original) ?? (expected.versionId ? await probe(original, expected.versionId) : undefined);
  if (direct) return direct;
  for (const location of await listRepairEvidence(remote, expected, ref)) {
    const { copy, record } = await readRepairEvidence(remote, expected, location, ref);
    const alternate = await probe(copy, record.replacement.versionId);
    if (alternate) return alternate;
  }
  throw failure!;
}

export async function appendRepair(remote: PublicationRemote, location: StoreBlobLocation, record: RepairEvidence, archive?: ExactRecord) {
  const body = jcsStringify(record);
  const digest = sha256Prefixed(body);
  const outcome = await createObject(remote.writer!, remote.env, location, body, digest);
  if (outcome === "forbidden") throw new BlobSourceError("forbidden", "Repair record write refused");
  const confirmed = await readRepairEvidence(remote, record.original, location, archive);
  if (sha256Prefixed(confirmed.bytes) !== digest) invalid();
  return confirmed.record;
}
