import { z } from "zod";
import { Sha256PrefixedSchema } from "./package.ts";

export const DoctorFindingSchema = z.object({
  code: z.enum([
    "UNSAFE_ENTRY", "INVALID_MANIFEST", "MANIFEST_HASH_MISMATCH", "STORE_NAME_MISMATCH",
    "SPEC_MISMATCH", "TREE_FILE_MISMATCH", "TREE_FILE_MISSING", "TREE_FILE_UNEXPECTED",
    "SELF_CHECK_MISMATCH", "CLOSURE_PARENT_MISSING", "CLOSURE_PARENT_MISMATCH",
    "CLOSURE_INPUT_PATH_MISSING", "CLOSURE_VERIFY_INPUT", "CLOSURE_CYCLE", "DUPLICATE_PACKAGE",
    "SOURCE_DEHYDRATED", "LEFTOVER_STAGING", "ACTIVE_DRAFT", "LINEAGE_TOO_DEEP",
    "INVALID_LINK_RECORD", "LINK_MISSING", "LINK_NOT_DIRECTORY_LINK", "LINK_TARGET_UNREACHABLE",
    "LINK_TARGET_PKG_ID_MISMATCH", "LINK_TARGET_PATH_MISMATCH", "LINK_TARGET_ROLE_MISMATCH",
    "BUNDLE_PRUNED", "BUNDLE_HASH_MISMATCH",
  ]),
  severity: z.enum(["blocker", "advisory", "info"]),
  path: z.string().min(1),
  message: z.string().min(1),
  pkgId: Sha256PrefixedSchema.optional(),
  slot: z.string().min(1).optional(),
  expected: z.union([z.string(), z.number(), z.null()]).optional(),
  actual: z.union([z.string(), z.number(), z.null()]).optional(),
}).strict();
export type DoctorFinding = z.infer<typeof DoctorFindingSchema>;

export const DoctorReportSchema = z.object({
  scope: z.enum(["case", "project"]),
  scopeDir: z.string().min(1),
  readOnly: z.literal(true),
  findings: z.array(DoctorFindingSchema),
}).strict();
export type DoctorReport = z.infer<typeof DoctorReportSchema>;
