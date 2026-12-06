import { z } from "zod";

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
const errorDetails: DetailSchemas = {
  DOCTOR_BLOCKERS: DoctorReportSchema,
  SELF_CHECK_FAILED: SelfCheckSchema,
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
    blockedUnmirroredCount: CountSchema,
    onlineMirrors: z.array(NonEmptyStringSchema),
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
