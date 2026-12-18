import { z } from "zod";
import { HostBlobLocationSchema } from "./blob-host.ts";
import { VolumeBindingSchema, VolumeBlobLocationSchema } from "./blob-volume.ts";

const StoreIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, "Expected a RustFS store id");
const EnvNameSchema = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, "Expected an environment variable name");

const BucketSchema = z.string().regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/, "Expected a RustFS bucket name");

// S3 keys use literal slash-separated segments, not URL-decoded paths.
const ObjectPathSchema = z.string().refine(value =>
  value.isWellFormed() && !/[\\\x00-\x1f\x7f]/.test(value) && !/^[a-zA-Z]:/.test(value) &&
  value.split("/").every(part => part !== "" && part !== "." && part !== ".."),
  "Expected an exact relative object path without empty or traversal segments",
);

export const StoreBlobLocationSchema = z.object({
  kind: z.literal("store"),
  store: StoreIdSchema,
  path: ObjectPathSchema.refine(value => !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value), "Expected a relative object path, not a URL"),
}).strict();

export type StoreBlobLocation = z.infer<typeof StoreBlobLocationSchema>;

export const RustFsEndpointSchema = z.string().url().refine(value => {
  const url = URL.parse(value);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:") &&
    url.pathname === "/" && !url.username && !url.password && !/[?#\\]/.test(value);
}, "Expected an HTTP(S) origin, without credentials, path, query or fragment");

export const BLOB_SOURCE_ORDER = ["cache", "locations", "mirrors", "shared", "managed"] as const;
export type BlobSource = (typeof BLOB_SOURCE_ORDER)[number];

export function isRustFsBlobSource(source: BlobSource): source is "shared" | "managed" {
  return source === "shared" || source === "managed";
}

export const RustFsCredentialsSchema = z.object({
  accessKeyIdEnv: EnvNameSchema,
  secretAccessKeyEnv: EnvNameSchema,
  sessionTokenEnv: EnvNameSchema.optional(),
}).strict();

export const BlobRemoteConfigSchema = z.object({
  endpoint: RustFsEndpointSchema.optional(),
  endpointEnv: EnvNameSchema.optional(),
  region: z.string().regex(/^[a-zA-Z0-9-]+$/).default("us-east-1"),
  credentials: RustFsCredentialsSchema,
  managedStore: StoreIdSchema,
  stores: z.record(StoreIdSchema, z.object({
    bucket: BucketSchema,
    prefix: ObjectPathSchema.optional(),
  }).strict()),
  mountBinding: z.object({
    root: z.string().min(1),
    bucket: BucketSchema,
    prefix: ObjectPathSchema.optional(),
  }).strict().optional(),
  fspBackends: z.record(z.string().min(1), StoreIdSchema).optional(),
  roots: z.record(z.string().min(1), z.string().min(1)).optional(),
  locations: z.record(z.string().regex(/^[0-9a-f]{64}$/),
    z.array(z.discriminatedUnion("kind", [HostBlobLocationSchema, VolumeBlobLocationSchema]))).optional(),
  volumeBindings: z.array(VolumeBindingSchema).optional(),
  order: z.array(z.enum(BLOB_SOURCE_ORDER)).length(BLOB_SOURCE_ORDER.length)
    .refine(order => new Set(order).size === BLOB_SOURCE_ORDER.length, "List each blob source exactly once").optional(),
}).strict().refine(config => Object.hasOwn(config.stores, config.managedStore), {
  path: ["managedStore"], message: "Must name a configured RustFS store",
}).superRefine((config, ctx) => {
  if ((config.endpoint === undefined) === (config.endpointEnv === undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ["endpoint"],
      message: "Configure exactly one of endpoint (HTTP(S) origin) or endpointEnv (environment variable name)",
    });
  }
  const managed = config.stores[config.managedStore];
  if (managed === undefined) return;
  for (const [backend, storeId] of Object.entries(config.fspBackends ?? {})) {
    const store = Object.hasOwn(config.stores, storeId) ? config.stores[storeId] : undefined;
    const managedPrefix = managed.prefix;
    const archivePrefix = store?.prefix;
    const overlapsManaged = store?.bucket === managed.bucket &&
      (managedPrefix === undefined || archivePrefix === undefined || managedPrefix === archivePrefix ||
        managedPrefix.startsWith(`${archivePrefix}/`) || archivePrefix.startsWith(`${managedPrefix}/`));
    if (store === undefined || overlapsManaged) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["fspBackends", backend],
        message: "Must name a configured RustFS archive store disjoint from the managed store",
      });
    }
  }
});

export type BlobRemoteConfig = z.infer<typeof BlobRemoteConfigSchema>;
