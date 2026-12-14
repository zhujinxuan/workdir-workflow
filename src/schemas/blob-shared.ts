import { z } from "zod";
import { StoreBlobLocationSchema } from "./blob-remote.ts";

export const SharedBlobRecordSchema = z.object({
  size: z.number().int().nonnegative().safe(),
  locations: z.array(StoreBlobLocationSchema).min(1),
}).strict();

export type SharedBlobRecord = z.infer<typeof SharedBlobRecordSchema>;
