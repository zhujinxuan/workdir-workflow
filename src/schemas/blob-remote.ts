import { z } from "zod";

const StoreIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, "Expected a RustFS store id");
const EnvNameSchema = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, "Expected an environment variable name");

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

const RustFsEndpointSchema = z.string().url().refine(value => {
  const url = URL.parse(value);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:") &&
    url.pathname === "/" && !url.username && !url.password && !/[?#\\]/.test(value);
}, "Expected an HTTP(S) origin, without credentials, path, query or fragment");

export const BlobRemoteConfigSchema = z.object({
  endpoint: RustFsEndpointSchema,
  region: z.string().regex(/^[a-zA-Z0-9-]+$/).default("us-east-1"),
  credentials: z.object({
    accessKeyIdEnv: EnvNameSchema,
    secretAccessKeyEnv: EnvNameSchema,
    sessionTokenEnv: EnvNameSchema.optional(),
  }).strict(),
  managedStore: StoreIdSchema,
  stores: z.record(StoreIdSchema, z.object({
    bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/, "Expected a RustFS bucket name"),
    prefix: ObjectPathSchema.optional(),
  }).strict()),
  fspBackends: z.record(z.string().min(1), StoreIdSchema).optional(),
}).strict().refine(config => Object.hasOwn(config.stores, config.managedStore), {
  path: ["managedStore"], message: "Must name a configured RustFS store",
}).superRefine((config, ctx) => {
  const managed = config.stores[config.managedStore];
  if (managed === undefined) return;
  for (const [backend, storeId] of Object.entries(config.fspBackends ?? {})) {
    const store = Object.hasOwn(config.stores, storeId) ? config.stores[storeId] : undefined;
    const a = managed.prefix;
    const b = store?.prefix;
    const overlapsManaged = store?.bucket === managed.bucket &&
      (a === undefined || b === undefined || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`));
    if (store === undefined || overlapsManaged) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["fspBackends", backend],
        message: "Must name a configured RustFS archive store disjoint from the managed store",
      });
    }
  }
});

export type BlobRemoteConfig = z.infer<typeof BlobRemoteConfigSchema>;
