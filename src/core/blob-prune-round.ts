import { z } from "zod";
import { BlobWorkTargetSchema } from "../schemas/blob-work.ts";
import { Sha256PrefixedSchema } from "../schemas/package.ts";

const bytes = z.number().int().nonnegative().safe();
const Candidate = z.object({ sha256: Sha256PrefixedSchema, size: bytes, identity: z.string() }).strict();
export const ConfirmedPruneIntent = z.object({
  rootIdentity: z.string(),
  highWaterBytes: bytes.positive(),
  lowWaterBytes: bytes,
  hddIds: z.array(z.string()),
  readbackTarget: BlobWorkTargetSchema.nullable(),
  candidates: z.array(Candidate),
}).strict().refine(intent => intent.lowWaterBytes < intent.highWaterBytes);

export const PruneRoundProgress = z.object({
  status: z.enum(["checking", "unlinking"]),
  checkedAt: z.string(),
  cursor: bytes,
  candidateCount: bytes,
  initialBytes: bytes,
  remainingBytes: bytes,
  evictedBlobs: bytes,
  evictedBytes: bytes,
  unlinkedHardlinks: bytes,
  blockedUnmirroredCount: bytes,
  verificationFailures: z.record(z.string()),
}).strict();

export interface ConfirmedPruneRound {
  readonly taskId: string;
  readonly intent: z.infer<typeof ConfirmedPruneIntent>;
  readonly progress: z.infer<typeof PruneRoundProgress> | null;
  readonly checkpoint: (progress: z.infer<typeof PruneRoundProgress>, candidates?: readonly z.infer<typeof Candidate>[]) => void;
  readonly readbackStillMatches: boolean;
}

export function pruneFileIdentity(stat: { dev: bigint; ino: bigint; birthtimeNs: bigint }): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}
