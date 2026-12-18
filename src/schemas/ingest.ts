import { z } from "zod";
import { PackageManifestSchema, Sha256PrefixedSchema } from "./package.ts";

export const IngestResultSchema = z.object({
  status: z.enum(["ingested", "reused"]),
  pkgId: Sha256PrefixedSchema,
  dirName: z.string().min(1),
  storeDir: z.string().min(1),
  caseDir: z.string().min(1),
  workdirsRoot: z.string().min(1),
  blobCount: z.number().int().nonnegative(),
  newBlobCount: z.number().int().nonnegative(),
  manifest: PackageManifestSchema,
}).strict();
