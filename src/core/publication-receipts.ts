import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BlobWorkTargetSchema } from "../schemas/blob-work.ts";
import { EXIT_IO_OR_CORRUPT } from "../schemas/exit-code.ts";
import { expandHomePath } from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { sha256Hex } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { ExactRecordSchema, ReadbackSchema } from "./publication-archive.ts";
import type { PublicationRemote } from "./publication-remote.ts";
import { guardEvidencePath, installEvidence } from "./record-evidence.ts";

const Receipt = ExactRecordSchema.extend({ target: BlobWorkTargetSchema, publishedAt: z.string().datetime(), commit: ReadbackSchema });

function receiptPath(remote: PublicationRemote, recordId: string) {
  const key = sha256Hex(jcsStringify({ target: remote.target, recordId }));
  return path.resolve(expandHomePath(remote.config.defaultRoot), ".wpkg", "publications", `${key}.json`);
}

/** Evidence of a past commit, never permission to skip a required receiver readback. */
export function readPushReceipt(remote: PublicationRemote, recordId: string) {
  const file = receiptPath(remote, recordId);
  guardEvidencePath(file);
  if (!fs.existsSync(file)) return;
  try {
    const receipt = Receipt.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (receipt.recordId === recordId && jcsStringify(receipt.target) === jcsStringify(remote.target)) return receipt;
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
  }
  throw new WpkgError(EXIT_IO_OR_CORRUPT, "INVALID_PUSH_RECEIPT", `Invalid publication evidence at ${file}.`);
}

export function savePushReceipt(remote: PublicationRemote, receipt: z.infer<typeof Receipt>) {
  const file = receiptPath(remote, receipt.recordId);
  const existing = readPushReceipt(remote, receipt.recordId);
  if (!existing) {
    // The readback timestamp varies across successful concurrent observers. The immutable commit does not.
    try { installEvidence(file, receipt); return; }
    catch (error) {
      if (!(error instanceof WpkgError) || error.code !== "RECORD_BASELINE_CHANGED") throw error;
    }
  }
  const prior = existing ?? readPushReceipt(remote, receipt.recordId);
  if (prior?.commit.sha256 !== receipt.commit.sha256 || prior.hostId !== receipt.hostId || prior.pkgId !== receipt.pkgId) {
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "PUBLICATION_CONFLICT", `Commit differs from preserved evidence at ${file}.`);
  }
}
