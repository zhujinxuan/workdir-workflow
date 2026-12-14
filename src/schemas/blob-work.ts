import { z } from "zod";
import { RustFsEndpointSchema } from "./blob-remote.ts";
import { Sha256PrefixedSchema } from "./package.ts";

export const BlobWorkTargetSchema = z.object({ origin: RustFsEndpointSchema, bucket: z.string().min(1), prefix: z.string() }).strict();

export const BlobWorkIntentSchema = z.object({
  kind: z.string().min(1),
  key: z.string().min(1),
  target: BlobWorkTargetSchema.nullable(),
  sha256: Sha256PrefixedSchema.nullable(),
  size: z.number().int().nonnegative().safe().nullable(),
  payload: z.unknown().optional(),
});

const StateSchema = z.enum(["pending", "running", "failed", "conflict", "uploaded_unverified", "verified", "registered", "completed"]);
export const BlobWorkTaskSchema = BlobWorkIntentSchema.extend({
  taskId: z.string().uuid(),
  state: StateSchema,
  queuedAt: z.string(),
  updatedAt: z.string(),
  attempts: z.number().int().nonnegative(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string(), checkedAt: z.string() }).nullable(),
});

export const BlobWorkObservationSchema = BlobWorkTaskSchema.omit({ key: true, payload: true }).extend({
  retryable: z.boolean(),
}).strict();
