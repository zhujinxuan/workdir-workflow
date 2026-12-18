import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import { DeliveryYamlSchema } from "../schemas/delivery.ts";
import {
  PackageManifestSchema,
  PackageSlugSchema,
  type PackageManifest,
  type PackageSlug,
  type Sha256Prefixed,
} from "../schemas/package.ts";
import { validateProjectName } from "./case.ts";
import { readSlotSnapshot, resolveSlotStorage } from "./current-slot.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy, isFrozenLegacyDir } from "./freeze.ts";
import { stripSha256Prefix } from "./hash.ts";
import { relativeWithin } from "./path-containment.ts";
import { checkProjectBinding, projectBindingPath } from "./record-evidence.ts";
import { assertCompatiblePackageClosures, RecordInspection } from "./records.ts";

export interface ResolvedPackageRef {
  readonly pkgId: Sha256Prefixed;
  readonly dirName: string;
  readonly pkgDir: string;
  readonly manifest: PackageManifest;
}

export interface CrossCasePackageMatch extends ResolvedPackageRef {
  readonly caseDir: string;
}

export function locatePackageCase(pkg: ResolvedPackageRef): CrossCasePackageMatch {
  return { ...pkg, caseDir: path.resolve(pkg.pkgDir, "..", "..") };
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
  const resolved = caseOption === undefined ? findCaseAncestor(cwd) : path.resolve(cwd, caseOption);
  if (resolved === undefined) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "CASE_NOT_FOUND",
      `No Case directory (containing store/ and drafts/) found from "${cwd}". Pass --case <dir> or run inside a Case directory.`,
      { cwd },
    );
  }
  assertNotFrozenLegacy([resolved, path.join(resolved, "store"), path.join(resolved, "drafts")], cwd);
  if (caseOption !== undefined && !isCaseDirectory(resolved)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "INVALID_CASE_DIR",
      `Path "${resolved}" is not a valid Case directory (expected store/ and drafts/ subdirectories).`,
      { caseDir: resolved },
    );
  }
  return resolved;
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

function readDeliveryBinding(projectDir: string, deliveryFolder: string) {
  const folder = assertSafeSingleFolderName(deliveryFolder, "delivery");
  const deliveryYamlPath = path.join(path.resolve(projectDir), "deliveries", folder, "delivery.yaml");
  assertNotFrozenLegacy([deliveryYamlPath], projectDir);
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
  return { pkgId: parsed.data.build.pkg_id, base: path.dirname(deliveryYamlPath), relpath: parsed.data.build.relpath,
    key: { kind: "delivery", name: folder, generation: folder } };
}

function readSlotBinding(projectDir: string, slotName: string) {
  const slot = assertSafeSingleFolderName(slotName, "current slot");
  if (slot === "assets") {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "RETIRED_REGISTRY_ASSETS",
      `Refused: "registry/assets/" is retired in wpkg v5. Use official Source packages and registry/current/<slot>/ instead.`,
      { slot },
    );
  }
  const slotDir = path.join(path.resolve(projectDir), "registry", "current", slot);
  const slotYamlPath = path.join(slotDir, "slot.yaml");
  const storage = resolveSlotStorage(slotDir);
  assertNotFrozenLegacy([storage === undefined ? slotYamlPath : path.join(storage.dir, "slot.yaml")], projectDir);
  const snapshot = readSlotSnapshot(slotDir, storage);
  if (snapshot === undefined) {
    throw new WpkgError(EXIT_PRECONDITION, "SLOT_NOT_FOUND", `Current slot "${slot}" not found at ${slotYamlPath}.`, { slot, slotYamlPath });
  }
  return { pkgId: snapshot.slotData.pkg_id, base: slotDir, relpath: snapshot.slotData.pkg_relpath,
    key: { kind: "current", name: slot, generation: storage?.kind === "managed" ? path.basename(storage.dir) : snapshot.slotData.updated_at } };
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
    if (isFrozenLegacyDir(pkgDir)) {
      if (pkgRef === entry.name) assertNotFrozenLegacy([pkgDir], storeDir);
      continue;
    }
    if (hexPrefix === undefined && entry.name !== pkgRef) continue;
    const manifestPath = path.join(pkgDir, "manifest.json");
    if (!fs.lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) continue;
    let manifest: PackageManifest;
    try {
      manifest = readStoreManifest(pkgDir);
    } catch (error) {
      // Do not let an unrelated malformed manifest disable the entire Case.
      const suffix = /-([a-f0-9]{8,64})$/.exec(entry.name)?.[1];
      if (error instanceof WpkgError && (error.code === "MANIFEST_CORRUPT_JSON" || error.code === "INVALID_MANIFEST_SCHEMA") &&
          hexPrefix && (!suffix || !(hexPrefix.startsWith(suffix) || suffix.startsWith(hexPrefix)))) continue;
      throw error;
    }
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

export function isProjectPackageRef(pkgRef: string): boolean {
  return pkgRef.startsWith("delivery:") || pkgRef.startsWith("current:");
}

function resolveProjectBinding(projectDir: string, pkgRef: string, checkOutput?: (out: string) => void, leases?: DisposableStack): CrossCasePackageMatch {
  const delivery = pkgRef.startsWith("delivery:");
  const { pkgId, base, relpath, key } = delivery
    ? readDeliveryBinding(projectDir, pkgRef.slice("delivery:".length))
    : readSlotBinding(projectDir, pkgRef.slice("current:".length));
  const out = path.resolve(base, relpath);
  const parts = relativeWithin(projectDir, out)?.split(path.sep);
  const pkgDir = path.dirname(out);
  const store = path.dirname(pkgDir);
  const caseDir = path.dirname(store);
  assertNotFrozenLegacy([out, path.join(pkgDir, "manifest.json")], projectDir);
  if (parts?.length !== 4 || parts[1] !== "store" || parts[3] !== "out" || path.relative(base, out).split(path.sep).join("/") !== relpath ||
      ![caseDir, store, pkgDir].every(dir => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) ||
      !fs.lstatSync(path.join(pkgDir, "manifest.json"), { throwIfNoEntry: false })?.isFile()) {
    throw new WpkgError(EXIT_PRECONDITION, "PROJECT_BINDING_MISSING", `Missing exact location for ${pkgRef}: ${out}.`, { pkgRef, pkgId, out });
  }
  const manifest = readStoreManifest(pkgDir);
  if (manifest.pkg_id !== pkgId || (delivery ? manifest.identity.role !== "build" : manifest.identity.role === "verify")) {
    throw new WpkgError(EXIT_PRECONDITION, "PROJECT_BINDING_DRIFT", `Recorded ${pkgRef} does not match ${out}.`, { pkgRef, pkgId, out, actualPkgId: manifest.pkg_id });
  }
  checkOutput?.(out);
  const dirName = path.basename(pkgDir);
  const chain = [pkgRef, pkgId];
  const inspection = RecordInspection.forUse(undefined, leases);
  const { recordId } = inspection.inspect(caseDir, pkgId, chain, dirName);
  inspection.assertStable();
  checkProjectBinding(projectBindingPath(projectDir, key), { ...key, pkgId, recordId, relpath }, chain);
  return { pkgId, caseDir, pkgDir, dirName, manifest };
}

function assertNotRetiredPackageRef(pkgRef: string): void {
  if (pkgRef.includes("registry/assets") || pkgRef.includes("registry\\assets")) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "RETIRED_REGISTRY_ASSETS",
      `Refused: "registry/assets/" is retired in wpkg v5.`,
      { pkgRef },
    );
  }
}

export function resolveProjectPkgRef(
  projectDir: string,
  pkgRef: string,
  preferredCaseDir?: string,
  checkOutput?: (out: string) => void,
  leases?: DisposableStack,
): ResolvedPackageRef {
  const resolvedProject = path.resolve(projectDir);
  assertNotFrozenLegacy([resolvedProject], resolvedProject);

  assertNotRetiredPackageRef(pkgRef);
  if (isProjectPackageRef(pkgRef)) return resolveProjectBinding(resolvedProject, pkgRef, checkOutput, leases);
  const effectiveRef = pkgRef;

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
  const selected = selectPreferredPackageCopy(onlyGroup, preferredCaseDir);
  // Check the selected Link target before inventory diagnoses missing files as
  // corruption. Other copies and the full closure still require verification.
  if (checkOutput) {
    const out = path.join(selected.pkgDir, "out");
    assertNotFrozenLegacy([out], resolvedProject);
    checkOutput(out);
  }
  const candidates = preferredCaseDir !== undefined && locatePackageCase(selected).caseDir === path.resolve(preferredCaseDir)
    ? [selected] : onlyGroup;
  assertCompatiblePackageClosures(candidates.map(pkg => ({ name: pkgRef, pkg: locatePackageCase(pkg) })), undefined, undefined, leases);
  return selected;
}

export function resolvePkgRef(
  caseDir: string,
  pkgRef: string,
  projectDir?: string,
  leases?: DisposableStack,
): ResolvedPackageRef {
  const resolvedCaseDir = path.resolve(caseDir);
  assertNotFrozenLegacy([resolvedCaseDir], resolvedCaseDir);

  assertNotRetiredPackageRef(pkgRef);

  const inferredProjectDir =
    projectDir !== undefined ? path.resolve(projectDir) : path.dirname(resolvedCaseDir);

  if (isProjectPackageRef(pkgRef)) {
    return resolveProjectPkgRef(inferredProjectDir, pkgRef, resolvedCaseDir, undefined, leases);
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
      return resolveProjectPkgRef(inferredProjectDir, pkgRef, resolvedCaseDir, undefined, leases);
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

function listProjectsInRoot(workdirsRoot: string): string[] {
  if (!isDirectory(workdirsRoot)) {
    return [];
  }
  return fs.readdirSync(workdirsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => path.join(workdirsRoot, entry.name))
    .filter((projectDir) => !isFrozenLegacyDir(projectDir))
    .sort(comparePosix);
}

export function listCasesInRoot(workdirsRoot: string): string[] {
  return listProjectsInRoot(workdirsRoot).flatMap(listProjectCases);
}

export function isMissingProjectPackageRef(err: unknown): boolean {
  return err instanceof WpkgError && (err.code === "PKG_NOT_FOUND" ||
    err.code === "DELIVERY_NOT_FOUND" || err.code === "SLOT_NOT_FOUND");
}

export function findPkgMatchesAcrossRoot(
  workdirsRoot: string,
  pkgRef: string,
  projectFilter?: string,
  leases?: DisposableStack,
): CrossCasePackageMatch[] {
  const resolvedRoot = path.resolve(workdirsRoot);
  assertNotFrozenLegacy([resolvedRoot], resolvedRoot);

  assertNotRetiredPackageRef(pkgRef);
  const projects: string[] = [];
  if (projectFilter !== undefined) {
    validateProjectName(projectFilter);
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
    projects.push(projectDir);
  } else {
    projects.push(...listProjectsInRoot(resolvedRoot));
  }

  const matches: CrossCasePackageMatch[] = [];
  const projectRef = isProjectPackageRef(pkgRef);
  const prefix = projectRef ? undefined : parseHexPrefixOrDirName(pkgRef);
  for (const projectDir of projects) {
    if (projectRef) {
      try {
        matches.push(resolveProjectBinding(projectDir, pkgRef, undefined, leases));
      } catch (err) {
        if (projectFilter !== undefined || !isMissingProjectPackageRef(err)) throw err;
      }
      continue;
    }
    for (const caseDir of listProjectCases(projectDir)) {
      for (const pkg of scanStoreMatches(path.join(caseDir, "store"), pkgRef, prefix)) {
        matches.push({ ...pkg, caseDir });
      }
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
  leases?: DisposableStack,
): CrossCasePackageMatch {
  const matches = findPkgMatchesAcrossRoot(workdirsRoot, pkgRef, projectFilter, leases);
  if (matches.length > 1) {
    if (isProjectPackageRef(pkgRef)) {
      throw new WpkgError(EXIT_USAGE_OR_FREEZE, "AMBIGUOUS_PKG_REF", `Select a Project for ${pkgRef}.`, {
        pkgRef, matches: matches.map(({ caseDir, pkgId, dirName }) => ({ caseDir, pkgId, dirName })),
      });
    }
    assertCompatiblePackageClosures(matches.map(pkg => ({ name: pkgRef, pkg })), undefined, undefined, leases);
  }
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
