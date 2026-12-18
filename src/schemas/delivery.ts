import { z } from "zod";
import { SlotConsistencyFindingSchema } from "../core/slot-consistency.ts";
import { Sha256PrefixedSchema } from "./package.ts";
import { DispatchBindingSchema, DispatchFactsSchema, DispatchFields, LateReportSchema, ReportLinkSchema } from "./dispatch.ts";

export const MAX_DELIVERY_FOLDER_LENGTH = 40;
export const SLOT_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]*$/;
export const MAX_SLOT_SLUG_LENGTH = 48;

export const LinkKindSchema = z.enum(["symlink", "junction"]);
export type LinkKind = z.infer<typeof LinkKindSchema>;

export const SlotSlugSchema = z
  .string()
  .min(1)
  .max(MAX_SLOT_SLUG_LENGTH)
  .regex(
    SLOT_SLUG_REGEX,
    `Expected ASCII slot slug matching ${SLOT_SLUG_REGEX.source} (<= ${MAX_SLOT_SLUG_LENGTH} chars)`,
  );
export type SlotSlug = z.infer<typeof SlotSlugSchema>;

export const DeliveryBuildSchema = z
  .object({
    pkg_id: Sha256PrefixedSchema,
    record_id: Sha256PrefixedSchema.optional(),
    relpath: z.string().min(1),
  })
  .strict();
export type DeliveryBuild = z.infer<typeof DeliveryBuildSchema>;

export const DeliveryVerificationSchema = z
  .object({
    name: z.string().min(1),
    pkg_id: Sha256PrefixedSchema,
    record_id: Sha256PrefixedSchema.optional(),
    relpath: z.string().min(1),
    attached_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type DeliveryVerification = z.infer<typeof DeliveryVerificationSchema>;

// Legacy sent_at is registration time. Never infer a sending time from it.
export const DeliveryDispatchSchema = DispatchFields.partial().extend({
    id: z.string().regex(/^d\d{2,}$/, "Expected dispatch id like d01, d02"),
    sent_at: DispatchFields.shape.sent_at,
    channel: z.string().min(1),
    recipient: z.string().min(1),
    operator: z.string().min(1),
    note: z.string().optional(),
    recorded_at: z.string().datetime({ offset: true }).optional(),
    build: DispatchBindingSchema.optional(),
    reports: z.array(ReportLinkSchema).min(1).optional(),
    bundle_file: z.string().min(1).optional(),
    bundle_sha256: Sha256PrefixedSchema.optional(),
    included_verify: z.boolean().optional(),
  })
  .strict();
export type DeliveryDispatch = z.infer<typeof DeliveryDispatchSchema>;

export const DeliveryDoNotSendSchema = z
  .object({
    marked_at: z.string().datetime({ offset: true }),
    reason: z.string().min(1),
  })
  .strict();

export const DeliveryYamlSchema = z
  .object({
    schema: z.literal("workdir-delivery/v5"),
    title: z.string().min(1).optional(),
    created_at: z.string().datetime({ offset: true }),
    build: DeliveryBuildSchema,
    verifications: z.array(DeliveryVerificationSchema),
    dispatches: z.array(DeliveryDispatchSchema.refine(dispatch => {
      const { id, recorded_at, build, reports, bundle_file, bundle_sha256, included_verify, ...facts } = dispatch;
      if (!recorded_at) return dispatch.sent_at !== null && !build && !reports &&
        !dispatch.time_basis && !dispatch.reported_at && !dispatch.event && dispatch.confirmed === undefined &&
        !dispatch.files && !dispatch.archive && !dispatch.verify && !dispatch.subject;
      return (!reports || build !== undefined) && DispatchFactsSchema.safeParse(facts).success;
    }, "Invalid or incomplete Dispatch evidence")),
    do_not_send: DeliveryDoNotSendSchema.optional(),
    late_report: LateReportSchema.optional(),
  })
  .strict()
  .refine(({ late_report, dispatches }) => {
    if (!late_report) return true;
    const first = dispatches[0];
    if (!first?.reports?.some(link => link.digest === late_report.report_digest) || first.time_basis !== "exact" || !first.sent_at) return false;
    const difference = Date.parse(first.sent_at) - Date.parse(late_report.marked_at);
    return late_report.chronology === "sent-before-cancellation" ? difference < 0 : difference > 0;
  }, { path: ["late_report"], message: "Late report must identify the first Dispatch and its verified sending order." })
  .refine(({ build, dispatches }) => dispatches.every(item => !item.build ||
    (item.build.pkgId === build.pkg_id && item.build.recordId === build.record_id)), {
    path: ["build"], message: "Dispatch evidence does not match the permanent Delivery binding.",
  })
  .refine(({ dispatches, do_not_send }) => dispatches.length === 0 || do_not_send === undefined, {
    path: ["do_not_send"],
    message: "A Delivery with Dispatch Records cannot be marked do-not-send.",
  });
export type DeliveryYaml = z.infer<typeof DeliveryYamlSchema>;

export const SlotDivergenceOverrideSchema = z.object({
  acknowledged_at: z.string().datetime({ offset: true }),
  reason: z.string().trim().min(1),
  finding_count: z.number().int().positive(),
}).strict();

export const SlotYamlSchema = z
  .object({
    schema: z.literal("workdir-current-slot/v5"),
    slot: SlotSlugSchema,
    pkg_id: Sha256PrefixedSchema,
    pkg_relpath: z.string().min(1),
    note: z.string().min(1),
    updated_at: z.string().datetime({ offset: true }),
    previous_pkg_id: Sha256PrefixedSchema.optional(),
    divergence_override: SlotDivergenceOverrideSchema.optional(),
  })
  .strict();
export type SlotYaml = z.infer<typeof SlotYamlSchema>;

export const TimelineEntrySchema = z
  .object({
    headingDate: z.string().regex(/^(?:\d{4}-\d{2}-\d{2}|\d{4}-\d{2})$/),
    title: z.string().min(1),
    bodyMarkdown: z.string(),
    deliveryRefs: z.array(z.string().min(1)),
    lineNumber: z.number().int().positive(),
  })
  .strict();
export type TimelineEntry = z.infer<typeof TimelineEntrySchema>;

export const DeliverResultSchema = z
  .object({
    projectDir: z.string().min(1),
    folderName: z.string().min(1).max(MAX_DELIVERY_FOLDER_LENGTH),
    deliveryDir: z.string().min(1),
    deliveryYamlPath: z.string().min(1),
    deliverableLink: z.string().min(1),
    linkKind: LinkKindSchema,
    usedFallback: z.boolean(),
    delivery: DeliveryYamlSchema,
  })
  .strict();
export type DeliverResult = z.infer<typeof DeliverResultSchema>;

export const AttachVerifyResultSchema = z
  .object({
    projectDir: z.string().min(1),
    folderName: z.string().min(1),
    deliveryDir: z.string().min(1),
    verificationName: z.string().min(1),
    verificationLink: z.string().min(1),
    linkKind: LinkKindSchema,
    usedFallback: z.boolean(),
    delivery: DeliveryYamlSchema,
  })
  .strict();
export type AttachVerifyResult = z.infer<typeof AttachVerifyResultSchema>;

export const DispatchResultSchema = z
  .object({
    projectDir: z.string().min(1),
    folderName: z.string().min(1),
    deliveryDir: z.string().min(1),
    dispatch: DeliveryDispatchSchema,
    delivery: DeliveryYamlSchema,
  })
  .strict();
export type DispatchResult = z.infer<typeof DispatchResultSchema>;

export const CancelDeliveryResultSchema = z
  .object({
    projectDir: z.string().min(1),
    folderName: z.string().min(1),
    deliveryDir: z.string().min(1),
    delivery: DeliveryYamlSchema.refine(
      (delivery): delivery is DeliveryYaml & { do_not_send: z.infer<typeof DeliveryDoNotSendSchema> } =>
        delivery.do_not_send !== undefined,
      { path: ["do_not_send"], message: "Expected a do-not-send record." },
    ),
  })
  .strict();
export type CancelDeliveryResult = z.infer<typeof CancelDeliveryResultSchema>;

export const PackFormatSchema = z.enum(["zip", "7z"]);
export type PackFormat = z.infer<typeof PackFormatSchema>;

export const PackDeliveryResultSchema = z
  .object({
    projectDir: z.string().min(1),
    folderName: z.string().min(1),
    deliveryDir: z.string().min(1),
    format: PackFormatSchema,
    bundleFile: z.string().min(1),
    bundleAbsPath: z.string().min(1),
    bundleSha256: Sha256PrefixedSchema,
    includedVerify: z.boolean(),
    fileCount: z.number().int().nonnegative(),
  })
  .strict();
export type PackDeliveryResult = z.infer<typeof PackDeliveryResultSchema>;

export const SlotSyncReceiptSchema = z.object({
  revision: Sha256PrefixedSchema,
  authority: z.string().min(1),
  syncedAt: z.string().datetime(),
  slots: z.array(z.object({
    slot: SlotSlugSchema, pkgId: Sha256PrefixedSchema, recordId: Sha256PrefixedSchema,
  }).strict()),
}).strict();

export const SlotSyncResultSchema = z.object({
  status: z.enum(["synced", "pending", "conflict"]),
  lastComplete: SlotSyncReceiptSchema.nullable(),
  observed: z.enum(["nas", "last-known", "unknown"]),
  reason: z.string().optional(),
}).strict();

export const SlotSetResultSchema = z
  .object({
    projectDir: z.string().min(1),
    slot: SlotSlugSchema,
    slotDir: z.string().min(1),
    slotYamlPath: z.string().min(1),
    outLink: z.string().min(1),
    linkKind: LinkKindSchema,
    usedFallback: z.boolean(),
    slotData: SlotYamlSchema,
    localEffective: z.literal(true).optional(),
    recordId: Sha256PrefixedSchema.optional(),
    sync: SlotSyncResultSchema.optional(),
    findings: z.array(SlotConsistencyFindingSchema).optional(),
  })
  .strict();
export type SlotSetResult = z.infer<typeof SlotSetResultSchema>;

export const SlotCheckResultSchema = z.object({
  projectDir: z.string().min(1),
  findings: z.array(SlotConsistencyFindingSchema),
}).strict();
export type SlotCheckResult = z.infer<typeof SlotCheckResultSchema>;

export const SlotListItemSchema = z
  .object({
    slot: SlotSlugSchema,
    slotDir: z.string().min(1),
    outLink: z.string().min(1),
    linkHealthy: z.boolean(),
    slotData: SlotYamlSchema,
  })
  .strict();
export type SlotListItem = z.infer<typeof SlotListItemSchema>;

export const SlotListResultSchema = z
  .object({
    projectDir: z.string().min(1),
    slots: z.array(SlotListItemSchema),
  })
  .strict();
export type SlotListResult = z.infer<typeof SlotListResultSchema>;

export const RetitleResultSchema = z
  .object({
    projectDir: z.string().min(1),
    targetKind: z.enum(["delivery", "package"]),
    title: z.string().min(1),
    pkgId: Sha256PrefixedSchema,
    deliveryFolder: z.string().min(1).optional(),
    updatedPaths: z.array(z.string().min(1)),
  })
  .strict();
export type RetitleResult = z.infer<typeof RetitleResultSchema>;

export const RepairLinkItemSchema = z
  .object({
    sourceType: z.enum(["delivery-build", "delivery-verify", "current-slot"]),
    sourceFile: z.string().min(1),
    linkPath: z.string().min(1),
    targetOutDir: z.string().min(1),
    pkgId: Sha256PrefixedSchema,
    action: z.enum(["unchanged", "created", "repaired"]),
    linkKind: LinkKindSchema.optional(),
    usedFallback: z.boolean().optional(),
  })
  .strict();
export type RepairLinkItem = z.infer<typeof RepairLinkItemSchema>;

export const RepairLinksResultSchema = z
  .object({
    projectDir: z.string().min(1),
    checkedCount: z.number().int().nonnegative(),
    createdCount: z.number().int().nonnegative(),
    repairedCount: z.number().int().nonnegative(),
    unchangedCount: z.number().int().nonnegative(),
    items: z.array(RepairLinkItemSchema),
  })
  .strict();
export type RepairLinksResult = z.infer<typeof RepairLinksResultSchema>;
