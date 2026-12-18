import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { TreeEntrySchema, type TreeEntry } from "../schemas/package.ts";
import { BackupDisk, diskConflict } from "./backup-disk.ts";
import { BlobSourceError } from "./blob-read.ts";
import { managedBlobLocation } from "./blob-remote.ts";
import { lookupSharedBlobRecord } from "./blob-shared.ts";
import { assertSourceCachePaths, getBlobPath } from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { sha256Hex } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { ExactRecordSchema, packRecovery, type ExactRecord, type Publication } from "./publication-archive.ts";
import { committedLocation, readOutput } from "./publication-blobs.ts";
import { readPushReceipt } from "./publication-receipts.ts";
import { readMetadata, recordLocations, type PublicationRemote } from "./publication-remote.ts";
import { listRepairEvidence, readOriginalArchive, readRepairEvidence } from "./publication-repairs.ts";
import { parsePublicationCommit, verifyArchiveBackup } from "./publication.ts";
import type { VerifiedRecord } from "./records.ts";

export const BackupRecordSchema = ExactRecordSchema.extend({
  evidence: TreeEntrySchema, archive: TreeEntrySchema, commit: TreeEntrySchema.optional(),
  receipt: TreeEntrySchema.optional(), repairs: z.array(TreeEntrySchema),
});
export type BackupRecord = z.infer<typeof BackupRecordSchema>;

export function exact({ manifest, pkgId, recordId }: VerifiedRecord): ExactRecord {
  return { hostId: manifest.origin.hostId, pkgId, recordId };
}

async function fetchOutput(remote: PublicationRemote, disk: BackupDisk, entry: TreeEntry, commit?: Publication) {
  const proof = commit?.blobs.find(item => item.sha256 === entry.sha256);
  let locations;
  if (proof) locations = [committedLocation(remote, proof)];
  else {
    const lookup = await lookupSharedBlobRecord(remote.reader, remote.env, entry);
    if ("error" in lookup) throw lookup.error;
    locations = lookup.status === "found" ? lookup.record.locations : [managedBlobLocation(remote.reader, entry)];
  }
  // The network stream must not publish through a stale mount if the drive is pulled while reading.
  const scratch = fs.realpathSync(os.tmpdir());
  assertNotFrozenLegacy([], scratch);
  const cwd = fs.mkdtempSync(path.join(scratch, "wpkg-backup-"));
  const destination = path.join(cwd, "output");
  try {
    await readOutput(remote, entry, locations, { ...entry, state: "checking" }, { destination, cwd });
    disk.putBlob(entry, destination);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}

async function publication(remote: PublicationRemote, disk: BackupDisk, ref: ExactRecord, namespace: string) {
  if (!remote.sources.includes(ref.hostId)) throw new BlobSourceError("invalid_location", "Original Host not in packageRemote.sources");
  const locations = recordLocations(ref.hostId, ref.recordId);
  const receipt = readPushReceipt(remote, ref.recordId);
  const key = `${namespace}/${locations.commit.path}`;
  let bytes;
  try { ({ bytes } = await readMetadata(remote, locations.commit)); }
  catch (error) {
    if (!(error instanceof BlobSourceError) || error.status !== "missing") throw error;
    // A known historical commit cannot become an unpublished local-only Package.
    bytes = disk.read(key, receipt?.commit);
    if (!bytes) {
      if (receipt) throw error;
      return;
    }
  }
  const commit = parsePublicationCommit(remote, ref, bytes);
  if (receipt && (receipt.hostId !== ref.hostId || receipt.pkgId !== ref.pkgId || receipt.commit.size !== bytes.length ||
      receipt.commit.sha256 !== `sha256:${sha256Hex(bytes)}`)) diskConflict(key);
  const archiveKey = `${namespace}/${locations.archive.path}`;
  const archive = disk.read(archiveKey, commit.archive) ?? (await readOriginalArchive(remote, ref, commit.archive)).bytes;
  await verifyArchiveBackup(remote, ref, commit, archive);
  return { commit, proofs: { archive: disk.put(archiveKey, archive), commit: disk.put(key, bytes),
    ...(receipt && { receipt: disk.put(`receipts/${sha256Hex(jcsStringify(receipt))}.json`, Buffer.from(jcsStringify(receipt))) }) } };
}

/** Only authenticated immutable records enter the inventory. Output addresses are never counted as bytes. */
export async function collectBackup(disk: BackupDisk, root: string, records: VerifiedRecord[], remote?: PublicationRemote) {
  const namespace = remote ? `targets/${sha256Hex(jcsStringify(remote.target))}` : "";
  const objects = new Set<string>();
  const inventory: BackupRecord[] = [];
  for (const record of records) {
    const ref = exact(record);
    const evidence = fs.readFileSync(record.evidencePath);
    const published = remote && await publication(remote, disk, ref, namespace);
    const localKey = `local/${recordLocations(ref.hostId, ref.recordId).archive.path}`;
    const proofs = published?.proofs ?? { archive: disk.put(localKey, disk.read(localKey) ?? await packRecovery(record)) };
    const repairs: TreeEntry[] = [];
    async function collectRepairs(entry: TreeEntry, archive?: ExactRecord) {
      if (!remote) return;
      for (const location of await listRepairEvidence(remote, entry, archive)) {
        const { bytes } = await readRepairEvidence(remote, entry, location, archive);
        repairs.push(disk.put(`${namespace}/${archive ? "packages" : "blobs"}/${location.path}`, bytes));
      }
    }
    if (published) await collectRepairs(proofs.archive, ref);
    for (const entry of record.manifest.files) {
      if (!entry.path.startsWith("out/") || objects.has(entry.sha256)) continue;
      await collectRepairs(entry);
      if (!disk.hasBlob(entry)) {
        let source = path.join(record.caseDir, "store", record.dirName, entry.path);
        if (!fs.existsSync(source)) {
          assertSourceCachePaths(root, new Set([entry.sha256]));
          source = getBlobPath(root, entry.sha256);
        }
        if (fs.lstatSync(source, { throwIfNoEntry: false })?.isFile()) disk.putBlob(entry, source);
        else if (remote) await fetchOutput(remote, disk, entry, published?.commit);
        else throw new WpkgError(EXIT_PRECONDITION, "BACKUP_ORIGINAL_MISSING", `No readable original for ${entry.sha256}.`, entry);
      }
      objects.add(entry.sha256);
    }
    inventory.push({ ...ref, ...proofs, repairs, evidence: disk.put(`evidence/${sha256Hex(evidence)}.json`, evidence) });
  }
  return inventory;
}
