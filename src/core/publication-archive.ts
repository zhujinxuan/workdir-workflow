import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { HostIdSchema } from "../schemas/config.ts";
import { PackageManifestSchema, Sha256PrefixedSchema, type TreeEntry } from "../schemas/package.ts";
import { isLocalBlobPath } from "./blob-local.ts";
import { BlobSourceError } from "./blob-read.ts";
import { computePackageHashesAndId, sha256Prefixed } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { recoveryReadmeBody, RecoveryManifestSchema } from "./record-evidence.ts";
import type { VerifiedRecord } from "./records.ts";

export const ExactRecordSchema = z.object({ hostId: HostIdSchema, pkgId: Sha256PrefixedSchema, recordId: Sha256PrefixedSchema }).strict();
export type ExactRecord = z.infer<typeof ExactRecordSchema>;
export const ReadbackSchema = z.object({
  bucket: z.string().min(1), key: z.string().min(1), sha256: Sha256PrefixedSchema,
  size: z.number().nonnegative().int().safe(), checkedAt: z.string().datetime(),
  versionId: z.string().min(1).optional(), status: z.literal("verified"),
}).strict();
export type Readback = z.infer<typeof ReadbackSchema>;
export const PublicationSchema = ExactRecordSchema.extend({
  version: z.literal(1), target: z.object({ bucket: z.string(), prefix: z.string() }).strict(),
  inputs: RecoveryManifestSchema.shape.inputs,
  dependencies: z.array(z.object({ recordId: Sha256PrefixedSchema, commit: ReadbackSchema }).strict()).optional(),
  archive: ReadbackSchema, blobs: z.array(ReadbackSchema), publishedAt: z.string().datetime(),
});
export type Publication = z.infer<typeof PublicationSchema>;

function requireMatch(valid: boolean): asserts valid {
  if (!valid) throw new BlobSourceError("corrupt", "Recovery archive does not match the exact record");
}

function verifyEntry(entry: TreeEntry, bytes: Uint8Array) {
  requireMatch(bytes.length === entry.size && sha256Prefixed(bytes) === entry.sha256);
}

export async function packRecovery(record: VerifiedRecord) {
  const dir = path.join(record.caseDir, "store", record.dirName);
  const files: Record<string, Bun.BlobPart> = { "recovery.json": jcsStringify(record.manifest) };
  for (const entry of record.manifest.files) {
    if (entry.path.startsWith("out/")) continue;
    requireMatch(isLocalBlobPath(entry.path));
    const filename = path.join(dir, entry.path);
    const bytes = entry.path === "README.md" ? recoveryReadmeBody(filename, entry) : fs.readFileSync(filename);
    requireMatch(bytes !== undefined);
    verifyEntry(entry, bytes);
    files[entry.path] = bytes;
  }
  return Bun.zstdCompress(await new Bun.Archive(files).bytes());
}

/** Never extract server-selected names to disk. Only return files after the full inventory and both identities match. */
export async function unpackRecovery(ref: ExactRecord, bytes: Uint8Array) {
  try {
    const files = await new Bun.Archive(await Bun.zstdDecompress(bytes)).files();
    const recovery = RecoveryManifestSchema.parse(await files.get("recovery.json")!.json());
    requireMatch(sha256Prefixed(jcsStringify(recovery)) === ref.recordId && recovery.pkgId === ref.pkgId && recovery.origin.hostId === ref.hostId);
    files.delete("recovery.json");
    const outputs: TreeEntry[] = [];
    let smallCount = 0;
    let previous = "";
    for (const entry of recovery.files) {
      requireMatch(entry.path > previous && isLocalBlobPath(entry.path));
      previous = entry.path;
      if (entry.path.startsWith("out/")) {
        outputs.push({ ...entry, path: entry.path.slice(4) });
      } else {
        verifyEntry(entry, await files.get(entry.path)!.bytes());
        smallCount++;
      }
    }
    requireMatch(files.size === smallCount && files.has("spec.yaml") && outputs.length > 0);
    const manifest = PackageManifestSchema.parse(await files.get("manifest.json")!.json());
    const { identity } = manifest;
    const computed = computePackageHashesAndId(identity);
    requireMatch(manifest.pkg_id === ref.pkgId && computed.pkg_id === ref.pkgId && jcsStringify(computed.hashes) === jcsStringify(manifest.hashes));
    requireMatch(jcsStringify(manifest.outputs) === jcsStringify(outputs));
    if (identity.role === "source") {
      requireMatch(identity.source_tree !== undefined && jcsStringify(identity.source_tree) === jcsStringify(outputs) && !recovery.inputs.length);
    } else {
      requireMatch(identity.source_tree === undefined && (manifest.meta.hermeticity === "impure") === (identity.out_tree !== undefined));
      if (identity.out_tree) requireMatch(jcsStringify(identity.out_tree) === jcsStringify(outputs));
    }
    const slots = Object.keys(identity.inputs).sort();
    requireMatch(slots.length === recovery.inputs.length && recovery.inputs.every(({ slot, pkgId, path }, index) =>
      slot === slots[index] && identity.inputs[slot]?.pkg === pkgId && identity.inputs[slot]?.path === path));
    return { manifest, recovery, files };
  } catch (error) {
    if (error instanceof BlobSourceError) throw error;
    throw new BlobSourceError("corrupt", "Invalid recovery archive");
  }
}
