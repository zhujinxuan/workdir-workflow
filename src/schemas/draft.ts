import { z } from "zod";
import {
  JsonValueSchema,
  PackageManifestSchema,
  PackageSlugSchema,
  ResolvedRuntimeSchema,
  SelfCheckSchema,
  Sha256PrefixedSchema,
  TreeEntrySchema,
} from "./package.ts";

export const DraftHex6Schema = z
  .string()
  .regex(/^[0-9a-f]{6}$/, "Expected 6 lowercase hexadecimal characters");
export type DraftHex6 = z.infer<typeof DraftHex6Schema>;

export const DraftRoleSchema = z.enum(["build", "verify"]);
export type DraftRole = z.infer<typeof DraftRoleSchema>;

export const DraftModeSchema = z.enum(["hosted", "scripted"]);
export type DraftMode = z.infer<typeof DraftModeSchema>;

export const DraftMetaSchema = z
  .object({
    schema: z.literal("workdir-draft/v5"),
    slug: PackageSlugSchema,
    draft_id: z.string().min(1),
    draft6: DraftHex6Schema,
    revised_from: Sha256PrefixedSchema.optional(),
    created_at: z.string().datetime({ offset: true }),
  })
  .strict()
  .superRefine((val, ctx) => {
    const expectedId = `${val.slug}-${val.draft6}`;
    if (val.draft_id !== expectedId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["draft_id"],
        message: `Expected draft_id "${expectedId}", got "${val.draft_id}".`,
      });
    }
  });
export type DraftMeta = z.infer<typeof DraftMetaSchema>;

export const V5ContextInputSchema = z
  .object({
    pkg_id: Sha256PrefixedSchema,
    store_dir: z.string().min(1),
    out_dir: z.string().min(1),
    resolved_path: z.string().min(1),
  })
  .strict();
export type V5ContextInput = z.infer<typeof V5ContextInputSchema>;

export const V5ContextSchema = z
  .object({
    schema: z.literal("workdir-v5-context/v5"),
    slug: PackageSlugSchema,
    role: DraftRoleSchema,
    draft_dir: z.string().min(1),
    inputs: z.record(z.string().min(1), V5ContextInputSchema),
    params: z.record(z.string(), JsonValueSchema),
    config_dir: z.string().min(1),
    out_dir: z.string().min(1),
    work_dir: z.string().min(1),
    runtime: ResolvedRuntimeSchema,
  })
  .strict();
export type V5Context = z.infer<typeof V5ContextSchema>;

export const DraftCreateResultSchema = z
  .object({
    slug: PackageSlugSchema,
    draftId: z.string().min(1),
    draft6: DraftHex6Schema,
    role: DraftRoleSchema,
    mode: DraftModeSchema,
    caseDir: z.string().min(1),
    draftDir: z.string().min(1),
    revisedFrom: Sha256PrefixedSchema.optional(),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type DraftCreateResult = z.infer<typeof DraftCreateResultSchema>;

export const DraftListItemSchema = z
  .object({
    slug: PackageSlugSchema,
    draft_id: z.string().min(1),
    draft6: DraftHex6Schema,
    draftDir: z.string().min(1),
    role: DraftRoleSchema.optional(),
    mode: DraftModeSchema.optional(),
    revised_from: Sha256PrefixedSchema.optional(),
    created_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type DraftListItem = z.infer<typeof DraftListItemSchema>;

export const DraftListResultSchema = z
  .object({
    caseDir: z.string().min(1),
    drafts: z.array(DraftListItemSchema),
  })
  .strict();
export type DraftListResult = z.infer<typeof DraftListResultSchema>;

export const DraftDiscardResultSchema = z
  .object({
    discarded: z.literal(true),
    slug: PackageSlugSchema,
    draftId: z.string().min(1),
    draftDir: z.string().min(1),
    caseDir: z.string().min(1),
  })
  .strict();
export type DraftDiscardResult = z.infer<typeof DraftDiscardResultSchema>;

export const RunWitnessSchema = z
  .object({
    schema: z.literal("workdir-run-witness/v5"),
    draft_id: z.string().min(1),
    identity_hash: Sha256PrefixedSchema,
    input_records: z.record(z.string(), Sha256PrefixedSchema).optional(),
    repo_dirty: z.boolean(),
    outputs: z.array(TreeEntrySchema),
    recorded_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type RunWitness = z.infer<typeof RunWitnessSchema>;

export const DraftRunResultSchema = z
  .object({
    slug: PackageSlugSchema,
    draftId: z.string().min(1),
    role: DraftRoleSchema,
    mode: DraftModeSchema,
    caseDir: z.string().min(1),
    draftDir: z.string().min(1),
    outDir: z.string().min(1),
    repoDirty: z.boolean(),
    outputs: z.array(TreeEntrySchema),
    selfCheck: SelfCheckSchema.optional(),
  })
  .strict();
export type DraftRunResult = z.infer<typeof DraftRunResultSchema>;

export const SealResultSchema = z
  .object({
    status: z.enum(["sealed", "reused"]),
    pkgId: Sha256PrefixedSchema,
    dirName: z.string().min(1),
    storeDir: z.string().min(1),
    caseDir: z.string().min(1),
    draftId: z.string().min(1),
    manifest: PackageManifestSchema,
    depth: z.number().int().nonnegative(),
    witnessUsed: z.boolean().optional(),
    cacheHit: z.boolean().optional(),
    selfCheck: SelfCheckSchema.optional(),
  })
  .strict();
export type SealResult = z.infer<typeof SealResultSchema>;
