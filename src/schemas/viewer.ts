import { z } from "zod";
import { DeliveryDispatchSchema, SlotYamlSchema, TimelineEntrySchema } from "./delivery.ts";
import { HermeticitySchema, InputSlotSchema, PackageRoleSchema, Sha256PrefixedSchema, TreeEntrySchema } from "./package.ts";

// Use project-relative POSIX paths over HTTP even on Windows. Reject Windows aliases, ADS and device names.
const UNSAFE_SEGMENT = /[<>:"\\|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])[ ]*(?:\.|$)/i;
const isSafeSegment = (segment: string) => segment.length > 0 && !UNSAFE_SEGMENT.test(segment);
const FolderSchema = z.string().refine((folder) => !folder.includes("/") && isSafeSegment(folder));
export const ViewerPathSchema = z.string().max(32767).refine(
  (raw) => raw === "." || raw.split("/").every(isSafeSegment),
  "Expected a confined project-relative POSIX path",
);

export const ViewerSessionSchema = z.object({ url: z.string().url() }).strict();
export const ViewerHandoffRequestSchema = z.object({ path: ViewerPathSchema }).strict();
export const ViewerHandoffSchema = z.object({ launched: z.literal(true) }).strict();
export const ViewerErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }).strict(),
}).strict();

const ViewerDispatchSchema = DeliveryDispatchSchema.extend({
  pruned: z.boolean(),
  explorerPath: ViewerPathSchema,
}).strict();

const ViewerDeliverySchema = z.object({
  folder: FolderSchema,
  title: z.string().min(1),
  createdAt: z.string().datetime({ offset: true }),
  pkgId: Sha256PrefixedSchema,
  caseName: FolderSchema.nullable(),
  deliverablePath: ViewerPathSchema,
  dispatches: z.array(ViewerDispatchSchema),
  chapterLines: z.array(z.number().int().positive()),
}).strict();

const ViewerSlotSchema = SlotYamlSchema.omit({ schema: true, pkg_relpath: true }).extend({
  outPath: ViewerPathSchema,
  linkHealthy: z.boolean(),
}).strict();

export const TimelineSchema = z.object({
  project: z.string().min(1),
  focus: FolderSchema.nullable(),
  deliveries: z.array(ViewerDeliverySchema),
  chapters: z.array(TimelineEntrySchema),
  slots: z.array(ViewerSlotSchema),
}).strict();
export type ViewerTimeline = z.infer<typeof TimelineSchema>;

const ViewerOutputSchema = TreeEntrySchema.extend({ projectPath: ViewerPathSchema }).strict();
const VerifyPreviewSchema = z.object({
  path: ViewerPathSchema,
  size: z.number().int().nonnegative(),
  sha256: Sha256PrefixedSchema.optional(),
}).strict();
export type VerifyPreview = z.infer<typeof VerifyPreviewSchema>;

const ViewerVerificationSchema = z.object({
  pkgId: Sha256PrefixedSchema,
  name: z.string(),
  deliveryFolders: z.array(FolderSchema),
  preview: VerifyPreviewSchema.nullable(),
}).strict();
export type ViewerVerification = z.infer<typeof ViewerVerificationSchema>;

const ViewerNodeSchema = z.object({
  pkgId: Sha256PrefixedSchema,
  role: PackageRoleSchema,
  title: z.string().min(1),
  slug: z.string().min(1),
  caseName: FolderSchema,
  cases: z.array(FolderSchema),
  packagePath: ViewerPathSchema,
  specPath: ViewerPathSchema.nullable(),
  manifestPath: ViewerPathSchema,
  readmePath: ViewerPathSchema.nullable(),
  inputs: z.record(InputSlotSchema),
  outputs: z.array(ViewerOutputSchema),
  depth: z.number().int().nonnegative(),
  deep: z.boolean(),
  hermeticity: HermeticitySchema,
  dehydrated: z.boolean(),
  deliveryFolders: z.array(FolderSchema),
  trialPkgIds: z.array(Sha256PrefixedSchema),
  foldedTrialCount: z.number().int().nonnegative(),
  verifications: z.array(ViewerVerificationSchema),
}).strict();
export type ViewerNode = z.infer<typeof ViewerNodeSchema>;

const ViewerEdgeSchema = z.discriminatedUnion("kind", [
  z.object({ from: Sha256PrefixedSchema, to: Sha256PrefixedSchema, kind: z.literal("input"), slot: z.string() }).strict(),
  z.object({ from: Sha256PrefixedSchema, to: Sha256PrefixedSchema, kind: z.literal("revised_from") }).strict(),
]);
export type ViewerEdge = z.infer<typeof ViewerEdgeSchema>;

export const StarMapQuerySchema = z.object({ focus: z.union([FolderSchema, z.literal("")]).optional() }).strict();
export const StarMapSchema = z.object({
  focus: FolderSchema.nullable(),
  nodes: z.array(ViewerNodeSchema),
  edges: z.array(ViewerEdgeSchema),
}).strict();
export type ViewerStarMap = z.infer<typeof StarMapSchema>;
