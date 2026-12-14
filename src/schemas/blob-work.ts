import { z } from "zod";
import { RustFsEndpointSchema } from "./blob-remote.ts";
import { Sha256PrefixedSchema } from "./package.ts";

export const BlobWorkTargetSchema = z.object({ origin: RustFsEndpointSchema, bucket: z.string().min(1), prefix: z.string() }).strict();

const bytes = z.number().int().nonnegative().safe();
const Transfer = z.object({
  kind: z.enum(["backfill", "prefetch"]),
  key: Sha256PrefixedSchema,
  target: BlobWorkTargetSchema,
  sha256: Sha256PrefixedSchema,
  size: bytes.nullable(),
  payload: z.null().optional(),
}).strict();
const Prune = z.object({
  kind: z.literal("prune"),
  key: z.union([z.literal("first"), z.string().uuid()]),
  target: z.null(),
  sha256: z.null(),
  size: z.null(),
}).strict();
export const ConfirmedPruneIntent = z.object({
  rootIdentity: z.string().min(1),
  highWaterBytes: bytes.positive(),
  lowWaterBytes: bytes,
  hddIds: z.array(z.string()),
  readbackTarget: BlobWorkTargetSchema.nullable(),
  candidates: z.array(z.object({ sha256: Sha256PrefixedSchema, size: bytes, identity: z.string().min(1) }).strict()),
}).strict().refine(intent => intent.lowWaterBytes < intent.highWaterBytes);

export const BlobWorkIntentSchema = z.discriminatedUnion("kind", [
  Transfer, Prune.extend({ payload: ConfirmedPruneIntent }),
]).refine(task => task.kind === "prune" || task.key === task.sha256, { path: ["key"] });

const StateSchema = z.enum(["pending", "running", "failed", "conflict", "uploaded_unverified", "verified", "registered", "completed"]);
const Observation = z.object({
  taskId: z.string().uuid(),
  state: StateSchema,
  queuedAt: z.string(),
  updatedAt: z.string(),
  attempts: z.number().int().nonnegative(),
  result: z.unknown(),
  error: z.object({ code: z.string(), message: z.string(), checkedAt: z.string() }).strict().nullable(),
});

export const BlobWorkTaskSchema = z.discriminatedUnion("kind", [
  Transfer.merge(Observation).strict(),
  Prune.merge(Observation).extend({ payload: ConfirmedPruneIntent.nullable() }).strict(),
]).refine(task => task.kind === "prune" ? (task.state === "completed") === (task.payload === null) : task.key === task.sha256,
  { message: "Inconsistent blob work intent" });

const reporting = Observation.extend({ retryable: z.boolean() });
export const BlobWorkObservationSchema = z.discriminatedUnion("kind", [
  Transfer.omit({ key: true, payload: true }).merge(reporting).strict(),
  Prune.omit({ key: true }).merge(reporting).strict(),
]);
