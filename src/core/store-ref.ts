import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import { DeliveryYamlSchema, SlotYamlSchema } from "../schemas/delivery.ts";
import {
  PackageManifestSchema,
  PackageSlugSchema,
  type PackageManifest,
  type PackageSlug,
  type Sha256Prefixed,
} from "../schemas/package.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy, isFrozenLegacyDir } from "./freeze.ts";
import { stripSha256Prefix } from "./hash.ts";

export const BLOBS_DIR_NAME = ".wpkg-blobs";

export interface ResolvedPackageRef {
  readonly pkgId: Sha256Prefixed;
  readonly dirName: string;
  readonly pkgDir: string;
  readonly manifest: PackageManifest;
}

export interface CrossCasePackageMatch extends ResolvedPackageRef {
  readonly caseDir: string;
}

export function assertValidSlug(slug: string): PackageSlug {
  const parsed = PackageSlugSchema.safeParse(slug);
  if (!parsed.success) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_SLUG",
      `Invalid package slug "${slug}": ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      { slug },
    );
  }
  return parsed.data;
}

export function isDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function isCaseDirectory(dirPath: string): boolean {
  return isDirectory(path.join(dirPath, "store")) && isDirectory(path.join(dirPath, "drafts"));
}

export function findCaseAncestor(startDir: string): string | undefined {
  let current = path.resolve(startDir);
  const { root } = path.parse(current);
  while (true) {
    assertNotFrozenLegacy([current], startDir);
    if (isCaseDirectory(current)) {
      return current;
    }
    if (current === root) {
      return undefined;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

export function resolveCaseDir(caseOption: string | undefined, cwd: string): string {
  if (caseOption !== undefined) {
    const resolved = path.resolve(cwd, caseOption);
    assertNotFrozenLegacy([resolved], cwd);
    if (!isCaseDirectory(resolved)) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "INVALID_CASE_DIR",
        `Path "${resolved}" is not a valid Case directory (expected store/ and drafts/ subdirectories).`,
        { caseDir: resolved },
      );
    }
    return resolved;
  }

  const found = findCaseAncestor(cwd);
  if (found !== undefined) {
    return found;
  }

  throw new WpkgError(
    EXIT_PRECONDITION,
    "CASE_NOT_FOUND",
    `No Case directory (containing store/ and drafts/) found from "${cwd}". Pass --case <dir> or run inside a Case directory.`,
    { cwd },
  );
}

export function readStoreManifest(pkgDir: string): PackageManifest {
  const manifestPath = path.join(pkgDir, "manifest.json");
  let rawText: string;
  try {
    rawText = fs.readFileSync(manifestPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "MANIFEST_READ_ERROR",
      `Failed to read manifest.json at ${manifestPath}: ${reason}`,
      { manifestPath },
    );
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "MANIFEST_CORRUPT_JSON",
      `Invalid JSON in manifest.json at ${manifestPath}: ${reason}`,
      { manifestPath },
    );
  }

  const parsed = PackageManifestSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "INVALID_MANIFEST_SCHEMA",
      `Invalid manifest.json schema at ${manifestPath}: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
      { manifestPath, issues: parsed.error.issues },
    );
  }
  return parsed.data;
}

function comparePosix(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function assertSafeSingleFolderName(name: string, label: string): string {
  const trimmed = name.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_PKG_REF",
      `Invalid ${label} name "${name}": must be a single folder name without path separators.`,
      { name, label },
    );
  }
  return name;
}

function readDeliveryPkgId(projectDir: string, deliveryFolder: string): Sha256Prefixed {
  const folder = assertSafeSingleFolderName(deliveryFolder, "delivery");
  const deliveryYamlPath = path.join(path.resolve(projectDir), "deliveries", folder, "delivery.yaml");
  if (!fs.existsSync(deliveryYamlPath)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "DELIVERY_NOT_FOUND",
      `Delivery "${folder}" not found at ${deliveryYamlPath}.`,
      { deliveryFolder: folder, deliveryYamlPath },
    );
  }
  let rawYaml: unknown;
  try {
    rawYaml = YAML.parse(fs.readFileSync(deliveryYamlPath, "utf8"));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "DELIVERY_YAML_CORRUPT",
      `Failed to parse delivery.yaml at ${deliveryYamlPath}: ${reason}`,
      { deliveryYamlPath },
    );
  }
  const parsed = DeliveryYamlSchema.safeParse(rawYaml);
  if (!parsed.success) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "INVALID_DELIVERY_YAML",
      `Invalid delivery.yaml schema at ${deliveryYamlPath}: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
      { deliveryYamlPath, issues: parsed.error.issues },
    );
  }
  return parsed.data.build.pkg_id;
}

function readSlotPkgId(projectDir: string, slotName: string): Sha256Prefixed {
  const slot = assertSafeSingleFolderName(slotName, "current slot");
  if (slot === "assets") {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "RETIRED_REGISTRY_ASSETS",
      `Refused: "registry/assets/" is retired in wpkg v5. Use official Source packages and registry/current/<slot>/ instead.`,
      { slot },
    );
  }
  const slotYamlPath = path.join(path.resolve(projectDir), "registry", "current", slot, "slot.yaml");
  if (!fs.existsSync(slotYamlPath)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "SLOT_NOT_FOUND",
      `Current slot "${slot}" not found at ${slotYamlPath}.`,
      { slot, slotYamlPath },
    );
  }
  let rawYaml: unknown;
  try {
    rawYaml = YAML.parse(fs.readFileSync(slotYamlPath, "utf8"));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "SLOT_YAML_CORRUPT",
      `Failed to parse slot.yaml at ${slotYamlPath}: ${reason}`,
      { slotYamlPath },
    );
  }
  const parsed = SlotYamlSchema.safeParse(rawYaml);
  if (!parsed.success) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "INVALID_SLOT_YAML",
      `Invalid slot.yaml schema at ${slotYamlPath}: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
      { slotYamlPath, issues: parsed.error.issues },
    );
  }
  return parsed.data.pkg_id;
}

function parseHexPrefixOrDirName(pkgRef: string): string | undefined {
  if (pkgRef.startsWith("sha256:")) {
    const rest = pkgRef.slice("sha256:".length).toLowerCase();
    if (!/^[0-9a-f]{4,64}$/.test(rest)) {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "INVALID_PKG_REF",
        `Invalid package reference "${pkgRef}": sha256: prefix must have 4..64 lowercase/uppercase hex characters.`,
        { pkgRef },
      );
    }
    return rest;
  }
  if (/^[0-9a-fA-F]+$/.test(pkgRef)) {
    if (pkgRef.length < 4 || pkgRef.length > 64) {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "INVALID_PKG_REF",
        `Invalid package reference "${pkgRef}": hex prefix must be 4..64 characters.`,
        { pkgRef },
      );
    }
    return pkgRef.toLowerCase();
  }
  return undefined;
}

function scanStoreMatches(
  storeDir: string,
  pkgRef: string,
  hexPrefix: string | undefined,
): ResolvedPackageRef[] {
  const matches: ResolvedPackageRef[] = [];
  const entries = fs.readdirSync(storeDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".staging-")) {
      continue;
    }
    const pkgDir = path.join(storeDir, entry.name);
    const manifestPath = path.join(pkgDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      continue;
    }
    const manifest = readStoreManifest(pkgDir);
    const fullHex = stripSha256Prefix(manifest.pkg_id);
    const isMatch =
      hexPrefix !== undefined ? fullHex.startsWith(hexPrefix) : entry.name === pkgRef;
    if (isMatch) {
      matches.push({
        pkgId: manifest.pkg_id,
        dirName: entry.name,
        pkgDir,
        manifest,
      });
    }
  }
  return matches;
}

export function listProjectCases(projectDir: string): string[] {
  const resolvedProject = path.resolve(projectDir);
  assertNotFrozenLegacy([resolvedProject], resolvedProject);
  if (!isDirectory(resolvedProject)) {
    return [];
  }
  const entries = fs.readdirSync(resolvedProject, { withFileTypes: true });
  const caseDirs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name === "deliveries" || entry.name === "registry" || entry.name.startsWith(".")) {
      continue;
    }
    const candidate = path.join(resolvedProject, entry.name);
    if (isFrozenLegacyDir(candidate)) {
      continue;
    }
    if (isCaseDirectory(candidate)) {
      caseDirs.push(candidate);
    }
  }
  caseDirs.sort((a, b) => comparePosix(path.basename(a), path.basename(b)));
  return caseDirs;
}

export function findAllProjectPkgMatches(
  projectDir: string,
  pkgId: Sha256Prefixed,
): ResolvedPackageRef[] {
  const hex = stripSha256Prefix(pkgId);
  const caseDirs = listProjectCases(projectDir);
  const results: ResolvedPackageRef[] = [];
  for (const caseDir of caseDirs) {
    const storeDir = path.join(caseDir, "store");
    if (!isDirectory(storeDir)) {
      continue;
    }
    results.push(...scanStoreMatches(storeDir, pkgId, hex));
  }
  return results;
}

function selectPreferredPackageCopy(
  copies: readonly ResolvedPackageRef[],
  preferredCaseDir?: string,
): ResolvedPackageRef {
  if (preferredCaseDir !== undefined) {
    const resolvedPreferred = path.resolve(preferredCaseDir);
    const preferredMatch = copies.find(
      (c) => path.resolve(c.pkgDir, "..", "..") === resolvedPreferred,
    );
    if (preferredMatch !== undefined) {
      return preferredMatch;
    }
  }
  const originMatch = copies.find(
    (c) => path.basename(path.resolve(c.pkgDir, "..", "..")) === c.manifest.meta.origin_case,
  );
  if (originMatch !== undefined) {
    return originMatch;
  }
  const first = copies[0];
  if (first === undefined) {
    throw new WpkgError(EXIT_PRECONDITION, "PKG_NOT_FOUND", "No matching package copy found.");
  }
  return first;
}

export function resolveProjectPkgRef(
  projectDir: string,
  pkgRef: string,
  preferredCaseDir?: string,
): ResolvedPackageRef {
  const resolvedProject = path.resolve(projectDir);
  assertNotFrozenLegacy([resolvedProject], resolvedProject);

  if (pkgRef.includes("registry/assets") || pkgRef.includes("registry\\assets")) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "RETIRED_REGISTRY_ASSETS",
      `Refused: "registry/assets/" is retired in wpkg v5.`,
      { pkgRef },
    );
  }

  let effectiveRef = pkgRef;
  if (pkgRef.startsWith("delivery:")) {
    effectiveRef = readDeliveryPkgId(resolvedProject, pkgRef.slice("delivery:".length));
  } else if (pkgRef.startsWith("current:")) {
    effectiveRef = readSlotPkgId(resolvedProject, pkgRef.slice("current:".length));
  }

  const hexPrefix = parseHexPrefixOrDirName(effectiveRef);
  const caseDirs = listProjectCases(resolvedProject);
  const matchesByPkgId = new Map<Sha256Prefixed, ResolvedPackageRef[]>();

  for (const caseDir of caseDirs) {
    const storeDir = path.join(caseDir, "store");
    if (!isDirectory(storeDir)) {
      continue;
    }
    for (const match of scanStoreMatches(storeDir, effectiveRef, hexPrefix)) {
      const existing = matchesByPkgId.get(match.pkgId);
      if (existing !== undefined) {
        existing.push(match);
      } else {
        matchesByPkgId.set(match.pkgId, [match]);
      }
    }
  }

  if (matchesByPkgId.size === 0) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PKG_NOT_FOUND",
      `No package matching "${pkgRef}" found across Cases in ${resolvedProject}.`,
      { pkgRef, effectiveRef, projectDir: resolvedProject },
    );
  }

  if (matchesByPkgId.size > 1) {
    const distinct = [...matchesByPkgId.values()].map((list) => selectPreferredPackageCopy(list));
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "AMBIGUOUS_PKG_REF",
      `Ambiguous package reference "${pkgRef}" matched ${distinct.length} distinct packages: ${distinct
        .map((m) => `${m.dirName} (${m.pkgId})`)
        .join(", ")}.`,
      {
        pkgRef,
        matches: distinct.map((m) => ({ dirName: m.dirName, pkgId: m.pkgId })),
      },
    );
  }

  const onlyGroup = [...matchesByPkgId.values()][0];
  if (onlyGroup === undefined) {
    throw new WpkgError(EXIT_PRECONDITION, "PKG_NOT_FOUND", `No package matching "${pkgRef}" found.`);
  }
  return selectPreferredPackageCopy(onlyGroup, preferredCaseDir);
}

export function resolvePkgRef(
  caseDir: string,
  pkgRef: string,
  projectDir?: string,
): ResolvedPackageRef {
  const resolvedCaseDir = path.resolve(caseDir);
  assertNotFrozenLegacy([resolvedCaseDir], resolvedCaseDir);

  if (pkgRef.includes("registry/assets") || pkgRef.includes("registry\\assets")) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "RETIRED_REGISTRY_ASSETS",
      `Refused: "registry/assets/" is retired in wpkg v5.`,
      { pkgRef },
    );
  }

  const inferredProjectDir =
    projectDir !== undefined ? path.resolve(projectDir) : path.dirname(resolvedCaseDir);

  if (pkgRef.startsWith("delivery:") || pkgRef.startsWith("current:")) {
    return resolveProjectPkgRef(inferredProjectDir, pkgRef, resolvedCaseDir);
  }

  const storeDir = path.join(resolvedCaseDir, "store");
  if (!isDirectory(storeDir)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "INVALID_CASE_DIR",
      `Store directory not found at ${storeDir}.`,
      { caseDir: resolvedCaseDir, storeDir },
    );
  }

  const hexPrefix = parseHexPrefixOrDirName(pkgRef);
  const matches = scanStoreMatches(storeDir, pkgRef, hexPrefix);

  if (matches.length === 0) {
    if (projectDir !== undefined) {
      return resolveProjectPkgRef(inferredProjectDir, pkgRef, resolvedCaseDir);
    }
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PKG_NOT_FOUND",
      `No package matching "${pkgRef}" found in ${storeDir}.`,
      { pkgRef, storeDir },
    );
  }
  if (matches.length > 1) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "AMBIGUOUS_PKG_REF",
      `Ambiguous package reference "${pkgRef}" matched ${matches.length} packages: ${matches
        .map((m) => `${m.dirName} (${m.pkgId})`)
        .join(", ")}.`,
      {
        pkgRef,
        matches: matches.map((m) => ({ dirName: m.dirName, pkgId: m.pkgId })),
      },
    );
  }

  const matched = matches[0];
  if (matched === undefined) {
    throw new WpkgError(EXIT_PRECONDITION, "PKG_NOT_FOUND", `No package matching "${pkgRef}" found.`);
  }
  return matched;
}

export function listCasesInProject(projectDir: string): string[] {
  if (!isDirectory(projectDir) || isFrozenLegacyDir(projectDir)) {
    return [];
  }
  const cases: string[] = [];
  for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const candidate = path.join(projectDir, entry.name);
    if (isFrozenLegacyDir(candidate)) {
      continue;
    }
    if (isCaseDirectory(candidate)) {
      cases.push(candidate);
    }
  }
  cases.sort((a, b) => a.localeCompare(b));
  return cases;
}

export function listCasesInRoot(workdirsRoot: string): string[] {
  if (!isDirectory(workdirsRoot)) {
    return [];
  }
  const cases: string[] = [];
  for (const entry of fs.readdirSync(workdirsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === BLOBS_DIR_NAME || entry.name.startsWith(".")) {
      continue;
    }
    const projectDir = path.join(workdirsRoot, entry.name);
    if (isFrozenLegacyDir(projectDir)) {
      continue;
    }
    cases.push(...listCasesInProject(projectDir));
  }
  cases.sort((a, b) => a.localeCompare(b));
  return cases;
}

export function findPkgMatchesAcrossRoot(
  workdirsRoot: string,
  pkgRef: string,
  projectFilter?: string,
): CrossCasePackageMatch[] {
  const resolvedRoot = path.resolve(workdirsRoot);
  assertNotFrozenLegacy([resolvedRoot], resolvedRoot);

  let caseDirs: string[];
  if (projectFilter !== undefined) {
    const trimmed = projectFilter.trim();
    if (
      trimmed.length === 0 ||
      trimmed !== projectFilter ||
      projectFilter === "." ||
      projectFilter === ".." ||
      projectFilter.includes("/") ||
      projectFilter.includes("\\") ||
      projectFilter.includes("\0")
    ) {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "INVALID_PROJECT",
        `Invalid project name "${projectFilter}": must be a non-empty single directory name without path separators.`,
        { project: projectFilter },
      );
    }
    const projectDir = path.join(resolvedRoot, projectFilter);
    assertNotFrozenLegacy([projectDir], resolvedRoot);
    if (!isDirectory(projectDir)) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "PROJECT_NOT_FOUND",
        `Project directory "${projectFilter}" does not exist under ${resolvedRoot}.`,
        { project: projectFilter, workdirsRoot: resolvedRoot },
      );
    }
    caseDirs = listCasesInProject(projectDir);
  } else {
    caseDirs = listCasesInRoot(resolvedRoot);
  }

  const matches: CrossCasePackageMatch[] = [];
  for (const caseDir of caseDirs) {
    try {
      const resolved = resolvePkgRef(caseDir, pkgRef);
      matches.push({ ...resolved, caseDir });
    } catch (err) {
      if (err instanceof WpkgError && err.code === "PKG_NOT_FOUND") {
        continue;
      }
      throw err;
    }
  }

  if (matches.length === 0) {
    const scopeLabel =
      projectFilter !== undefined
        ? `project "${projectFilter}" under ${resolvedRoot}`
        : `Cases under ${resolvedRoot}`;
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PKG_NOT_FOUND",
      `No package matching "${pkgRef}" found across ${scopeLabel}.`,
      { pkgRef, workdirsRoot: resolvedRoot, ...(projectFilter !== undefined ? { project: projectFilter } : {}) },
    );
  }

  const distinctIds = new Set(matches.map((m) => m.pkgId));
  if (distinctIds.size > 1) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "AMBIGUOUS_PKG_REF",
      `Ambiguous package reference "${pkgRef}" matched multiple distinct packages under ${resolvedRoot}: ${Array.from(
        distinctIds,
      ).join(", ")}.`,
      { pkgRef, pkgIds: Array.from(distinctIds) },
    );
  }

  return matches;
}

export function resolvePkgRefAcrossRoot(
  workdirsRoot: string,
  pkgRef: string,
  projectFilter?: string,
): CrossCasePackageMatch {
  const matches = findPkgMatchesAcrossRoot(workdirsRoot, pkgRef, projectFilter);
  const originMatch = matches.find(
    (m) => path.basename(m.caseDir) === m.manifest.meta.origin_case,
  );
  const chosen = originMatch ?? matches[0];
  if (chosen === undefined) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PKG_NOT_FOUND",
      `No package matching "${pkgRef}" found across ${workdirsRoot}.`,
    );
  }
  return chosen;
}
