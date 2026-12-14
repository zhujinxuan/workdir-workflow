import { z } from "zod";
import { BlobWorkObservationSchema } from "./blob-work.ts";
import { PackageRoleSchema, Sha256PrefixedSchema } from "./package.ts";

const CountSchema = z.number().int().nonnegative();
const NonEmptyStringSchema = z.string().min(1);

export const BlobMirrorDescriptorSchema = z.object({
  kind: z.enum(["rustfs", "hdd"]),
  id: NonEmptyStringSchema,
  label: NonEmptyStringSchema,
  online: z.boolean(),
  mirrorRoot: NonEmptyStringSchema.optional(),
  mountRoot: NonEmptyStringSchema.optional(),
  keepPath: NonEmptyStringSchema.optional(),
  osVolumeUuid: NonEmptyStringSchema.optional(),
}).strict();

export const MirrorSyncSummarySchema = z.object({
  onlineMirrorCount: CountSchema,
  onlineMirrors: z.array(NonEmptyStringSchema),
  copiedCount: CountSchema,
  skippedCount: CountSchema,
  bytesCopied: CountSchema,
  advisories: z.array(NonEmptyStringSchema),
}).strict();

const DehydratedPackageSummarySchema = z.object({
  pkgId: Sha256PrefixedSchema,
  dirName: NonEmptyStringSchema,
  pkgDir: NonEmptyStringSchema,
  caseDir: NonEmptyStringSchema,
  missingFiles: z.array(NonEmptyStringSchema),
}).strict();

export const BlobStatusResultSchema = z.object({
  workdirsRoot: NonEmptyStringSchema,
  localBlobCount: CountSchema,
  localBytes: CountSchema,
  budgetBytes: CountSchema,
  overBudget: z.boolean(),
  utilizationPercent: z.number().finite().nonnegative(),
  configuredMirrorCount: CountSchema,
  onlineMirrorCount: z.null(),
  unsyncedBlobCount: z.null(),
  dehydratedPackageCount: CountSchema,
  dehydratedFileCount: CountSchema,
  dehydratedPackages: z.array(DehydratedPackageSummarySchema),
  mirrors: z.array(BlobMirrorDescriptorSchema.extend({ online: z.null() })),
  observedAt: z.string().datetime(),
  watermark: z.object({
    highWaterBytes: CountSchema,
    lowWaterBytes: CountSchema,
    reached: z.boolean(),
    estimate: z.object({
      protectedBytes: CountSchema,
      potentialReclaimBytes: CountSchema,
      potentialReadbackBytes: CountSchema,
      advisories: z.array(NonEmptyStringSchema),
    }).strict().nullable(),
  }).strict(),
  work: z.array(BlobWorkObservationSchema),
}).strict();

export const BlobPushResultSchema = z.object({
  scope: z.enum(["global", "project", "case"]),
  workdirsRoot: NonEmptyStringSchema,
  onlineMirrors: z.array(NonEmptyStringSchema),
  scannedBlobs: CountSchema,
  copiedBlobs: CountSchema,
  skippedBlobs: CountSchema,
  bytesCopied: CountSchema,
}).strict();

const RehydrateCountsSchema = z.object({
  pulledBlobs: CountSchema,
  linkedFiles: CountSchema,
  alreadyHydrated: CountSchema,
}).strict();

const RehydratePackageResultSchema = RehydrateCountsSchema.extend({
  pkgId: Sha256PrefixedSchema,
  dirName: NonEmptyStringSchema,
  pkgDir: NonEmptyStringSchema,
  role: PackageRoleSchema,
});

export const BlobPullResultSchema = RehydrateCountsSchema.extend({
  scope: z.enum(["case", "package"]),
  workdirsRoot: NonEmptyStringSchema,
  packages: z.array(RehydratePackageResultSchema),
});

export const BlobPruneResultSchema = z.object({
  status: z.enum(["within-budget", "below-high-water", "pruned", "partial"]),
  workdirsRoot: NonEmptyStringSchema,
  caseDir: NonEmptyStringSchema.optional(),
  budgetBytes: CountSchema,
  initialBytes: CountSchema,
  remainingBytes: CountSchema,
  overBudgetBytes: CountSchema,
  evictedBlobs: CountSchema,
  evictedBytes: CountSchema,
  unlinkedHardlinks: CountSchema,
  blockedUnmirroredCount: CountSchema,
  protectedBlobCount: CountSchema,
  protectedBytes: CountSchema,
  activeBlobCount: CountSchema,
  activeBytes: CountSchema,
  dehydratedPackages: z.array(NonEmptyStringSchema),
  advisories: z.array(NonEmptyStringSchema),
}).strict();

export const BlobPruneWorkResultSchema = BlobPruneResultSchema.extend({ checkedAt: z.string().datetime() });

export const BlobPrunePlanSchema = z.object({
  workdirsRoot: NonEmptyStringSchema,
  caseDir: NonEmptyStringSchema.optional(),
  plannedAt: NonEmptyStringSchema,
  budgetBytes: CountSchema,
  initialBytes: CountSchema,
  overBudgetBytes: CountSchema,
  protectedBlobCount: CountSchema,
  protectedBytes: CountSchema,
  activeBlobCount: CountSchema,
  activeBytes: CountSchema,
  pendingBlobCount: CountSchema,
  pendingBytes: CountSchema,
  usageHistory: z.enum(["none", "available", "unavailable"]),
  candidates: z.array(z.object({
    sha256: Sha256PrefixedSchema,
    size: CountSchema,
    usesInLast30Days: CountSchema,
    lastUsedAt: NonEmptyStringSchema,
    lastUsedSource: z.enum(["mtime", "usage"]),
    frequencyRank: z.number().min(1),
    recencyRank: z.number().min(1),
    score: z.number().min(2),
  }).strict()),
  candidateBytes: CountSchema,
  potentialReclaimBytes: CountSchema,
  potentialReadbackBytes: CountSchema,
  advisories: z.array(NonEmptyStringSchema),
}).strict();

export type BlobPrunePlan = z.infer<typeof BlobPrunePlanSchema>;
