import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { EXIT_DOCTOR_OR_CHECK, EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import {
  DraftCreateResultSchema,
  DraftDiscardResultSchema,
  DraftListResultSchema,
  DraftMetaSchema,
  DraftModeSchema,
  DraftRoleSchema,
  DraftRunResultSchema,
  RunWitnessSchema,
  SealResultSchema,
  V5ContextSchema,
  type DraftCreateResult,
  type DraftDiscardResult,
  type DraftListItem,
  type DraftListResult,
  type DraftMeta,
  type DraftMode,
  type DraftRole,
  type DraftRunResult,
  type RunWitness,
  type SealResult,
  type V5ContextInput,
} from "../schemas/draft.ts";
import {
  PackageManifestSchema,
  SelfCheckSchema,
  parseSpecYaml,
  type ExternalPurity,
  type Hermeticity,
  type JsonValue,
  type PackageIdentity,
  type PackageManifest,
  type ResolvedImpl,
  type ResolvedRuntime,
  type SelfCheck,
  type Sha256Prefixed,
  type SpecRuntime,
  type SpecYaml,
  type TreeEntry,
} from "../schemas/package.ts";
import { recordBlobUse } from "./blob-usage.ts";
import { rehydratePackage } from "./blobs.ts";
import { loadWpkgConfig } from "./config.ts";
import { assertDraftTreeRemovable } from "./draft-freeze.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import {
  allocateShortStoreDirName,
  computePackageHashesAndId,
  hashDirectoryTree,
  hashFileBytes,
  sha256Prefixed,
} from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { lineageDepth, walkPackageLineage } from "./lineage.ts";
import { buildRecordEvidence, differingFiles, installEvidence, recordEvidencePath } from "./record-evidence.ts";
import { assertCompatiblePackageClosures, RecordInspection, refuseResultConflict } from "./records.ts";
import {
  assertValidSlug,
  copyDirectoryTree,
  copyPackageClosure,
  copyPackageRecipeFiles,
  readStoreManifest,
  removeTreeForce,
  resolveCaseDir,
  resolvePkgRef,
  resolveReusablePackageRef,
  treesEqual,
  verifySealedPackageIntegrity,
} from "./store.ts";
import { locatePackageCase, type CrossCasePackageMatch } from "./store-ref.ts";

export interface CreateDraftInput {
  readonly slug: string;
  readonly role?: string;
  readonly mode?: string;
  readonly caseOption?: string;
  readonly title?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly from?: string;
  readonly detach?: boolean;
}

export interface ListDraftsInput {
  readonly caseOption?: string;
  readonly cwd: string;
}

export interface DiscardDraftInput {
  readonly draftRef: string;
  readonly caseOption?: string;
  readonly cwd: string;
}

export interface RunDraftInput {
  readonly draftRef: string;
  readonly caseOption?: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configPath?: string;
  readonly check?: boolean;
}

export interface SealDraftInput {
  readonly draftRef: string;
  readonly caseOption?: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configPath?: string;
  readonly beforePublish?: (candidate: PackageManifest, finalStoreDir: string) => void;
  /** For built-in metadata Recipes that declare Input Slots but do not read their bytes. */
  readonly sourceUse?: "manifest-only";
}

export interface ResolvedDraft {
  readonly draftDir: string;
  readonly dirName: string;
  readonly meta: DraftMeta;
}

interface RuntimeResolution {
  readonly resolvedRuntime: ResolvedRuntime;
  readonly repoPath?: string;
  readonly hostedPrefix?: readonly string[];
  readonly gitBranch?: string;
  readonly isDirty: boolean;
}

interface PreflightContext {
  readonly caseDir: string;
  readonly storeDir: string;
  readonly workdirsRoot: string;
  readonly resolvedDraft: ResolvedDraft;
  readonly spec: SpecYaml;
  readonly role: DraftRole;
  readonly resolvedInputs: Record<string, V5ContextInput>;
  readonly inputPackages: ReadonlyMap<Sha256Prefixed, CrossCasePackageMatch>;
  readonly inspection: RecordInspection;
  readonly inputRecords: Record<string, string>;
  readonly runtime: RuntimeResolution;
  readonly hermeticity: Hermeticity;
  readonly configDir: string;
  readonly scriptsDir: string;
  readonly outDir: string;
  readonly workDir: string;
  readonly sourceUseLease: Disposable | undefined;
}

const ALLOWED_DRAFT_DIRS = new Set(["config", "scripts", "out", "work"]);
const ALLOWED_DRAFT_FILES = new Set(["spec.yaml", ".draft.json", ".run-witness.json", "README.md", "check.py"]);

export function readDraftMeta(draftDir: string): DraftMeta {
  const metaPath = path.join(draftDir, ".draft.json");
  let rawText: string;
  try {
    rawText = fs.readFileSync(metaPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "DRAFT_META_READ_ERROR",
      `Failed to read .draft.json at ${metaPath}: ${reason}`,
      { metaPath },
    );
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "DRAFT_META_CORRUPT_JSON",
      `Invalid JSON in .draft.json at ${metaPath}: ${reason}`,
      { metaPath },
    );
  }

  const parsed = DraftMetaSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "INVALID_DRAFT_META",
      `Invalid .draft.json schema at ${metaPath}: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
      { metaPath, issues: parsed.error.issues },
    );
  }
  return parsed.data;
}

function tryReadDraftRoleAndMode(
  draftDir: string,
): { readonly role?: DraftRole; readonly mode?: DraftMode } {
  const specPath = path.join(draftDir, "spec.yaml");
  if (!fs.existsSync(specPath)) {
    return {};
  }
  try {
    const spec = parseSpecYaml(fs.readFileSync(specPath, "utf8"));
    const roleParsed = DraftRoleSchema.safeParse(spec.role);
    const modeParsed = DraftModeSchema.safeParse(spec.impl.mode);
    return {
      ...(roleParsed.success ? { role: roleParsed.data } : {}),
      ...(modeParsed.success ? { mode: modeParsed.data } : {}),
    };
  } catch {
    return {};
  }
}

export function resolveDraftDir(caseDir: string, draftRef: string): ResolvedDraft {
  const resolvedCaseDir = path.resolve(caseDir);
  assertNotFrozenLegacy([resolvedCaseDir], resolvedCaseDir);

  if (draftRef.trim().length === 0 || draftRef.includes("/") || draftRef.includes("\\")) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_DRAFT_REF",
      `Invalid draft reference "${draftRef}": expected <slug> or <slug>-<draft6>.`,
      { draftRef },
    );
  }

  const draftsRoot = path.join(resolvedCaseDir, "drafts");
  assertNotFrozenLegacy([draftsRoot], resolvedCaseDir);
  if (!fs.existsSync(draftsRoot)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "DRAFT_NOT_FOUND",
      `Draft "${draftRef}" not found (drafts/ directory missing at ${draftsRoot}).`,
      { draftRef, draftsRoot },
    );
  }

  const exactDir = path.join(draftsRoot, draftRef);
  assertNotFrozenLegacy([path.join(exactDir, ".draft.json")], resolvedCaseDir);
  if (fs.existsSync(exactDir) && fs.statSync(exactDir).isDirectory()) {
    const meta = readDraftMeta(exactDir);
    return {
      draftDir: exactDir,
      dirName: draftRef,
      meta,
    };
  }

  const entries = fs.readdirSync(draftsRoot, { withFileTypes: true });
  const exactIdMatches: ResolvedDraft[] = [];
  const slugMatches: ResolvedDraft[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const candidateDir = path.join(draftsRoot, entry.name);
    if (!fs.existsSync(path.join(candidateDir, ".draft.json"))) {
      continue;
    }
    assertNotFrozenLegacy([path.join(candidateDir, ".draft.json")], resolvedCaseDir);
    const meta = readDraftMeta(candidateDir);
    const resolved: ResolvedDraft = {
      draftDir: candidateDir,
      dirName: entry.name,
      meta,
    };
    if (meta.draft_id === draftRef) {
      exactIdMatches.push(resolved);
    } else if (meta.slug === draftRef) {
      slugMatches.push(resolved);
    }
  }

  if (exactIdMatches.length === 1 && exactIdMatches[0] !== undefined) {
    return exactIdMatches[0];
  }

  if (slugMatches.length === 0) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "DRAFT_NOT_FOUND",
      `No active Draft matching "${draftRef}" found in ${draftsRoot}.`,
      { draftRef, draftsRoot },
    );
  }

  if (slugMatches.length > 1) {
    const ids = slugMatches.map((m) => m.meta.draft_id).sort();
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "AMBIGUOUS_DRAFT_REF",
      `Ambiguous draft reference "${draftRef}" matched ${ids.length} active Drafts: ${ids.join(", ")}. Specify <slug>-<draft6>.`,
      { draftRef, matches: ids },
    );
  }

  const single = slugMatches[0];
  if (single === undefined) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "DRAFT_NOT_FOUND",
      `No active Draft matching "${draftRef}" found in ${draftsRoot}.`,
    );
  }
  return single;
}

function generateUniqueDraft6(draftsRoot: string, slug: string): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const draft6 = crypto.randomBytes(3).toString("hex");
    const candidateDir = path.join(draftsRoot, `${slug}-${draft6}`);
    if (!fs.existsSync(candidateDir)) {
      return draft6;
    }
  }
  throw new WpkgError(
    EXIT_IO_OR_CORRUPT,
    "DRAFT_ID_ALLOCATION_FAILED",
    `Failed to allocate a unique 6-hex draft ID for "${slug}".`,
    { slug, draftsRoot },
  );
}

function buildStarterSpec(role: DraftRole, mode: DraftMode): SpecYaml {
  if (mode === "hosted") {
    return {
      schema: "workdir-pkg-spec/v5",
      role,
      inputs: {},
      params: {},
      impl: {
        mode: "hosted",
        runtime: {
          kind: "system",
          name: "sh",
          version: "unknown",
        },
        commands: [],
      },
    };
  }
  return {
    schema: "workdir-pkg-spec/v5",
    role,
    inputs: {},
    params: {},
    impl: {
      mode: "scripted",
      runtime: {
        kind: "system",
        name: "python",
        version: "unknown",
      },
      entrypoint: ["python", "scripts/run.py"],
    },
  };
}

export function createDraft(input: CreateDraftInput): DraftCreateResult {
  const slug = assertValidSlug(input.slug);
  const caseDir = resolveCaseDir(input.caseOption, input.cwd);
  if (input.detach === true && input.from === undefined) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "DETACH_WITHOUT_FROM", "--detach requires --from <pkg_ref>.");
  }
  using seedLeases = new DisposableStack();
  const seed = input.from === undefined
    ? undefined
    : resolveReusablePackageRef(input.from, input.config, input.cwd, caseDir, undefined, seedLeases);
  const seedSpec = seed === undefined
    ? undefined
    : parseSpecYaml(fs.readFileSync(path.join(seed.pkgDir, "spec.yaml"), "utf8"));
  if (seedSpec?.role === "source") {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "SOURCE_DRAFT_SEED", "Use a Build or Verify as a Draft seed; Source has no runnable Recipe.");
  }
  if (seedSpec !== undefined &&
      ((input.role !== undefined && input.role !== seedSpec.role) ||
       (input.mode !== undefined && input.mode !== seedSpec.impl.mode))) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "SEED_RECIPE_MISMATCH", "--role and --mode must match the seeded Recipe.");
  }

  const rawRole = seedSpec?.role ?? input.role ?? "build";
  const roleParsed = DraftRoleSchema.safeParse(rawRole);
  if (!roleParsed.success) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_DRAFT_ROLE",
      `Invalid Draft role "${rawRole}": expected "build" or "verify" ("source" uses wpkg pkg ingest).`,
      { role: rawRole },
    );
  }
  const role = roleParsed.data;

  const rawMode = seedSpec?.impl.mode ?? input.mode ?? "hosted";
  const modeParsed = DraftModeSchema.safeParse(rawMode);
  if (!modeParsed.success) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_DRAFT_MODE",
      `Invalid Draft mode "${rawMode}": expected "hosted" or "scripted".`,
      { mode: rawMode },
    );
  }
  const mode = modeParsed.data;

  if (seed !== undefined && seedSpec !== undefined && seed.caseDir !== caseDir) {
    // Check all branches before the first missing one can write into the destination.
    assertCompatiblePackageClosures([{ name: seed.dirName, pkg: seed }], caseDir, input.config.hostId, seedLeases);
    for (const { pkg } of Object.values(seedSpec.inputs)) {
      try {
        resolvePkgRef(caseDir, pkg);
      } catch (err) {
        if (!(err instanceof WpkgError && err.code === "PKG_NOT_FOUND")) throw err;
        copyPackageClosure({
          pkgRef: pkg,
          fromCaseOption: seed.caseDir,
          caseOption: caseDir,
          cwd: input.cwd,
          config: input.config,
          env: input.env,
        });
      }
    }
  }
  const draftsRoot = path.join(caseDir, "drafts");
  const draft6 = generateUniqueDraft6(draftsRoot, slug);
  const draftId = `${slug}-${draft6}`;
  const draftDir = path.join(draftsRoot, draftId);
  const createdAt = new Date().toISOString();

  const meta = DraftMetaSchema.parse({
    schema: "workdir-draft/v5",
    slug,
    draft_id: draftId,
    draft6,
    created_at: createdAt,
    ...(seed !== undefined && input.detach !== true ? { revised_from: seed.pkgId } : {}),
  });

  try {
    fs.mkdirSync(path.join(draftDir, "out"), { recursive: true });
    fs.mkdirSync(path.join(draftDir, "work"), { recursive: true });
    fs.mkdirSync(path.join(draftDir, "config"), { recursive: true });
    if (mode === "scripted") {
      fs.mkdirSync(path.join(draftDir, "scripts"), { recursive: true });
    }
    fs.writeFileSync(
      path.join(draftDir, ".draft.json"),
      `${JSON.stringify(meta, null, 2)}\n`,
      "utf8",
    );
    if (seed !== undefined) {
      copyPackageRecipeFiles(seed.pkgDir, draftDir);
    } else {
      const yamlText = YAML.stringify(buildStarterSpec(role, mode));
      parseSpecYaml(yamlText);
      fs.writeFileSync(path.join(draftDir, "spec.yaml"), yamlText, "utf8");
    }
    if (input.title !== undefined && input.title.trim().length > 0) {
      fs.writeFileSync(path.join(draftDir, "README.md"), `# ${input.title.trim()}\n`, "utf8");
    }
  } catch (err) {
    assertDraftTreeRemovable(draftDir, input.cwd);
    removeTreeForce(draftDir);
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "DRAFT_CREATE_FAILED",
      `Failed to create Draft "${draftId}": ${reason}`,
      { draftDir },
    );
  }

  return DraftCreateResultSchema.parse({
    slug,
    draftId,
    draft6,
    role,
    mode,
    caseDir,
    draftDir,
    ...(meta.revised_from !== undefined ? { revisedFrom: meta.revised_from } : {}),
    createdAt,
  });
}

export function listDrafts(input: ListDraftsInput): DraftListResult {
  const caseDir = resolveCaseDir(input.caseOption, input.cwd);
  const draftsRoot = path.join(caseDir, "drafts");
  const drafts: DraftListItem[] = [];

  if (fs.existsSync(draftsRoot)) {
    const entries = fs.readdirSync(draftsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const draftDir = path.join(draftsRoot, entry.name);
      if (!fs.existsSync(path.join(draftDir, ".draft.json"))) {
        continue;
      }
      const meta = readDraftMeta(draftDir);
      const { role, mode } = tryReadDraftRoleAndMode(draftDir);
      drafts.push({
        slug: meta.slug,
        draft_id: meta.draft_id,
        draft6: meta.draft6,
        draftDir,
        ...(role !== undefined ? { role } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(meta.revised_from !== undefined ? { revised_from: meta.revised_from } : {}),
        created_at: meta.created_at,
      });
    }
  }

  drafts.sort((a, b) => {
    if (a.created_at < b.created_at) {
      return -1;
    }
    if (a.created_at > b.created_at) {
      return 1;
    }
    return a.draft_id.localeCompare(b.draft_id);
  });

  return DraftListResultSchema.parse({
    caseDir,
    drafts,
  });
}

export function discardDraft(input: DiscardDraftInput): DraftDiscardResult {
  const caseDir = resolveCaseDir(input.caseOption, input.cwd);
  const resolved = resolveDraftDir(caseDir, input.draftRef);
  assertDraftTreeRemovable(resolved.draftDir, input.cwd);
  removeTreeForce(resolved.draftDir);
  return DraftDiscardResultSchema.parse({
    discarded: true,
    slug: resolved.meta.slug,
    draftId: resolved.meta.draft_id,
    draftDir: resolved.draftDir,
    caseDir,
  });
}

function readDraftSpec(draftDir: string): { readonly spec: SpecYaml; readonly role: DraftRole } {
  const specPath = path.join(draftDir, "spec.yaml");
  if (!fs.existsSync(specPath)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "MISSING_SPEC_YAML",
      `Missing spec.yaml in Draft directory ${draftDir}.`,
      { draftDir, specPath },
    );
  }
  const yamlText = fs.readFileSync(specPath, "utf8");
  const spec = parseSpecYaml(yamlText);
  const roleParsed = DraftRoleSchema.safeParse(spec.role);
  if (!roleParsed.success) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_DRAFT_ROLE",
      `Draft spec.yaml has role "${spec.role}"; only "build" or "verify" are allowed in Drafts ("source" uses wpkg pkg ingest).`,
      { draftDir, role: spec.role },
    );
  }
  return { spec, role: roleParsed.data };
}

function assertClosedDraftRoot(draftDir: string, mode: DraftMode): void {
  const entries = fs.readdirSync(draftDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(draftDir, entry.name);
    assertNotFrozenLegacy([fullPath], draftDir);
    if (entry.name === "scripts" && mode !== "scripted") {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "STRAY_PACKAGE_ENTRY",
        `Refused: "scripts/" directory is only allowed in scripted mode (Draft ${draftDir} is in hosted mode).`,
        { draftDir, entry: entry.name },
      );
    }

    if (ALLOWED_DRAFT_DIRS.has(entry.name)) {
      const stat = fs.statSync(fullPath);
      if (!stat.isDirectory()) {
        throw new WpkgError(
          EXIT_USAGE_OR_FREEZE,
          "STRAY_PACKAGE_ENTRY",
          `Refused: reserved directory "${entry.name}" at Draft root ${draftDir} is not a directory.`,
          { draftDir, entry: entry.name },
        );
      }
      continue;
    }

    if (ALLOWED_DRAFT_FILES.has(entry.name)) {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) {
        throw new WpkgError(
          EXIT_USAGE_OR_FREEZE,
          "STRAY_PACKAGE_ENTRY",
          `Refused: reserved file "${entry.name}" at Draft root ${draftDir} is not a regular file.`,
          { draftDir, entry: entry.name },
        );
      }
      continue;
    }

    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "STRAY_PACKAGE_ENTRY",
      `Refused: unrecognized stray entry "${entry.name}" at Draft root ${draftDir}. Move scratch files to work/ or remove them.`,
      { draftDir, entry: entry.name },
    );
  }
}

function resolveDraftInputs(
  caseDir: string,
  spec: SpecYaml,
  config: WpkgConfig,
  env: Readonly<Record<string, string | undefined>>,
  workdirsRoot: string,
  leases: DisposableStack,
) {
  const resolved: Record<string, V5ContextInput> = {};
  const inputPackages = new Map<Sha256Prefixed, CrossCasePackageMatch>();
  for (const [slotName, slot] of Object.entries(spec.inputs)) {
    let upstream = inputPackages.get(slot.pkg);
    if (upstream === undefined) {
      upstream = locatePackageCase(resolvePkgRef(caseDir, slot.pkg));
      inputPackages.set(slot.pkg, upstream);
    }

    if (upstream.manifest.identity.role === "verify") {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "VERIFY_TERMINAL_LEAF_VIOLATION",
        `Refused: Verify packages are strict terminal leaves. Slot "${slotName}" references Verify package ${upstream.pkgId} (${upstream.dirName}).`,
        { slotName, pkgId: upstream.pkgId, dirName: upstream.dirName },
      );
    }

    const outDir = path.join(upstream.pkgDir, "out");

    let resolvedPath = outDir;
    if (slot.path !== undefined) {
      const candidate = path.resolve(outDir, slot.path);
      const rel = path.relative(outDir, candidate);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new WpkgError(
          EXIT_USAGE_OR_FREEZE,
          "INVALID_INPUT_PATH",
          `Input slot "${slotName}" path "${slot.path}" escapes upstream out/ directory.`,
          { slotName, path: slot.path },
        );
      }
      resolvedPath = candidate;
    }
    assertNotFrozenLegacy([resolvedPath], caseDir);

    resolved[slotName] = {
      pkg_id: upstream.pkgId,
      store_dir: upstream.pkgDir,
      out_dir: outDir,
      resolved_path: resolvedPath,
    };
  }

  const members = Object.entries(spec.inputs).map(([name, { pkg }]) => ({ name, pkg: inputPackages.get(pkg)! }));
  let inspection = assertCompatiblePackageClosures(members, caseDir, config.hostId, leases);
  const missing = [];
  for (const { manifest, record, missingSource } of inspection.packages) {
    if (missingSource) missing.push({ pkgDir: path.join(caseDir, "store", record.dirName), manifest });
  }
  if (missing.length) {
    for (const target of missing) rehydratePackage(workdirsRoot, target, config, env);
    // The materialization changed directory stamps. Require a complete new observation.
    inspection = assertCompatiblePackageClosures(members, caseDir, config.hostId);
    for (const { missingSource, chain } of inspection.packages) {
      if (missingSource) throw new WpkgError(EXIT_PRECONDITION, "RECORD_FILES_MISSING", "Source files disappeared after materialization.", { chain });
    }
  }
  const inputRecords = Object.fromEntries(members.map(({ name, pkg }) =>
    [name, inspection.inspect(caseDir, pkg.pkgId).recordId]));

  for (const [slotName, { pkg_id: pkgId, out_dir: outDir, resolved_path: resolvedPath }] of Object.entries(resolved)) {
    if (!fs.existsSync(outDir) || !fs.statSync(outDir).isDirectory()) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "MISSING_INPUT_OUT",
        `Upstream package ${pkgId} (slot "${slotName}") is missing out/ at ${outDir}.`,
        { slotName, pkgId, outDir },
      );
    }
    const slotPath = spec.inputs[slotName]?.path;
    if (slotPath !== undefined && (!fs.existsSync(resolvedPath) || !inputPackages.get(pkgId)!.manifest.outputs.some(
      entry => entry.path === slotPath || entry.path.startsWith(`${slotPath}/`)))) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "INPUT_PATH_NOT_FOUND",
        `Input slot "${slotName}" subpath "${slotPath}" does not exist in ${outDir}.`,
        { slotName, pkgId, path: slotPath, candidate: resolvedPath },
      );
    }
  }
  return { resolvedInputs: resolved, inputPackages, inspection, inputRecords };
}

function assertEnvRequired(
  envRequired: readonly string[] | undefined,
  env: Readonly<Record<string, string | undefined>>,
): void {
  if (envRequired === undefined || envRequired.length === 0) {
    return;
  }
  const missing: string[] = [];
  for (const varName of envRequired) {
    const val = env[varName];
    if (val === undefined || val.trim().length === 0) {
      missing.push(varName);
    }
  }
  if (missing.length > 0) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "MISSING_REQUIRED_ENV",
      `Missing or empty required environment variable(s): ${missing.join(", ")}.`,
      { missing },
    );
  }
}

function runGit(repoPath: string, args: readonly string[]): string {
  const proc = Bun.spawnSync(["git", "-C", repoPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    const stderr = proc.stderr.toString("utf8").trim();
    throw new WpkgError(
      EXIT_PRECONDITION,
      "GIT_COMMAND_FAILED",
      `git -C "${repoPath}" ${args.join(" ")} failed (exit ${proc.exitCode}): ${stderr}`,
      { repoPath, args, exitCode: proc.exitCode },
    );
  }
  return proc.stdout.toString("utf8").trim();
}

function resolveRuntime(
  runtime: SpecRuntime,
  config: WpkgConfig,
  requireCleanRepo: boolean,
): RuntimeResolution {
  if (runtime.kind === "system") {
    return {
      resolvedRuntime: {
        kind: "system",
        name: runtime.name,
        version: runtime.version ?? "unknown",
      },
      isDirty: false,
    };
  }

  const repoPathRaw = config.repos?.[runtime.repo_id];
  if (repoPathRaw === undefined) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "REPO_NOT_FOUND",
      `Runtime repo_id "${runtime.repo_id}" is not configured in wpkg.config.json repos.`,
      { repoId: runtime.repo_id },
    );
  }
  const repoPath = path.resolve(repoPathRaw);
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "REPO_NOT_FOUND",
      `Configured repo "${runtime.repo_id}" directory does not exist at ${repoPath}.`,
      { repoId: runtime.repo_id, repoPath },
    );
  }

  assertNotFrozenLegacy([], repoPath);
  const gitCommit = runGit(repoPath, ["rev-parse", "HEAD"]);
  if (
    runtime.commit !== undefined &&
    gitCommit !== runtime.commit &&
    !gitCommit.startsWith(runtime.commit)
  ) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "REPO_COMMIT_MISMATCH",
      `Repo "${runtime.repo_id}" HEAD (${gitCommit}) does not match pinned commit "${runtime.commit}".`,
      { repoId: runtime.repo_id, expectedCommit: runtime.commit, actualCommit: gitCommit },
    );
  }

  const statusOutput = runGit(repoPath, ["status", "--porcelain"]);
  const isDirty = statusOutput.trim().length > 0;
  if (requireCleanRepo && isDirty) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "DIRTY_EXTERNAL_REPO",
      `Refused: external ${runtime.kind} repo "${runtime.repo_id}" at ${repoPath} has uncommitted changes. Commit or stash changes before sealing (no --allow-dirty).`,
      { repoId: runtime.repo_id, repoPath },
    );
  }

  const gitBranch = runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);

  if (runtime.kind === "uv") {
    const uvLockPath = path.join(repoPath, "uv.lock");
    if (fs.lstatSync(uvLockPath, { throwIfNoEntry: false })?.isFile() !== true) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "MISSING_UV_LOCK",
        `Missing uv.lock in uv repo "${runtime.repo_id}" at ${uvLockPath}.`,
        { repoId: runtime.repo_id, uvLockPath },
      );
    }
    if (requireCleanRepo) runGit(repoPath, ["ls-files", "--error-unmatch", "--", "uv.lock"]);
    const uvLockSha256 = hashFileBytes(uvLockPath).sha256;
    return {
      resolvedRuntime: {
        kind: "uv",
        repo_id: runtime.repo_id,
        git_commit: gitCommit,
        uv_lock_sha256: uvLockSha256,
      },
      repoPath,
      hostedPrefix: ["uv", "run", "--locked", "--exact", "--no-active", "--project", repoPath, "--directory", repoPath, "--"],
      ...(gitBranch.length > 0 ? { gitBranch } : {}),
      isDirty,
    };
  }

  return {
    resolvedRuntime: {
      kind: "repo",
      repo_id: runtime.repo_id,
      git_commit: gitCommit,
      ...(runtime.binary_sha256 !== undefined ? { binary_sha256: runtime.binary_sha256 } : {}),
    },
    repoPath,
    ...(gitBranch.length > 0 ? { gitBranch } : {}),
    isDirty,
  };
}

function runtimeDrifted(runtime: RuntimeResolution): boolean {
  const { repoPath, resolvedRuntime } = runtime;
  return repoPath !== undefined && resolvedRuntime.kind !== "system" && (
    runGit(repoPath, ["rev-parse", "HEAD"]) !== resolvedRuntime.git_commit ||
    runGit(repoPath, ["status", "--porcelain"]).length !== 0 ||
    (resolvedRuntime.kind === "uv" &&
      hashFileBytes(path.join(repoPath, "uv.lock")).sha256 !== resolvedRuntime.uv_lock_sha256)
  );
}

function deriveHermeticity(
  runtimeKind: SpecRuntime["kind"],
  externals: readonly ExternalPurity[] | undefined,
): Hermeticity {
  if (externals !== undefined && externals.some((ext) => ext.assumed === "impure")) {
    return "impure";
  }
  if (runtimeKind === "system") {
    return externals !== undefined && externals.length > 0 ? "assumed-pure" : "impure";
  }
  return externals !== undefined && externals.length > 0 ? "assumed-pure" : "pure";
}

function runPreflight(
  input: {
    readonly draftRef: string;
    readonly caseOption?: string;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly configPath?: string;
  },
  operation: "run" | "seal",
): PreflightContext {
  const { config } = loadWpkgConfig(input.configPath, input.env);
  const caseDir = resolveCaseDir(input.caseOption, input.cwd);
  const storeDir = path.join(caseDir, "store");
  const workdirsRoot = path.resolve(caseDir, "..", "..");
  const resolvedDraft = resolveDraftDir(caseDir, input.draftRef);
  assertNotFrozenLegacy([path.join(resolvedDraft.draftDir, "spec.yaml")], input.cwd);
  const { spec, role } = readDraftSpec(resolvedDraft.draftDir);
  const outDir = path.join(resolvedDraft.draftDir, "out");

  // Input resolution can rehydrate Source bytes. Check every cleanup target before that first write.
  if (operation === "seal") assertDraftTreeRemovable(resolvedDraft.draftDir, input.cwd);
  if (operation === "run" || fs.lstatSync(resolvedDraft.draftDir).isSymbolicLink()) {
    assertDraftTreeRemovable(outDir, input.cwd);
  }

  assertClosedDraftRoot(resolvedDraft.draftDir, spec.impl.mode);
  const sourceUseLease = new DisposableStack();
  try {
    const inputs = resolveDraftInputs(caseDir, spec, config, input.env, workdirsRoot, sourceUseLease);
    assertEnvRequired(spec.impl.env_required, input.env);
    const runtime = resolveRuntime(spec.impl.runtime, config, operation === "seal");
    const hermeticity = deriveHermeticity(spec.impl.runtime.kind, spec.impl.externals);

    return {
      caseDir,
      storeDir,
      workdirsRoot,
      resolvedDraft,
      spec,
      role,
      ...inputs,
      runtime,
      hermeticity,
      configDir: path.join(resolvedDraft.draftDir, "config"),
      scriptsDir: path.join(resolvedDraft.draftDir, "scripts"),
      outDir,
      workDir: path.join(resolvedDraft.draftDir, "work"),
      sourceUseLease,
    };
  } catch (error) {
    sourceUseLease.dispose();
    throw error;
  }
}

function sanitizeEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

function substituteHostedToken(
  token: string,
  pf: PreflightContext,
): string {
  return token.replace(/\{([^}]+)\}/g, (_match, exprRaw: string) => {
    const expr = exprRaw.trim();
    if (expr === "config") {
      return pf.configDir;
    }
    if (expr === "out") {
      return pf.outDir;
    }
    if (expr === "work") {
      return pf.workDir;
    }
    if (expr.startsWith("inputs.")) {
      const slot = expr.slice("inputs.".length);
      const found = pf.resolvedInputs[slot];
      if (found === undefined) {
        throw new WpkgError(
          EXIT_USAGE_OR_FREEZE,
          "UNKNOWN_PLACEHOLDER",
          `Unknown input placeholder "{${expr}}" in Hosted command.`,
          { placeholder: expr },
        );
      }
      return found.resolved_path;
    }
    if (expr.startsWith("params.")) {
      const key = expr.slice("params.".length);
      if (!Object.hasOwn(pf.spec.params, key)) {
        throw new WpkgError(
          EXIT_USAGE_OR_FREEZE,
          "UNKNOWN_PLACEHOLDER",
          `Unknown param placeholder "{${expr}}" in Hosted command.`,
          { placeholder: expr },
        );
      }
      const val = pf.spec.params[key];
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        return String(val);
      }
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "INVALID_PARAM_PLACEHOLDER",
        `Placeholder "{${expr}}" must reference a scalar param (string, number, or boolean).`,
        { placeholder: expr },
      );
    }
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "UNKNOWN_PLACEHOLDER",
      `Unknown placeholder "{${expr}}" in Hosted command.`,
      { placeholder: expr },
    );
  });
}

function execRecipeCommand(
  argv: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
): void {
  const cmdName = argv[0];
  if (cmdName === undefined || cmdName.length === 0) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_COMMAND",
      "Recipe command argv cannot be empty.",
    );
  }
  let proc: ReturnType<typeof Bun.spawnSync>;
  try {
    proc = Bun.spawnSync([...argv], {
      cwd,
      env: { ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_PRECONDITION,
      "RECIPE_EXECUTION_FAILED",
      `Failed to spawn recipe command "${cmdName}": ${reason}`,
      { argv },
    );
  }

  if (proc.exitCode !== 0) {
    const stderrTail = (proc.stderr ? proc.stderr.toString("utf8") : "").slice(-2000).trim();
    const stdoutTail = (proc.stdout ? proc.stdout.toString("utf8") : "").slice(-2000).trim();
    throw new WpkgError(
      EXIT_PRECONDITION,
      "RECIPE_EXECUTION_FAILED",
      `Recipe command "${argv.join(" ")}" failed with exit code ${proc.exitCode}${
        stderrTail.length > 0 ? `: ${stderrTail}` : ""
      }`,
      {
        argv,
        exitCode: proc.exitCode,
        stdoutTail,
        stderrTail,
      },
    );
  }
}

function resolveScriptedArgv(entrypoint: string | readonly string[]): string[] {
  if (Array.isArray(entrypoint)) {
    return [...entrypoint];
  }
  if (typeof entrypoint === "string") {
    if (entrypoint.endsWith(".py")) {
      return ["python", entrypoint];
    }
    if (entrypoint.endsWith(".ts") || entrypoint.endsWith(".js")) {
      return ["bun", entrypoint];
    }
    return [entrypoint];
  }
  throw new WpkgError(
    EXIT_USAGE_OR_FREEZE,
    "INVALID_ENTRYPOINT",
    "Scripted impl.entrypoint must be a non-empty string or string array.",
  );
}

function writeV5ContextFile(pf: PreflightContext): string {
  fs.mkdirSync(pf.workDir, { recursive: true });
  const v5Context = V5ContextSchema.parse({
    schema: "workdir-v5-context/v5",
    slug: pf.resolvedDraft.meta.slug,
    role: pf.role,
    draft_dir: pf.resolvedDraft.draftDir,
    inputs: pf.resolvedInputs,
    params: pf.spec.params,
    config_dir: pf.configDir,
    out_dir: pf.outDir,
    work_dir: pf.workDir,
    runtime: pf.runtime.resolvedRuntime,
  });
  const contextPath = path.join(pf.workDir, ".v5-context.json");
  fs.writeFileSync(contextPath, `${JSON.stringify(v5Context, null, 2)}\n`, "utf8");
  return contextPath;
}

function executeRecipe(
  pf: PreflightContext,
  env: Readonly<Record<string, string | undefined>>,
): void {
  const draftDir = pf.resolvedDraft.draftDir;
  removeTreeForce(pf.outDir);
  fs.mkdirSync(pf.outDir, { recursive: true });
  const baseEnv = sanitizeEnv(env);
  const { repoPath, hostedPrefix } = pf.runtime;
  if (repoPath !== undefined) {
    baseEnv.WPKG_REPO_PATH = repoPath;
  }

  if (pf.spec.impl.mode === "hosted") {
    if (hostedPrefix !== undefined) {
      // Do not let host overrides bypass the resolved project's lock or redirect its environment.
      for (const key of Object.keys(baseEnv)) {
        if (/^UV_(?:NO_PROJECT|FROZEN|NO_SYNC|PROJECT_ENVIRONMENT)$/i.test(key)) delete baseEnv[key];
      }
    }
    for (const rawArgv of pf.spec.impl.commands ?? []) {
      const substituted = rawArgv.map((tok) => substituteHostedToken(tok, pf));
      const argv = hostedPrefix === undefined ? substituted : [...hostedPrefix, ...substituted];
      execRecipeCommand(argv, repoPath ?? draftDir, baseEnv);
    }
    return;
  }

  const contextPath = writeV5ContextFile(pf);

  const argv = resolveScriptedArgv(pf.spec.impl.entrypoint);
  const childEnv: Record<string, string> = {
    ...baseEnv,
    V5_CONTEXT: contextPath,
  };
  execRecipeCommand(argv, draftDir, childEnv);
}

const SELF_CHECK_TAIL_MAX_BYTES = 4096;

function selfCheckTail(raw: Uint8Array | undefined, secretPattern: RegExp | undefined): string {
  if (raw === undefined || raw.byteLength === 0) return "";
  let buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (secretPattern !== undefined) {
    // Redact the full stream first: a byte-tail boundary can bisect a secret.
    const text = buf.toString("utf8");
    const redacted = text.replace(secretPattern, "<REDACTED>");
    // A required value can itself be the marker, or cross a replacement boundary.
    // Omit that stream rather than persisting a value introduced by redaction.
    const markerLeaks = secretPattern.test(redacted);
    secretPattern.lastIndex = 0;
    if (markerLeaks) return "";
    if (redacted === text) {
      if (buf.byteLength <= SELF_CHECK_TAIL_MAX_BYTES) return text;
    } else {
      if (Buffer.byteLength(redacted, "utf8") <= SELF_CHECK_TAIL_MAX_BYTES) return redacted;
      buf = Buffer.from(redacted, "utf8");
    }
  }
  if (buf.byteLength <= SELF_CHECK_TAIL_MAX_BYTES) return buf.toString("utf8");
  let start = buf.byteLength - SELF_CHECK_TAIL_MAX_BYTES;
  while (start < buf.byteLength && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf8");
}

function runSelfCheckIfPresent(
  pf: PreflightContext,
  env: Readonly<Record<string, string | undefined>>,
): SelfCheck | undefined {
  const checkPyPath = path.join(pf.resolvedDraft.draftDir, "check.py");
  if (!fs.existsSync(checkPyPath)) {
    return undefined;
  }

  const scriptSha256 = hashFileBytes(checkPyPath).sha256;
  const secretValues = new Set<string>();
  for (const name of pf.spec.impl.env_required ?? []) {
    const value = env[name];
    if (value !== undefined && value.length > 0) secretValues.add(value);
  }
  // When one value prefixes another, prefer the longer literal at each position.
  const secretPattern = secretValues.size === 0 ? undefined : new RegExp(
    [...secretValues].sort((a, b) => b.length - a.length).map((value) =>
      value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    "g",
  );
  const baseEnv = sanitizeEnv(env);
  const childEnv: Record<string, string> = {
    ...baseEnv,
    WPKG_DRAFT_DIR: pf.resolvedDraft.draftDir,
    WPKG_CONFIG_DIR: pf.configDir,
    WPKG_OUT_DIR: pf.outDir,
    ...(pf.runtime.repoPath !== undefined ? { WPKG_REPO_PATH: pf.runtime.repoPath } : {}),
    ...(pf.spec.impl.mode === "scripted" ? { V5_CONTEXT: writeV5ContextFile(pf) } : {}),
  };

  const startPerf = performance.now();
  let proc: ReturnType<typeof Bun.spawnSync>;
  try {
    proc = Bun.spawnSync(["python", "-B", checkPyPath], {
      cwd: pf.resolvedDraft.draftDir,
      env: childEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
    const checkedAt = new Date().toISOString();
    const reason = selfCheckTail(Buffer.from(err instanceof Error ? err.message : String(err)), secretPattern);
    throw new WpkgError(
      EXIT_DOCTOR_OR_CHECK,
      "SELF_CHECK_FAILED",
      `Failed to run check.py: ${reason}`,
      {
        script_sha256: scriptSha256,
        exit_code: 1,
        duration_ms: durationMs,
        stdout_tail: "",
        stderr_tail: reason,
        checked_at: checkedAt,
      },
    );
  }

  const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
  const checkedAt = new Date().toISOString();
  const stdoutTail = selfCheckTail(proc.stdout, secretPattern);
  const stderrTail = selfCheckTail(proc.stderr, secretPattern);
  const exitCode = proc.exitCode >= 0 ? proc.exitCode : 1;

  if (exitCode !== 0) {
    throw new WpkgError(
      EXIT_DOCTOR_OR_CHECK,
      "SELF_CHECK_FAILED",
      `Self-check script check.py failed with exit code ${exitCode}${
        stderrTail.trim().length > 0 ? `: ${stderrTail.trim().slice(-500)}` : ""
      }`,
      {
        script_sha256: scriptSha256,
        exit_code: exitCode,
        duration_ms: durationMs,
        stdout_tail: stdoutTail,
        stderr_tail: stderrTail,
        checked_at: checkedAt,
      },
    );
  }

  return SelfCheckSchema.parse({
    script_sha256: scriptSha256,
    exit_code: 0,
    duration_ms: durationMs,
    stdout_tail: stdoutTail,
    stderr_tail: stderrTail,
    checked_at: checkedAt,
  });
}

const WITNESS_FILENAME = ".run-witness.json";

function buildPreIdentity(
  pf: PreflightContext,
  configTree: readonly TreeEntry[],
  resolvedImpl: ResolvedImpl,
): PackageIdentity {
  return {
    schema: "workdir-pkg-spec/v5",
    role: pf.role,
    inputs: pf.spec.inputs,
    params: pf.spec.params,
    config_tree: [...configTree],
    impl: resolvedImpl,
  };
}

function computeIdentityHash(preIdentity: PackageIdentity): Sha256Prefixed {
  return sha256Prefixed(jcsStringify(preIdentity));
}

function removeRunWitness(draftDir: string): void {
  const witnessPath = path.join(draftDir, WITNESS_FILENAME);
  if (fs.existsSync(witnessPath)) {
    fs.rmSync(witnessPath, { force: true });
  }
}

function writeRunWitness(
  draftDir: string,
  draftId: string,
  identityHash: Sha256Prefixed,
  inputRecords: Record<string, string>,
  repoDirty: boolean,
  outputs: readonly TreeEntry[],
): RunWitness {
  const witness = RunWitnessSchema.parse({
    schema: "workdir-run-witness/v5",
    draft_id: draftId,
    identity_hash: identityHash,
    input_records: inputRecords,
    repo_dirty: repoDirty,
    outputs: [...outputs],
    recorded_at: new Date().toISOString(),
  });
  fs.writeFileSync(
    path.join(draftDir, WITNESS_FILENAME),
    `${JSON.stringify(witness, null, 2)}\n`,
    "utf8",
  );
  return witness;
}


function hasValidCleanWitness(
  draftDir: string,
  draftId: string,
  expectedIdentityHash: Sha256Prefixed,
  inputRecords: Record<string, string>,
  currentOutTree: readonly TreeEntry[],
  cachePath: string | undefined,
): boolean {
  const witnessPath = path.join(draftDir, WITNESS_FILENAME);
  if (!fs.existsSync(witnessPath)) {
    return false;
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(fs.readFileSync(witnessPath, "utf8"));
  } catch {
    return false;
  }
  const parsed = RunWitnessSchema.safeParse(rawJson);
  if (!parsed.success) {
    return false;
  }
  const witness = parsed.data;
  if (witness.draft_id !== draftId) {
    return false;
  }
  if (witness.repo_dirty) {
    return false;
  }
  if (witness.identity_hash !== expectedIdentityHash) {
    return false;
  }
  if (witness.outputs.length === 0) return false;
  if (jcsStringify(witness.input_records ?? {}) !== jcsStringify(inputRecords)) {
    throw new WpkgError(EXIT_PRECONDITION, "DRAFT_INPUT_DRIFT", `Input records changed since running ${draftId}. Keep the witnessed outputs separate.`, {
      draftId, expectedInputs: witness.input_records ?? null, actualInputs: inputRecords,
    });
  }
  if (treesEqual(witness.outputs, currentOutTree)) return true;
  if (cachePath !== undefined) {
    throw new WpkgError(EXIT_PRECONDITION, "DRAFT_OUTPUT_DRIFT", `Outputs changed since running ${draftId}; refusing to discard them for ${cachePath}.`, {
      draftDir, cachePath, differences: differingFiles(witness.outputs, currentOutTree),
    });
  }
  return false;
}

function recordDraftSourceUse(pf: PreflightContext): void {
  const digests = new Set<Sha256Prefixed>();
  for (const { pkg, path: selected } of Object.values(pf.spec.inputs)) {
    const manifest = pf.inputPackages.get(pkg)?.manifest;
    if (manifest?.identity.role !== "source") continue;
    for (const output of manifest.outputs) {
      if (selected === undefined || output.path === selected || output.path.startsWith(`${selected}/`)) {
        digests.add(output.sha256);
      }
    }
  }
  recordBlobUse(pf.workdirsRoot, digests);
}

export function runDraftRecipe(input: RunDraftInput): DraftRunResult {
  const pf = runPreflight(input, "run");
  using sourceUse = pf.sourceUseLease;
  const configTree = hashDirectoryTree(pf.configDir);
  const resolvedImpl = buildResolvedImpl(pf);
  const preIdentity = buildPreIdentity(pf, configTree, resolvedImpl);
  const identityHash = computeIdentityHash(preIdentity);

  removeRunWitness(pf.resolvedDraft.draftDir);
  executeRecipe(pf, input.env);
  const outputs = hashDirectoryTree(pf.outDir);
  const repoDirty = pf.runtime.isDirty || runtimeDrifted(pf.runtime);
  pf.inspection.assertStable();
  if (outputs.length > 0) {
    writeRunWitness(
      pf.resolvedDraft.draftDir,
      pf.resolvedDraft.meta.draft_id,
      identityHash,
      pf.inputRecords,
      repoDirty,
      outputs,
    );
  }

  const selfCheck = input.check === true ? runSelfCheckIfPresent(pf, input.env) : undefined;

  const result = DraftRunResultSchema.parse({
    slug: pf.resolvedDraft.meta.slug,
    draftId: pf.resolvedDraft.meta.draft_id,
    role: pf.role,
    mode: pf.spec.impl.mode,
    caseDir: pf.caseDir,
    draftDir: pf.resolvedDraft.draftDir,
    outDir: pf.outDir,
    repoDirty,
    outputs,
    ...(selfCheck !== undefined ? { selfCheck } : {}),
  });
  recordDraftSourceUse(pf);
  return result;
}

function buildResolvedImpl(pf: PreflightContext): ResolvedImpl {
  if (pf.spec.impl.mode === "hosted") {
    return {
      mode: "hosted",
      runtime: pf.runtime.resolvedRuntime,
      ...(pf.spec.impl.commands !== undefined ? { commands: pf.spec.impl.commands } : {}),
      ...(pf.spec.impl.env_required !== undefined
        ? { env_required: pf.spec.impl.env_required }
        : {}),
      ...(pf.spec.impl.externals !== undefined ? { externals: pf.spec.impl.externals } : {}),
    };
  }

  const scriptsTree = hashDirectoryTree(pf.scriptsDir, { ignoreScriptsJunk: true });
  return {
    mode: "scripted",
    runtime: pf.runtime.resolvedRuntime,
    entrypoint: pf.spec.impl.entrypoint,
    scripts_tree: scriptsTree,
    ...(pf.spec.impl.env_required !== undefined
      ? { env_required: pf.spec.impl.env_required }
      : {}),
    ...(pf.spec.impl.externals !== undefined ? { externals: pf.spec.impl.externals } : {}),
  };
}

function stageDraftFiles(pf: PreflightContext, stagingDir: string, outDir: string): PreflightContext {
  const draftDir = pf.resolvedDraft.draftDir;
  for (const name of ["spec.yaml", "README.md", "check.py"]) {
    const source = path.join(draftDir, name);
    if (name === "spec.yaml" || fs.existsSync(source)) fs.copyFileSync(source, path.join(stagingDir, name));
  }
  const staged: PreflightContext = {
    ...pf,
    resolvedDraft: { ...pf.resolvedDraft, draftDir: stagingDir },
    configDir: path.join(stagingDir, "config"),
    scriptsDir: path.join(stagingDir, "scripts"),
    outDir: path.join(stagingDir, "out"),
    workDir: path.join(stagingDir, "work"),
  };
  if (fs.existsSync(pf.configDir)) copyDirectoryTree(pf.configDir, staged.configDir);
  if (pf.spec.impl.mode === "scripted" && fs.existsSync(pf.scriptsDir)) {
    copyDirectoryTree(pf.scriptsDir, staged.scriptsDir, { ignoreScriptsJunk: true });
  }
  copyDirectoryTree(outDir, staged.outDir);
  return staged;
}

const OUTBOUND_ARCHIVE = /\.(?:zip|7z|rar|tar(?:\.(?:gz|bz2|xz|zst))?|tgz|tbz2?|txz|tzst)$/i;

export function sealDraft(input: SealDraftInput): SealResult {
  const pf = runPreflight(input, "seal");
  using sourceUse = pf.sourceUseLease;
  const lineage = walkPackageLineage(pf.inputPackages.values());
  let maxInputDepth = 0;
  for (const node of lineage.values()) maxInputDepth = Math.max(maxInputDepth, node.depth);
  const depth = lineageDepth(pf.role, maxInputDepth);
  const { draftDir, meta } = pf.resolvedDraft;
  const configTree = hashDirectoryTree(pf.configDir);
  const preIdentity = buildPreIdentity(pf, configTree, buildResolvedImpl(pf));
  const pureHashes = pf.hermeticity === "impure" ? undefined : computePackageHashesAndId(preIdentity);
  const pureAllocation = pureHashes === undefined
    ? undefined
    : allocateShortStoreDirName(pf.storeDir, meta.slug, pureHashes.pkg_id);
  const cachePath = pureAllocation?.existingMatchPath;
  const cached = cachePath === undefined ? undefined : readStoreManifest(cachePath);

  const preIdentityHash = computeIdentityHash(preIdentity);
  let recipeRan = false;
  let outTree = fs.existsSync(path.join(draftDir, WITNESS_FILENAME)) ? hashDirectoryTree(pf.outDir) : [];
  const witnessUsed = hasValidCleanWitness(draftDir, meta.draft_id, preIdentityHash, pf.inputRecords, outTree, cachePath);
  if (cached !== undefined && !witnessUsed) {
    outTree = cached.outputs;
  } else if (!witnessUsed) {
    removeRunWitness(draftDir);
    executeRecipe(pf, input.env);
    recipeRan = true;
    assertDraftTreeRemovable(draftDir, input.cwd);
    if (runtimeDrifted(pf.runtime)) {
      throw new WpkgError(EXIT_PRECONDITION, "RUNTIME_CHANGED", "The external checkout changed during Recipe execution.");
    }
    assertClosedDraftRoot(draftDir, pf.spec.impl.mode);
    outTree = hashDirectoryTree(pf.outDir);
    if (outTree.length === 0) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "EMPTY_OUTPUT",
        `Refused to seal Draft "${meta.draft_id}": Build and Verify packages must emit at least one artifact into out/.`,
        { draftId: meta.draft_id, outDir: pf.outDir },
      );
    }
    pf.inspection.assertStable();
    writeRunWitness(draftDir, meta.draft_id, preIdentityHash, pf.inputRecords, false, outTree);
  }

  const identity: PackageIdentity = pureHashes === undefined ? { ...preIdentity, out_tree: outTree } : preIdentity;
  const { pkg_id, hashes } = pureHashes ?? computePackageHashesAndId(identity);
  const alloc = pureAllocation ?? allocateShortStoreDirName(pf.storeDir, meta.slug, pkg_id);
  const existing = alloc.existingMatchPath;
  let manifest = cached ?? (existing === undefined ? undefined : readStoreManifest(existing));
  if (existing !== undefined && manifest !== undefined) {
    if (manifest.pkg_id !== pkg_id) {
      throw new WpkgError(EXIT_IO_OR_CORRUPT, "CORRUPT_MANIFEST", `Unexpected Package ID at ${existing}.`);
    }
    const record = pf.inspection.inspect(pf.caseDir, pkg_id, [existing, pkg_id], alloc.dirName);
    if (witnessUsed && !treesEqual(outTree, manifest.outputs)) {
      refuseResultConflict(pkg_id, { chain: [draftDir, pkg_id], outputs: outTree },
        { chain: [existing, pkg_id], outputs: manifest.outputs, resultId: record.resultId });
    }
  }

  if (pf.role === "build") {
    const archive = outTree.find((entry) => OUTBOUND_ARCHIVE.test(entry.path));
    if (archive !== undefined) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "BUILD_OUTPUT_ARCHIVE",
        `Build output out/${archive.path} is a packaged archive. Keep the expanded files and pack a Delivery instead.`,
      );
    }
  }

  const finalStoreDir = existing ?? path.join(pf.storeDir, alloc.dirName);
  let selfCheck: SelfCheck | undefined;
  if (manifest === undefined || fs.existsSync(path.join(draftDir, "check.py"))) {
    const stagingDir = fs.mkdtempSync(path.join(pf.storeDir, `.staging-${meta.slug}-${process.pid}-`));
    let stagingRemovable = false;
    try {
      // Never give a check writable paths to the Draft's witnessed bytes or the cached Store.
      const staged = stageDraftFiles(pf, stagingDir, cachePath === undefined ? pf.outDir : path.join(cachePath, "out"));
      const checkedRootFiles = fs.existsSync(path.join(stagingDir, "check.py"))
        ? ["spec.yaml", "README.md"].map((name) => {
          const file = path.join(stagingDir, name);
          return { file, digest: fs.existsSync(file) ? hashFileBytes(file).sha256 : undefined };
        })
        : [];
      selfCheck = runSelfCheckIfPresent(staged, input.env);
      assertDraftTreeRemovable(stagingDir, input.cwd);
      stagingRemovable = true;
      if (selfCheck !== undefined) assertDraftTreeRemovable(draftDir, input.cwd);
      removeTreeForce(staged.workDir);
      const candidate = PackageManifestSchema.parse({
        schema: "workdir-pkg-manifest/v5",
        pkg_id,
        identity,
        hashes,
        meta: {
          slug: meta.slug,
          created_at: new Date().toISOString(),
          created_host: os.hostname().toLowerCase(),
          origin_workdirs_root: pf.workdirsRoot,
          origin_case: path.basename(pf.caseDir),
          ...(meta.revised_from !== undefined ? { revised_from: meta.revised_from } : {}),
          ...(pf.runtime.gitBranch !== undefined ? { git_branch: pf.runtime.gitBranch } : {}),
          hermeticity: pf.hermeticity,
        },
        outputs: outTree,
        ...(selfCheck !== undefined ? { self_check: selfCheck } : {}),
      });
      try {
        verifySealedPackageIntegrity(stagingDir, candidate);
        for (const { file, digest } of checkedRootFiles) {
          const actual = fs.existsSync(file) ? hashFileBytes(file).sha256 : undefined;
          if (actual !== digest) {
            throw new WpkgError(EXIT_IO_OR_CORRUPT, "CORRUPT_STORE_ENTRY", `The check modified ${path.basename(file)}.`);
          }
        }
        if (fs.existsSync(path.join(stagingDir, "manifest.json"))) {
          throw new WpkgError(EXIT_IO_OR_CORRUPT, "CORRUPT_STORE_ENTRY", "Unexpected staged manifest.json.");
        }
      } catch (err) {
        if (selfCheck === undefined) throw err;
        throw new WpkgError(
          EXIT_DOCTOR_OR_CHECK,
          "SELF_CHECK_MUTATED_DRAFT",
          `Self-Check must leave the witnessed package files unchanged: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (manifest === undefined) {
        input.beforePublish?.(candidate, finalStoreDir);
        fs.writeFileSync(path.join(stagingDir, "manifest.json"), `${JSON.stringify(candidate, null, 2)}\n`, { flag: "wx" });
        const { hostId, observedAt } = pf.inspection;
        pf.inspection.commit();
        if (hostId !== undefined) {
          const evidence = buildRecordEvidence(stagingDir, candidate, {
            hostId, project: path.basename(path.dirname(pf.caseDir)), case: path.basename(pf.caseDir), dirName: alloc.dirName,
          }, new Map(pf.inspection.records.map(record => [record.pkgId, record])), observedAt);
          installEvidence(recordEvidencePath(pf.caseDir, alloc.dirName), evidence);
        }
        fs.renameSync(stagingDir, finalStoreDir);
        manifest = candidate;
      }
    } catch (err) {
      if (err instanceof WpkgError) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "SEAL_FAILED",
        `Failed to seal Draft "${meta.draft_id}" into ${finalStoreDir}: ${reason}`,
        { draftId: meta.draft_id, finalStoreDir },
      );
    } finally {
      if (!stagingRemovable) assertDraftTreeRemovable(stagingDir, input.cwd);
      removeTreeForce(stagingDir);
    }
  }
  if (existing !== undefined && manifest !== undefined) {
    pf.inspection.assertStable();
    input.beforePublish?.(manifest, finalStoreDir);
  }

  removeTreeForce(draftDir);
  const result = SealResultSchema.parse({
    status: existing === undefined ? "sealed" : "reused",
    pkgId: pkg_id,
    dirName: alloc.dirName,
    storeDir: finalStoreDir,
    caseDir: pf.caseDir,
    draftId: meta.draft_id,
    manifest,
    depth,
    witnessUsed,
    cacheHit: cachePath !== undefined,
    ...(selfCheck !== undefined ? { selfCheck } : {}),
  });
  if (recipeRan && input.sourceUse !== "manifest-only") recordDraftSourceUse(pf);
  return result;
}
