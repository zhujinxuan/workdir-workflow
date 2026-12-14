import { z } from "zod";
import { DeliveryDispatchSchema, SlotCheckResultSchema } from "./delivery.ts";

import { BlobMirrorDescriptorSchema } from "./blob.ts";
import { DoctorReportSchema } from "./doctor.ts";
import { EXIT_OK, WpkgErrorExitCodeSchema } from "./exit-code.ts";
import { JsonObjectSchema, JsonValueSchema, SelfCheckSchema, Sha256PrefixedSchema } from "./package.ts";

export {
  EXIT_OK,
  EXIT_DOCTOR_OR_CHECK,
  EXIT_USAGE_OR_FREEZE,
  EXIT_PRECONDITION,
  EXIT_IO_OR_CORRUPT,
  WpkgExitCodeSchema,
  type WpkgExitCode,
} from "./exit-code.ts";

const NonEmptyStringSchema = z.string().min(1);
const CountSchema = z.number().int().nonnegative();
const ValidationIssueSchema = z.object({
  code: z.nativeEnum(z.ZodIssueCode),
  path: z.array(z.union([z.string(), CountSchema])),
  message: NonEmptyStringSchema,
}).strict();
const ValidationDetailsSchema = z.object({
  issues: z.array(ValidationIssueSchema).min(1),
}).strict();
const ValidationDiagnosticsInputSchema = z.object({
  issues: z.array(ValidationIssueSchema.strip()),
});
type DetailSchemas = Readonly<Record<string, z.ZodType<unknown>>>;

const validationErrorDetails: DetailSchemas = {
  INVALID_CONFIG: ValidationDetailsSchema.extend({ configPath: NonEmptyStringSchema }),
  INVALID_DELIVERY_YAML: ValidationDetailsSchema.extend({ deliveryYamlPath: NonEmptyStringSchema }),
  INVALID_DRAFT_META: ValidationDetailsSchema.extend({ metaPath: NonEmptyStringSchema }),
  INVALID_MANIFEST_SCHEMA: ValidationDetailsSchema.extend({ manifestPath: NonEmptyStringSchema }),
  INVALID_SLOT_YAML: ValidationDetailsSchema.extend({ slotYamlPath: NonEmptyStringSchema }),
  INVALID_SPEC_SCHEMA: ValidationDetailsSchema,
};

/** Project Zod's internal issue variants (including nested Error objects) onto the CLI diagnostics contract. */
export function normalizeCliErrorDetails(code: string, details: unknown): unknown {
  if (!Object.hasOwn(validationErrorDetails, code) || typeof details !== "object" || details === null) return details;
  const parsed = ValidationDiagnosticsInputSchema.safeParse(details);
  return parsed.success ? { ...details, issues: parsed.data.issues } : details;
}

const BlobReferenceSchema = z.object({
  pkgId: Sha256PrefixedSchema,
  sha256: Sha256PrefixedSchema,
  path: NonEmptyStringSchema,
}).strict();
const SourcePathSchema = z.object({ fromPath: NonEmptyStringSchema }).strict();
const BundlePathSchema = z.object({ bundle: NonEmptyStringSchema }).strict();
const PackDestinationSchema = z.object({ dest: NonEmptyStringSchema }).strict();
const LinkExpectationSchema = z.object({ sourceFile: NonEmptyStringSchema, expectedPkgId: Sha256PrefixedSchema }).strict();
const errorDetails: DetailSchemas = {
  DOCTOR_BLOCKERS: DoctorReportSchema,
  SELF_CHECK_FAILED: SelfCheckSchema,
  BUNDLE_CHANGED: BundlePathSchema,
  BUNDLE_NOT_FOUND: BundlePathSchema,
  BUNDLE_NOT_ARCHIVE: z.object({ file: NonEmptyStringSchema }).strict(),
  BUNDLE_FACT_MISMATCH: BundlePathSchema.extend({ dispatchId: DeliveryDispatchSchema.shape.id }),
  PACK_DESTINATION_EXISTS: PackDestinationSchema,
  PACK_DESTINATION_PROTECTED: PackDestinationSchema,
  PACK_DESTINATION_RECORDED: PackDestinationSchema.extend({ dispatchId: DeliveryDispatchSchema.shape.id }),
  PACK_LINK_DRIFT: z.object({ link: NonEmptyStringSchema, target: NonEmptyStringSchema }).strict(),
  LINK_TARGET_MISSING: z.union([
    LinkExpectationSchema.extend({ targetOutDir: NonEmptyStringSchema }),
    LinkExpectationSchema.extend({ manifestPath: NonEmptyStringSchema }),
    z.object({ targetPath: NonEmptyStringSchema }).strict(),
  ]),
  LINK_TARGET_NOT_DIR: z.object({ targetPath: NonEmptyStringSchema }).strict(),
  LINK_TARGET_MISMATCH: LinkExpectationSchema.extend({
    pkgDir: NonEmptyStringSchema,
    actualPkgId: Sha256PrefixedSchema,
    claimedPkgId: Sha256PrefixedSchema,
  }),
  SLOT_RECOVERY_UNPROVEN: z.object({ slotDir: NonEmptyStringSchema }).strict(),
  SLOT_NAME_MISMATCH: z.object({ slotDir: NonEmptyStringSchema, slotYamlPath: NonEmptyStringSchema }).strict(),
  SLOT_DIVERGENCE: SlotCheckResultSchema,
  FROZEN_V1_V4_WORKTREE: z.object({
    frozenDir: NonEmptyStringSchema,
    dagFile: NonEmptyStringSchema,
    guidance: z.array(NonEmptyStringSchema).min(1),
  }).strict(),
  INVALID_PROJECT: z.object({ project: z.string() }).strict(),
  INVALID_SLUG: z.object({ slug: z.string(), maxLength: CountSchema.optional() }).strict(),
  CASE_ALREADY_EXISTS: z.object({ caseDir: NonEmptyStringSchema }).strict(),
  CASE_NOT_FOUND: z.object({ cwd: NonEmptyStringSchema }).strict(),
  INVALID_CASE_DIR: z.object({ caseDir: NonEmptyStringSchema, storeDir: NonEmptyStringSchema.optional() }).strict(),
  INGEST_STORE_PACKAGE: SourcePathSchema,
  SOURCE_NOT_FOUND: SourcePathSchema,
  SOURCE_CHANGED: SourcePathSchema,
  INVALID_SOURCE_PATH: SourcePathSchema,
  EMPTY_SOURCE_DIR: SourcePathSchema,
  INGEST_FAILED: z.object({ slug: NonEmptyStringSchema, fromAbs: NonEmptyStringSchema, caseDir: NonEmptyStringSchema }).strict(),
  TARGET_NOT_FOUND: z.object({ target: z.string(), defaultRoot: NonEmptyStringSchema }).strict(),
  INVALID_PUSH_TARGET: z.object({ target: NonEmptyStringSchema }).strict(),
  BLOB_NOT_LOCAL: BlobReferenceSchema.omit({ path: true }),
  BLOB_MATERIALIZE_ERROR: z.object({ blobPath: NonEmptyStringSchema, destPath: NonEmptyStringSchema }).strict(),
  BLOB_STORE_ERROR: z.object({ blobPath: NonEmptyStringSchema, srcFilePath: NonEmptyStringSchema }).strict(),
  CORRUPT_BLOB: z.union([
    z.object({ blobPath: NonEmptyStringSchema }).strict(),
    z.object({ blobPath: NonEmptyStringSchema, expected: Sha256PrefixedSchema, actual: Sha256PrefixedSchema }).strict(),
  ]),
  INVALID_BUDGET: z.object({ budget: z.string() }).strict(),
  MIRROR_OFFLINE: z.union([
    z.object({ mirrors: z.array(BlobMirrorDescriptorSchema) }).strict(),
    z.object({ mirrorId: NonEmptyStringSchema }).strict(),
    BlobReferenceSchema,
  ]),
  MIRROR_WRITE_ERROR: z.object({
    mirrorId: NonEmptyStringSchema,
    destPath: NonEmptyStringSchema,
    sha256: Sha256PrefixedSchema,
  }).strict(),
  CORRUPT_MIRROR_BLOB: z.union([
    z.object({
      mirrorId: NonEmptyStringSchema,
      destPath: NonEmptyStringSchema,
      expectedSha256: Sha256PrefixedSchema,
      expectedSize: CountSchema,
    }).strict(),
    BlobReferenceSchema,
  ]).optional(),
  PRUNE_UNMIRRORED_REFUSED: z.object({
    workdirsRoot: NonEmptyStringSchema,
    budgetBytes: CountSchema,
    initialBytes: CountSchema,
    remainingBytes: CountSchema,
    overBudgetBytes: CountSchema,
    blockedUnmirroredCount: CountSchema,
    protectedBlobCount: CountSchema,
    protectedBytes: CountSchema,
    activeBlobCount: CountSchema,
    activeBytes: CountSchema,
    onlineMirrors: z.array(NonEmptyStringSchema),
  }).strict(),
  PRUNE_SLOT_PROTECTION_UNPROVEN: z.object({
    workdirsRoot: NonEmptyStringSchema,
    caseDir: NonEmptyStringSchema.optional(),
    budgetBytes: CountSchema,
    slotProtectionReason: NonEmptyStringSchema,
  }).strict(),
};

export const CliErrorDetailSchema = z
  .object({
    code: NonEmptyStringSchema,
    message: NonEmptyStringSchema,
    details: JsonObjectSchema.optional(),
  })
  .strict()
  .superRefine(({ code, details }, ctx) => {
    const schema = Object.hasOwn(validationErrorDetails, code) ? validationErrorDetails[code]
      : Object.hasOwn(errorDetails, code) ? errorDetails[code] : undefined;
    if (schema === undefined) return;
    const result = schema.safeParse(details);
    if (!result.success) {
      for (const issue of result.error.issues) {
        ctx.addIssue({ ...issue, path: ["details", ...issue.path] });
      }
    }
  });

export type CliErrorDetail = z.infer<typeof CliErrorDetailSchema>;

export const CliInformationalResultSchema = z.object({ text: z.string() }).strict();

const EnvelopeSchema = z.object({
  command: NonEmptyStringSchema,
  advisories: z.array(NonEmptyStringSchema).optional(),
}).strict();

export const CliEnvelopeSchema = z.discriminatedUnion("ok", [
  EnvelopeSchema.extend({
    ok: z.literal(true),
    exitCode: z.literal(EXIT_OK),
    data: JsonValueSchema,
    error: z.never().optional(),
  }),
  EnvelopeSchema.extend({
    ok: z.literal(false),
    exitCode: WpkgErrorExitCodeSchema,
    data: z.never().optional(),
    error: CliErrorDetailSchema,
  }),
]);

export type CliEnvelope = z.infer<typeof CliEnvelopeSchema>;
