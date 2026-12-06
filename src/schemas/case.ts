import { z } from "zod";
import { PackageSlugSchema } from "./package.ts";

export const CaseNewResultSchema = z.object({
  project: z.string().min(1),
  slug: PackageSlugSchema,
  caseName: z.string().min(1),
  caseDir: z.string().min(1),
  draftsDir: z.string().min(1),
  storeDir: z.string().min(1),
  title: z.string().optional(),
}).strict();
