import { z } from "zod";
import { SlotSlugSchema } from "./delivery.ts";
import { PackageSlugSchema, Sha256PrefixedSchema, TreeEntrySchema } from "./package.ts";

export const BundleMemberNameSchema = SlotSlugSchema.refine(
  name => !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(name),
  "Expected a portable member name, not a Windows device name",
);

export const BundleManifestSchema = z.object({
  schema: z.literal("workdir-baseline-bundle/v5"),
  created_at: z.string().datetime({ offset: true }),
  mode: z.enum(["manifest", "copy"]),
  members: z.array(z.object({
    name: BundleMemberNameSchema,
    pkg_id: Sha256PrefixedSchema,
    role: z.enum(["build", "source"]),
    title: z.string().min(1),
    origin_case: z.string().min(1),
    slug: PackageSlugSchema,
    outputs: z.array(TreeEntrySchema.extend({ spatial: z.literal(true).optional() })),
  }).strict()).min(1).refine(
    members => new Set(members.map(member => member.name)).size === members.length,
    "Expected unique bundle member names",
  ),
}).strict();
