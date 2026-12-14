import { z } from "zod";

export const HostBlobLocationSchema = z.object({
  kind: z.literal("host"),
  host: z.string().min(1),
  root: z.string().min(1),
  path: z.string(),
}).strict();

export type HostBlobLocation = z.infer<typeof HostBlobLocationSchema>;
