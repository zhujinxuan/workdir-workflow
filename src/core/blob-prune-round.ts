import { z } from "zod";
import type { ConfirmedPruneIntent } from "../schemas/blob-work.ts";

const bytes = z.number().int().nonnegative().safe();

export const PruneRoundProgress = z.object({
  status: z.enum(["checking", "unlinking", "restoring"]),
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
  readonly checkpoint: (progress: z.infer<typeof PruneRoundProgress>, candidates?: readonly z.infer<typeof ConfirmedPruneIntent>["candidates"][number][]) => void;
  readonly readbackStillMatches: boolean;
}

export function pruneFileIdentity(stat: { dev: bigint; ino: bigint; birthtimeNs: bigint }): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}
