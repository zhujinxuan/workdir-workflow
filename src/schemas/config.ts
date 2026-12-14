import { z } from "zod";
import { BlobRemoteConfigSchema } from "./blob-remote.ts";

export const DEFAULT_BLOB_CACHE_BUDGET_BYTES = 10 * 1024 * 1024 * 1024;

export const MirrorMarkerSchema = z
  .object({
    schema: z.literal("wpkg-mirror/v5").optional(),
    mirror_uuid: z.string().min(1),
    label: z.string().min(1).optional(),
  })
  .strict();

export type MirrorMarker = z.infer<typeof MirrorMarkerSchema>;

export const RemovableHddMirrorSchema = z
  .object({
    mirror_uuid: z.string().min(1),
    label: z.string().min(1).optional(),
  })
  .strict();

export type RemovableHddMirror = z.infer<typeof RemovableHddMirrorSchema>;

export const MirrorConfigSchema = z
  .object({
    rustfsRoot: z.string().min(1).optional(),
    rustfsKeepPath: z.string().min(1).optional(),
    removableHdds: z.array(RemovableHddMirrorSchema).optional(),
  })
  .strict();

export type MirrorConfig = z.infer<typeof MirrorConfigSchema>;

export const BlobCacheConfigSchema = z
  .object({
    budgetBytes: z.number().int().positive().safe().optional(),
    lowWaterBytes: z.number().int().nonnegative().safe().optional(),
  })
  .strict()
  .refine(
    ({ budgetBytes, lowWaterBytes }) => lowWaterBytes === undefined || lowWaterBytes < (budgetBytes ?? DEFAULT_BLOB_CACHE_BUDGET_BYTES),
    { path: ["lowWaterBytes"], message: "Low water must be below blobCache.budgetBytes" },
  );

export type BlobCacheConfig = z.infer<typeof BlobCacheConfigSchema>;

export const WpkgConfigSchema = z
  .object({
    defaultRoot: z.string().min(1),
    repos: z.record(z.string().min(1), z.string().min(1)).optional(),
    blobCache: BlobCacheConfigSchema.optional(),
    mirrors: MirrorConfigSchema.optional(),
    blobRemote: BlobRemoteConfigSchema.optional(),
  })
  .strict();

export type WpkgConfig = z.infer<typeof WpkgConfigSchema>;
