import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { z } from "zod";
import { WpkgError } from "../core/wpkg-error.ts";
import { EXIT_USAGE_OR_FREEZE } from "./exit-code.ts";

export const PACKAGE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]*$/;
export const MAX_PACKAGE_SLUG_LENGTH = 24;

export const Sha256PrefixedSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/, "Expected sha256:<64-lowercase-hex>");
export type Sha256Prefixed = z.infer<typeof Sha256PrefixedSchema>;

export const PackageSlugSchema = z
  .string()
  .min(1)
  .max(MAX_PACKAGE_SLUG_LENGTH)
  .regex(
    PACKAGE_SLUG_REGEX,
    `Expected ASCII slug matching ${PACKAGE_SLUG_REGEX.source} (<= ${MAX_PACKAGE_SLUG_LENGTH} chars)`,
  );
export type PackageSlug = z.infer<typeof PackageSlugSchema>;

export const PackageRoleSchema = z.enum(["source", "build", "verify"]);
export type PackageRole = z.infer<typeof PackageRoleSchema>;

export const HermeticitySchema = z.enum(["pure", "assumed-pure", "impure"]);
export type Hermeticity = z.infer<typeof HermeticitySchema>;

export type JsonPrimitive = string | number | boolean | null;
type JsonObject = { readonly [key: string]: JsonValue };
export type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonObject;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export const JsonObjectSchema: z.ZodType<JsonObject> = z
  .custom<JsonObject>(isPlainRecord, "Expected a plain JSON object")
  .pipe(z.record(z.string(), z.lazy(() => JsonValueSchema)));

export const JsonValueSchema: z.ZodType<JsonValue> = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(z.lazy(() => JsonValueSchema)),
  JsonObjectSchema,
]);

const RelativePosixPathSchema = z
  .string()
  .min(1)
  .refine(
    (p) =>
      !p.startsWith("/") &&
      !p.includes("\\") &&
      !p.includes("\0") &&
      !p.split("/").some((seg) => seg === "" || seg === "." || seg === ".."),
    "Expected a clean relative POSIX path without '..', leading '/', or '\\'",
  );

export const TreeEntrySchema = z
  .object({
    path: RelativePosixPathSchema,
    size: z.number().int().nonnegative(),
    sha256: Sha256PrefixedSchema,
  })
  .strict();
export type TreeEntry = z.infer<typeof TreeEntrySchema>;

export const InputSlotSchema = z
  .object({
    pkg: Sha256PrefixedSchema,
    path: RelativePosixPathSchema.optional(),
  })
  .strict();
export type InputSlot = z.infer<typeof InputSlotSchema>;

export const ExternalPuritySchema = z
  .object({
    name: z.string().min(1),
    assumed: z.enum(["pure", "impure"]),
    version: z.string().min(1).optional(),
    binary_sha256: Sha256PrefixedSchema.optional(),
  })
  .strict();
export type ExternalPurity = z.infer<typeof ExternalPuritySchema>;

export const SpecRuntimeUvSchema = z
  .object({
    kind: z.literal("uv"),
    repo_id: z.string().min(1),
    commit: z.string().min(1).optional(),
  })
  .strict();

export const SpecRuntimeRepoSchema = z
  .object({
    kind: z.literal("repo"),
    repo_id: z.string().min(1),
    commit: z.string().min(1).optional(),
    binary_sha256: Sha256PrefixedSchema.optional(),
  })
  .strict();

export const SpecRuntimeSystemSchema = z
  .object({
    kind: z.literal("system"),
    name: z.string().min(1),
    version: z.string().min(1).optional(),
  })
  .strict();

export const SpecRuntimeSchema = z.discriminatedUnion("kind", [
  SpecRuntimeUvSchema,
  SpecRuntimeRepoSchema,
  SpecRuntimeSystemSchema,
]);
export type SpecRuntime = z.infer<typeof SpecRuntimeSchema>;

const EnvRequiredSchema = z.array(z.string().min(1));
const ExternalsListSchema = z.array(ExternalPuritySchema);
const HostedCommandsSchema = z.array(z.array(z.string()).min(1));
const ScriptEntrypointSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)).min(1),
]);

export const SpecImplHostedSchema = z
  .object({
    mode: z.literal("hosted"),
    runtime: SpecRuntimeSchema,
    commands: HostedCommandsSchema.optional(),
    env_required: EnvRequiredSchema.optional(),
    externals: ExternalsListSchema.optional(),
  })
  .strict();

export const SpecImplScriptedSchema = z
  .object({
    mode: z.literal("scripted"),
    runtime: SpecRuntimeSchema,
    entrypoint: ScriptEntrypointSchema,
    env_required: EnvRequiredSchema.optional(),
    externals: ExternalsListSchema.optional(),
  })
  .strict();

export const SpecImplSchema = z.discriminatedUnion("mode", [
  SpecImplHostedSchema,
  SpecImplScriptedSchema,
]);
export type SpecImpl = z.infer<typeof SpecImplSchema>;

export const SpecYamlSchema = z
  .object({
    schema: z.literal("workdir-pkg-spec/v5"),
    role: PackageRoleSchema,
    inputs: z.record(z.string().min(1), InputSlotSchema),
    params: z.record(z.string(), JsonValueSchema),
    impl: SpecImplSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.role === "source" && Object.keys(val.inputs).length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["inputs"],
        message: 'Source packages (role: "source") must have empty inputs ({}).',
      });
    }
  });
export type SpecYaml = z.infer<typeof SpecYamlSchema>;

export const ResolvedRuntimeUvSchema = z
  .object({
    kind: z.literal("uv"),
    repo_id: z.string().min(1),
    git_commit: z.string().min(1),
    uv_lock_sha256: Sha256PrefixedSchema,
  })
  .strict();

export const ResolvedRuntimeRepoSchema = z
  .object({
    kind: z.literal("repo"),
    repo_id: z.string().min(1),
    git_commit: z.string().min(1),
    binary_sha256: Sha256PrefixedSchema.optional(),
  })
  .strict();

export const ResolvedRuntimeSystemSchema = z
  .object({
    kind: z.literal("system"),
    name: z.string().min(1),
    version: z.string().min(1),
  })
  .strict();

export const ResolvedRuntimeSchema = z.discriminatedUnion("kind", [
  ResolvedRuntimeUvSchema,
  ResolvedRuntimeRepoSchema,
  ResolvedRuntimeSystemSchema,
]);
export type ResolvedRuntime = z.infer<typeof ResolvedRuntimeSchema>;

export const ResolvedImplHostedSchema = z
  .object({
    mode: z.literal("hosted"),
    runtime: ResolvedRuntimeSchema,
    commands: HostedCommandsSchema.optional(),
    env_required: EnvRequiredSchema.optional(),
    externals: ExternalsListSchema.optional(),
  })
  .strict();

export const ResolvedImplScriptedSchema = z
  .object({
    mode: z.literal("scripted"),
    runtime: ResolvedRuntimeSchema,
    entrypoint: ScriptEntrypointSchema,
    scripts_tree: z.array(TreeEntrySchema),
    env_required: EnvRequiredSchema.optional(),
    externals: ExternalsListSchema.optional(),
  })
  .strict();

export const ResolvedImplSchema = z.discriminatedUnion("mode", [
  ResolvedImplHostedSchema,
  ResolvedImplScriptedSchema,
]);
export type ResolvedImpl = z.infer<typeof ResolvedImplSchema>;

export const PackageIdentitySchema = z
  .object({
    schema: z.literal("workdir-pkg-spec/v5"),
    role: PackageRoleSchema,
    inputs: z.record(z.string().min(1), InputSlotSchema),
    params: z.record(z.string(), JsonValueSchema),
    config_tree: z.array(TreeEntrySchema),
    source_tree: z.array(TreeEntrySchema).optional(),
    out_tree: z.array(TreeEntrySchema).optional(),
    impl: ResolvedImplSchema,
  })
  .strict();
export type PackageIdentity = z.infer<typeof PackageIdentitySchema>;

export const PackageHashesSchema = z
  .object({
    inputs: Sha256PrefixedSchema,
    spec: Sha256PrefixedSchema,
    impl: Sha256PrefixedSchema,
  })
  .strict();
export type PackageHashes = z.infer<typeof PackageHashesSchema>;

export const PackageMetaSchema = z
  .object({
    slug: PackageSlugSchema,
    created_at: z.string().min(1),
    created_host: z.string().min(1),
    origin_workdirs_root: z.string().min(1),
    origin_case: z.string().min(1),
    revised_from: Sha256PrefixedSchema.optional(),
    git_branch: z.string().min(1).optional(),
    ingested_from: z.string().min(1).optional(),
    hermeticity: HermeticitySchema,
  })
  .strict();
export type PackageMeta = z.infer<typeof PackageMetaSchema>;

export const SelfCheckSchema = z
  .object({
    script_sha256: Sha256PrefixedSchema,
    exit_code: z.number().int().nonnegative(),
    duration_ms: z.number().int().nonnegative(),
    stdout_tail: z.string(),
    stderr_tail: z.string(),
    checked_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type SelfCheck = z.infer<typeof SelfCheckSchema>;
export const SelfCheckReceiptSchema = SelfCheckSchema;
export type SelfCheckReceipt = SelfCheck;

export const PackageExtensionSchema = z
  .object({
    schema: z.string().min(1),
    data: JsonValueSchema,
  })
  .strict();
export type PackageExtension = z.infer<typeof PackageExtensionSchema>;

export const PackageManifestSchema = z
  .object({
    schema: z.literal("workdir-pkg-manifest/v5"),
    pkg_id: Sha256PrefixedSchema,
    identity: PackageIdentitySchema,
    hashes: PackageHashesSchema,
    meta: PackageMetaSchema,
    outputs: z.array(TreeEntrySchema),
    self_check: SelfCheckSchema.optional(),
    extensions: z.record(z.string().min(1), PackageExtensionSchema).optional(),
  })
  .strict();
export type PackageManifest = z.infer<typeof PackageManifestSchema>;

export const CaseCopyPackageSchema = z
  .object({
    pkgId: Sha256PrefixedSchema,
    dirName: z.string().min(1),
    role: PackageRoleSchema,
    status: z.enum(["copied", "reused"]),
    storeDir: z.string().min(1),
    sourceCaseDir: z.string().min(1),
  })
  .strict();
export type CaseCopyPackage = z.infer<typeof CaseCopyPackageSchema>;

export const CaseCopyResultSchema = z
  .object({
    targetCaseDir: z.string().min(1),
    targetPkgId: Sha256PrefixedSchema,
    copiedCount: z.number().int().nonnegative(),
    reusedCount: z.number().int().nonnegative(),
    packages: z.array(CaseCopyPackageSchema),
  })
  .strict();
export type CaseCopyResult = z.infer<typeof CaseCopyResultSchema>;

const DiffInputsSchema = PackageIdentitySchema.pick({ inputs: true, source_tree: true }).strict();
const DiffSpecSchema = PackageIdentitySchema.pick({ params: true, config_tree: true }).strict();

export const PackageDiffResultSchema = z
  .object({
    pkgA: Sha256PrefixedSchema,
    pkgB: Sha256PrefixedSchema,
    sections: z.object({
      inputs: z.object({ a: DiffInputsSchema, b: DiffInputsSchema }).strict().optional(),
      spec: z.object({ a: DiffSpecSchema, b: DiffSpecSchema }).strict().optional(),
      impl: z.object({ a: ResolvedImplSchema, b: ResolvedImplSchema }).strict().optional(),
    }).strict(),
  })
  .strict();
export type PackageDiffResult = z.infer<typeof PackageDiffResultSchema>;

export const PackageTraceResultSchema = z
  .object({
    rootPkgId: Sha256PrefixedSchema,
    nodes: z.array(z.object({
      pkgId: Sha256PrefixedSchema,
      dirName: z.string().min(1),
      role: PackageRoleSchema,
      depth: z.number().int().nonnegative(),
      hermeticity: HermeticitySchema,
      inputs: PackageIdentitySchema.shape.inputs,
    }).strict()),
  })
  .strict();
export type PackageTraceResult = z.infer<typeof PackageTraceResultSchema>;

const ALLOWED_YAML_JSON_TAGS = new Set([
  "tag:yaml.org,2002:str",
  "tag:yaml.org,2002:int",
  "tag:yaml.org,2002:float",
  "tag:yaml.org,2002:bool",
  "tag:yaml.org,2002:null",
]);

function assertJsonCompatibleYamlAst(node: unknown, pathLabel: string): void {
  if (node === null || node === undefined) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_SPEC_YAML",
      `spec.yaml at ${pathLabel} cannot be empty/null.`,
    );
  }
  if (isMap(node)) {
    for (const pair of node.items) {
      const keyNode = pair.key;
      if (!isScalar(keyNode) || typeof keyNode.value !== "string") {
        throw new WpkgError(
          EXIT_USAGE_OR_FREEZE,
          "NON_JSON_YAML_KEY",
          `spec.yaml mapping key at ${pathLabel} must be a string (JSON-compatible YAML only).`,
        );
      }
      if (keyNode.tag !== undefined && keyNode.tag !== "tag:yaml.org,2002:str") {
        throw new WpkgError(
          EXIT_USAGE_OR_FREEZE,
          "NON_JSON_YAML_TAG",
          `spec.yaml mapping key at ${pathLabel} uses non-JSON YAML tag "${keyNode.tag}".`,
        );
      }
      assertJsonCompatibleYamlAst(pair.value, `${pathLabel}.${keyNode.value}`);
    }
    return;
  }
  if (isSeq(node)) {
    node.items.forEach((item, index) => {
      assertJsonCompatibleYamlAst(item, `${pathLabel}[${index}]`);
    });
    return;
  }
  if (isScalar(node)) {
    if (node.tag !== undefined && !ALLOWED_YAML_JSON_TAGS.has(node.tag)) {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "NON_JSON_YAML_TAG",
        `spec.yaml at ${pathLabel} uses non-JSON YAML tag "${node.tag}".`,
      );
    }
    const val: unknown = node.value;
    if (typeof val === "number" && !Number.isFinite(val)) {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "NON_FINITE_NUMBER",
        `spec.yaml at ${pathLabel} contains non-finite number (${String(val)}).`,
      );
    }
    if (val instanceof Date || val instanceof Uint8Array || val instanceof RegExp) {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "NON_JSON_YAML_VALUE",
        `spec.yaml at ${pathLabel} contains non-JSON YAML value.`,
      );
    }
    return;
  }
  throw new WpkgError(
    EXIT_USAGE_OR_FREEZE,
    "NON_JSON_YAML_CONSTRUCT",
    `spec.yaml at ${pathLabel} contains unsupported YAML construct (aliases/non-JSON nodes are disallowed).`,
  );
}

export function parseSpecYaml(yamlText: string): SpecYaml {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0 || doc.warnings.length > 0) {
    const details = [...doc.errors, ...doc.warnings].map((e) => e.message).join("; ");
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_SPEC_YAML",
      `Failed to parse spec.yaml: ${details}`,
    );
  }
  assertJsonCompatibleYamlAst(doc.contents, "<root>");
  const raw: unknown = doc.toJS();
  const parsed = SpecYamlSchema.safeParse(raw);
  if (!parsed.success) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_SPEC_SCHEMA",
      `Invalid spec.yaml schema: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
      { issues: parsed.error.issues },
    );
  }
  return parsed.data;
}
