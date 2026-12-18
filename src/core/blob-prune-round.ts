import path from "node:path";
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

export function retirementIndex(progress: z.infer<typeof PruneRoundProgress>) {
  return progress.status === "checking" ? progress.cursor - 1 : progress.cursor;
}

// A unique name per candidate avoids NTFS creation-time tunneling.
export function pruneRetirementPath(cacheRoot: string, taskId: string, index: number) {
  return path.join(cacheRoot, `.prune-${taskId}-${index}.retiring`);
}

export function pruneFileIdentity(stat: { dev: bigint; ino: bigint; birthtimeNs: bigint }): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}
