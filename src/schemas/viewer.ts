import { z } from "zod";
import { SlotConsistencyFindingSchema } from "../core/slot-consistency.ts";
import { DeliveryDispatchSchema, DeliveryDoNotSendSchema, SlotDivergenceOverrideSchema, SlotSlugSchema, SlotYamlSchema, TimelineEntrySchema } from "./delivery.ts";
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
export const ViewerProjectsSchema = z.object({ projects: z.array(z.string()) }).strict();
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
  doNotSend: z.object({
    markedAt: DeliveryDoNotSendSchema.shape.marked_at,
    reason: DeliveryDoNotSendSchema.shape.reason,
  }).strict().nullable(),
  chapterLines: z.array(z.number().int().positive()),
}).strict();

const ViewerSlotMemberSchema = z.object({
  name: z.string().min(1),
  pkgId: Sha256PrefixedSchema,
  title: z.string().min(1).nullable(),
  role: PackageRoleSchema.nullable(),
  dispatchedDeliveries: z.array(z.object({
    folder: FolderSchema,
    title: z.string().min(1),
    dispatchCount: z.number().int().positive(),
  }).strict()),
}).strict();

const ViewerSlotSchema = SlotYamlSchema.omit({ schema: true, pkg_relpath: true, divergence_override: true }).extend({
  outPath: ViewerPathSchema,
  linkHealthy: z.boolean(),
  targetTitle: z.string().min(1).nullable(),
  targetRole: PackageRoleSchema.nullable(),
  targetCase: FolderSchema.nullable(),
  members: z.array(ViewerSlotMemberSchema),
  consistencyIssues: z.array(SlotConsistencyFindingSchema),
  divergenceOverride: SlotDivergenceOverrideSchema.nullable(),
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

const SlotFocusSchema = z.string().refine((focus) =>
  focus.startsWith("slot:") && SlotSlugSchema.safeParse(focus.slice("slot:".length)).success);
const DeliveryFocusSchema = z.string().refine((focus) =>
  focus.startsWith("delivery:") && FolderSchema.safeParse(focus.slice("delivery:".length)).success);
export const StarMapQuerySchema = z.object({
  focus: z.union([FolderSchema, SlotFocusSchema, DeliveryFocusSchema, z.literal("")]).optional(),
}).strict();
export const StarMapSchema = z.object({
  focus: z.union([FolderSchema, SlotFocusSchema]).nullable(),
  focusedSlot: ViewerSlotSchema.optional(),
  nodes: z.array(ViewerNodeSchema),
  edges: z.array(ViewerEdgeSchema),
}).strict();
export type ViewerStarMap = z.infer<typeof StarMapSchema>;

export const ViewerArtifactQuerySchema = z.object({ path: ViewerPathSchema }).strict();
export const ViewerGeoPackageQuerySchema = ViewerArtifactQuerySchema.extend({
  layer: z.string().min(1).max(1024).optional(),
}).strict();

export const ViewerArtifactSchema = z.object({
  path: ViewerPathSchema,
  rawUrl: z.string().regex(/^\/(?!\/)[^\\\x00-\x20]*$/).optional(),
  size: z.number().int().nonnegative().safe(),
  sha256: Sha256PrefixedSchema.optional(),
  tier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  format: z.enum(["html", "pdf", "image", "text", "csv", "tsv", "parquet", "gpkg", "kml", "metadata"]),
  mimeType: z.string(),
  refusal: z.object({
    code: z.enum(["SIZE_LIMIT", "METADATA_ONLY"]),
    message: z.string(),
    limit: z.number().int().positive().optional(),
  }).strict().optional(),
}).strict();
export type ViewerArtifact = z.infer<typeof ViewerArtifactSchema>;

export type ViewerJsonValue = string | number | boolean | null | ViewerJsonValue[] | { [key: string]: ViewerJsonValue };
const ViewerJsonValueSchema: z.ZodType<ViewerJsonValue> = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(),
  z.array(ViewerJsonValueSchema), z.record(ViewerJsonValueSchema),
]));

const PositionSchema = z.array(z.number().finite()).min(2).max(3);
const LineSchema = z.array(PositionSchema);
const PolygonSchema = z.array(LineSchema);
const SimpleGeometrySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("Point"), coordinates: PositionSchema }).strict(),
  z.object({ type: z.literal("MultiPoint"), coordinates: LineSchema }).strict(),
  z.object({ type: z.literal("LineString"), coordinates: LineSchema }).strict(),
  z.object({ type: z.literal("MultiLineString"), coordinates: PolygonSchema }).strict(),
  z.object({ type: z.literal("Polygon"), coordinates: PolygonSchema }).strict(),
  z.object({ type: z.literal("MultiPolygon"), coordinates: z.array(PolygonSchema) }).strict(),
]);
export type ViewerGeometry = z.infer<typeof SimpleGeometrySchema> | {
  type: "GeometryCollection";
  geometries: ViewerGeometry[];
};
const GeometrySchema: z.ZodType<ViewerGeometry> = z.lazy(() => z.union([
  SimpleGeometrySchema,
  z.object({ type: z.literal("GeometryCollection"), geometries: z.array(GeometrySchema) }).strict(),
]));
export const ViewerGeoPackageSchema = z.object({
  layers: z.array(z.object({ name: z.string(), srsId: z.number().int() }).strict()),
  layer: z.string().nullable(),
  featureCollection: z.object({
    type: z.literal("FeatureCollection"),
    features: z.array(z.object({
      type: z.literal("Feature"),
      geometry: GeometrySchema.nullable(),
      properties: z.record(ViewerJsonValueSchema),
    }).strict()).max(5000),
  }).strict(),
  truncated: z.boolean(),
}).strict();
export type ViewerGeoPackage = z.infer<typeof ViewerGeoPackageSchema>;

const ViewerParquetMetadataEntrySchema = z.object({
  key: z.string(),
  value: z.string().nullable(),
  formatted: z.string().optional(),
}).strict();
export type ViewerParquetMetadataEntry = z.infer<typeof ViewerParquetMetadataEntrySchema>;

export interface ViewerParquetField {
  name: string;
  type: string | null;
  children: ViewerParquetField[];
}
const ParquetFieldSchema: z.ZodType<ViewerParquetField> = z.lazy(() => z.object({
  name: z.string(),
  type: z.string().nullable(),
  children: z.array(ParquetFieldSchema),
}).strict());

export interface ViewerArrowField {
  name: string;
  type: string;
  nullable: boolean;
  children: ViewerArrowField[];
}
const ArrowFieldSchema: z.ZodType<ViewerArrowField> = z.lazy(() => z.object({
  name: z.string(),
  type: z.string(),
  nullable: z.boolean(),
  children: z.array(ArrowFieldSchema),
}).strict());

export const ViewerParquetSchema = z.object({
  rowCount: z.string().regex(/^(0|[1-9]\d*)$/),
  schema: z.array(ParquetFieldSchema),
  arrowSchema: z.object({
    encoded: z.string(),
    fields: z.array(ArrowFieldSchema),
    metadata: z.array(ViewerParquetMetadataEntrySchema),
  }).strict().nullable(),
  fileMetadata: z.array(ViewerParquetMetadataEntrySchema),
  rows: z.array(z.record(ViewerJsonValueSchema)).max(100),
}).strict();
export type ViewerParquet = z.infer<typeof ViewerParquetSchema>;

export const ViewerTiandituStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available") }).strict(),
  z.object({ status: z.literal("unconfigured"), reason: z.literal("missing-key") }).strict(),
  z.object({ status: z.literal("unavailable"), reason: z.enum(["rejected", "network"]) }).strict(),
]);
export type ViewerTiandituStatus = z.infer<typeof ViewerTiandituStatusSchema>;
