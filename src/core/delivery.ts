import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import YAML from "yaml";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import {
  AttachVerifyResultSchema,
  DeliveryDispatchSchema,
  DeliverResultSchema,
  DeliveryYamlSchema,
  DispatchResultSchema,
  MAX_DELIVERY_FOLDER_LENGTH,
  PackDeliveryResultSchema,
  PackFormatSchema,
  RepairLinksResultSchema,
  RetitleResultSchema,
  SlotListResultSchema,
  SlotSetResultSchema,
  SlotSlugSchema,
  SlotYamlSchema,
  TimelineEntrySchema,
  type AttachVerifyResult,
  type DeliverResult,
  type DeliveryDispatch,
  type DeliveryYaml,
  type DispatchResult,
  type PackDeliveryResult,
  type PackFormat,
  type RepairLinkItem,
  type RepairLinksResult,
  type RetitleResult,
  type SlotListItem,
  type SlotListResult,
  type SlotSetResult,
  type SlotYaml,
  type TimelineEntry,
} from "../schemas/delivery.ts";
import type { Sha256Prefixed } from "../schemas/package.ts";
import { formatLocalDatePrefix } from "./case.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { hashFileBytes, stripSha256Prefix } from "./hash.ts";
import { createDirectoryLink, isDirectoryLink, replaceDirectoryLink } from "./links.ts";
import {
  findAllProjectPkgMatches,
  isCaseDirectory,
  listProjectCases,
  readStoreManifest,
  resolveProjectPkgRef,
} from "./store.ts";

const WINDOWS_INVALID_FILENAME_CHARS = /[<>:"/\\|?*\x00-\x1f]/;

function isDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function assertNoRetiredRegistryAssetsRef(rawPathOrRef: string): void {
  const normalized = rawPathOrRef.replaceAll("\\", "/").toLowerCase();
  if (
    normalized === "registry/assets" ||
    normalized.includes("/registry/assets") ||
    normalized.startsWith("registry/assets/")
  ) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "RETIRED_REGISTRY_ASSETS",
      `Refused: "registry/assets/" is retired in wpkg v5. Use official Source packages and registry/current/<slot>/ instead.`,
      { input: rawPathOrRef },
    );
  }
}

function isProjectDirectory(dirPath: string): boolean {
  if (isDirectory(path.join(dirPath, "deliveries")) || isDirectory(path.join(dirPath, "registry"))) {
    return true;
  }
  if (!isDirectory(dirPath)) {
    return false;
  }
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    if (isCaseDirectory(path.join(dirPath, entry.name))) {
      return true;
    }
  }
  return false;
}

export function resolveProjectDir(
  projectOption: string | undefined,
  cwd: string,
  config: WpkgConfig,
): string {
  assertNoRetiredRegistryAssetsRef(cwd);

  if (projectOption !== undefined) {
    const trimmed = projectOption.trim();
    if (trimmed.length === 0) {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "INVALID_PROJECT",
        "Project option cannot be empty.",
        { project: projectOption },
      );
    }
    assertNoRetiredRegistryAssetsRef(trimmed);

    const isPathLike =
      path.isAbsolute(trimmed) ||
      trimmed.includes("/") ||
      trimmed.includes("\\") ||
      trimmed === "." ||
      trimmed === "..";

    let candidate: string;
    if (isPathLike) {
      candidate = path.resolve(cwd, trimmed);
    } else {
      const underRoot = path.join(path.resolve(config.defaultRoot), trimmed);
      const underCwd = path.resolve(cwd, trimmed);
      if (isDirectory(underRoot)) {
        candidate = underRoot;
      } else if (isDirectory(underCwd) && isProjectDirectory(underCwd)) {
        candidate = underCwd;
      } else {
        candidate = underRoot;
      }
    }

    assertNotFrozenLegacy([candidate], cwd);
    if (!isDirectory(candidate)) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "PROJECT_NOT_FOUND",
        `Project directory not found at "${candidate}".`,
        { project: projectOption, candidate },
      );
    }
    return candidate;
  }

  let current = path.resolve(cwd);
  const { root } = path.parse(current);
  while (true) {
    assertNotFrozenLegacy([current], cwd);
    if (isProjectDirectory(current)) {
      return current;
    }
    if (current === root) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  throw new WpkgError(
    EXIT_PRECONDITION,
    "PROJECT_NOT_FOUND",
    `No Project directory (containing deliveries/, registry/, or Case subdirectories) found from "${cwd}". Pass --project <name|path>.`,
    { cwd },
  );
}

export function toPosixRelPath(fromDir: string, toPath: string): string {
  return path.relative(fromDir, toPath).split(path.sep).join("/");
}

export function normalizeSingleFolderName(raw: string, errorCode: string, label: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== raw ||
    raw === "." ||
    raw === ".." ||
    raw.startsWith(".") ||
    WINDOWS_INVALID_FILENAME_CHARS.test(raw)
  ) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      errorCode,
      `Invalid ${label} "${raw}": must be a valid single folder name without path separators or reserved characters.`,
      { value: raw },
    );
  }
  return raw;
}

export function resolveDeliveryFolderName(rawFolder: string): string {
  const stripped = rawFolder.startsWith("delivery:")
    ? rawFolder.slice("delivery:".length)
    : rawFolder;
  return normalizeSingleFolderName(stripped, "INVALID_DELIVERY_FOLDER", "delivery folder");
}

export function readDeliveryYaml(deliveryYamlPath: string): DeliveryYaml {
  if (!fs.existsSync(deliveryYamlPath)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "DELIVERY_NOT_FOUND",
      `delivery.yaml not found at "${deliveryYamlPath}".`,
      { deliveryYamlPath },
    );
  }
  let rawText: string;
  try {
    rawText = fs.readFileSync(deliveryYamlPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "DELIVERY_READ_ERROR",
      `Failed to read delivery.yaml at "${deliveryYamlPath}": ${reason}`,
      { deliveryYamlPath },
    );
  }
  let rawYaml: unknown;
  try {
    rawYaml = YAML.parse(rawText);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "DELIVERY_YAML_CORRUPT",
      `Invalid YAML in delivery.yaml at "${deliveryYamlPath}": ${reason}`,
      { deliveryYamlPath },
    );
  }
  const parsed = DeliveryYamlSchema.safeParse(rawYaml);
  if (!parsed.success) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "INVALID_DELIVERY_YAML",
      `Invalid delivery.yaml schema at "${deliveryYamlPath}": ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
      { deliveryYamlPath, issues: parsed.error.issues },
    );
  }
  return parsed.data;
}

export function writeYamlAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, YAML.stringify(payload), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.rmSync(tmpPath, { force: true });
      }
    } catch {
      // ignore cleanup error
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "YAML_WRITE_ERROR",
      `Failed to write YAML file "${filePath}": ${reason}`,
      { filePath },
    );
  }
}

export interface DeliverBuildInput {
  readonly pkgRef: string;
  readonly slug: string;
  readonly projectOption?: string;
  readonly title?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: Date;
}

export function deliverBuild(input: DeliverBuildInput): DeliverResult {
  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  const slug = normalizeSingleFolderName(input.slug, "INVALID_DELIVERY_SLUG", "delivery slug");
  const now = input.now ?? new Date();
  const folderName = `${formatLocalDatePrefix(now)}-${slug}`;

  if (folderName.length > MAX_DELIVERY_FOLDER_LENGTH) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_DELIVERY_SLUG",
      `Delivery folder name "${folderName}" is ${folderName.length} chars, exceeding the ${MAX_DELIVERY_FOLDER_LENGTH}-character limit.`,
      { folderName, length: folderName.length, maxLength: MAX_DELIVERY_FOLDER_LENGTH },
    );
  }

  const resolved = resolveProjectPkgRef(projectDir, input.pkgRef);
  if (resolved.manifest.identity.role !== "build") {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_PACKAGE_ROLE",
      `Only "build" packages can be delivered; "${resolved.dirName}" (${resolved.pkgId}) has role "${resolved.manifest.identity.role}".`,
      { pkgRef: input.pkgRef, pkgId: resolved.pkgId, role: resolved.manifest.identity.role },
    );
  }

  const deliveriesDir = path.join(projectDir, "deliveries");
  const deliveryDir = path.join(deliveriesDir, folderName);
  if (fs.existsSync(deliveryDir)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "DELIVERY_ALREADY_EXISTS",
      `Delivery directory already exists: "${deliveryDir}".`,
      { deliveryDir, folderName },
    );
  }

  const targetOutDir = path.join(resolved.pkgDir, "out");
  const deliverableLink = path.join(deliveryDir, "deliverable");
  const deliveryYamlPath = path.join(deliveryDir, "delivery.yaml");

  const trimmedTitle = input.title?.trim();
  const deliveryData = DeliveryYamlSchema.parse({
    schema: "workdir-delivery/v5",
    ...(trimmedTitle !== undefined && trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
    created_at: now.toISOString(),
    build: {
      pkg_id: resolved.pkgId,
      relpath: toPosixRelPath(deliveryDir, targetOutDir),
    },
    verifications: [],
    dispatches: [],
  });

  fs.mkdirSync(deliveryDir, { recursive: true });
  let linkResult: { readonly kind: "symlink" | "junction"; readonly usedFallback: boolean };
  try {
    linkResult = createDirectoryLink(targetOutDir, deliverableLink, {
      ...(input.env !== undefined ? { env: input.env } : {}),
    });
    writeYamlAtomic(deliveryYamlPath, deliveryData);
  } catch (err) {
    try {
      if (fs.existsSync(deliveryDir)) {
        fs.rmSync(deliveryDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  return DeliverResultSchema.parse({
    projectDir,
    folderName,
    deliveryDir,
    deliveryYamlPath,
    deliverableLink,
    linkKind: linkResult.kind,
    usedFallback: linkResult.usedFallback,
    delivery: deliveryData,
  });
}

export interface AttachVerifyInput {
  readonly deliveryFolder: string;
  readonly verifyPkgRef: string;
  readonly name?: string;
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: Date;
}

export function attachVerify(input: AttachVerifyInput): AttachVerifyResult {
  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  const folderName = resolveDeliveryFolderName(input.deliveryFolder);
  const deliveryDir = path.join(projectDir, "deliveries", folderName);
  const deliveryYamlPath = path.join(deliveryDir, "delivery.yaml");
  const existing = readDeliveryYaml(deliveryYamlPath);

  const resolved = resolveProjectPkgRef(projectDir, input.verifyPkgRef);
  if (resolved.manifest.identity.role !== "verify") {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_PACKAGE_ROLE",
      `Only "verify" packages can be attached with attach-verify; "${resolved.dirName}" (${resolved.pkgId}) has role "${resolved.manifest.identity.role}".`,
      { pkgRef: input.verifyPkgRef, pkgId: resolved.pkgId, role: resolved.manifest.identity.role },
    );
  }

  const verificationName = normalizeSingleFolderName(
    input.name ?? resolved.dirName,
    "INVALID_VERIFICATION_NAME",
    "verification name",
  );

  if (existing.verifications.some((v) => v.name === verificationName)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "VERIFICATION_ALREADY_EXISTS",
      `Verification "${verificationName}" is already attached to delivery "${folderName}".`,
      { folderName, verificationName },
    );
  }

  const targetOutDir = path.join(resolved.pkgDir, "out");
  const verificationLink = path.join(deliveryDir, "verification", verificationName);
  const linkResult = createDirectoryLink(targetOutDir, verificationLink, {
    ...(input.env !== undefined ? { env: input.env } : {}),
  });

  const now = input.now ?? new Date();
  const updated = DeliveryYamlSchema.parse({
    ...existing,
    verifications: [
      ...existing.verifications,
      {
        name: verificationName,
        pkg_id: resolved.pkgId,
        relpath: toPosixRelPath(deliveryDir, targetOutDir),
        attached_at: now.toISOString(),
      },
    ],
  });

  writeYamlAtomic(deliveryYamlPath, updated);

  return AttachVerifyResultSchema.parse({
    projectDir,
    folderName,
    deliveryDir,
    verificationName,
    verificationLink,
    linkKind: linkResult.kind,
    usedFallback: linkResult.usedFallback,
    delivery: updated,
  });
}

function nextDispatchId(dispatches: readonly DeliveryDispatch[]): string {
  let maxNum = 0;
  for (const item of dispatches) {
    const parsed = Number.parseInt(item.id.slice(1), 10);
    if (Number.isFinite(parsed) && parsed > maxNum) {
      maxNum = parsed;
    }
  }
  return `d${String(maxNum + 1).padStart(2, "0")}`;
}

function assertNonEmptyTrimmed(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_USAGE",
      `Field "${fieldName}" cannot be empty.`,
      { field: fieldName },
    );
  }
  return trimmed;
}

function formatBundleFilePath(deliveryDir: string, bundleAbsPath: string): string {
  const rel = path.relative(deliveryDir, bundleAbsPath);
  if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return bundleAbsPath;
}

export interface RecordDispatchInput {
  readonly deliveryFolder: string;
  readonly channel: string;
  readonly recipient: string;
  readonly operator: string;
  readonly note?: string;
  readonly bundle?: string;
  readonly includeVerify?: boolean;
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly now?: Date;
}

export function recordDispatch(input: RecordDispatchInput): DispatchResult {
  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  const folderName = resolveDeliveryFolderName(input.deliveryFolder);
  const deliveryDir = path.join(projectDir, "deliveries", folderName);
  const deliveryYamlPath = path.join(deliveryDir, "delivery.yaml");
  const existing = readDeliveryYaml(deliveryYamlPath);

  const channel = assertNonEmptyTrimmed(input.channel, "channel");
  const recipient = assertNonEmptyTrimmed(input.recipient, "recipient");
  const operator = assertNonEmptyTrimmed(input.operator, "operator");
  const note = input.note !== undefined ? input.note.trim() : undefined;

  let bundleFile: string | undefined;
  let bundleSha256: Sha256Prefixed | undefined;
  let includedVerify: boolean | undefined;

  if (input.bundle !== undefined) {
    assertNoRetiredRegistryAssetsRef(input.bundle);
    const candidateInDelivery = path.resolve(deliveryDir, input.bundle);
    const candidateInCwd = path.resolve(input.cwd, input.bundle);
    const bundleAbs = fs.existsSync(candidateInDelivery) ? candidateInDelivery : candidateInCwd;
    if (!fs.existsSync(bundleAbs) || !fs.statSync(bundleAbs).isFile()) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "BUNDLE_NOT_FOUND",
        `Dispatch bundle file not found: "${input.bundle}".`,
        { bundle: input.bundle },
      );
    }
    bundleFile = formatBundleFilePath(deliveryDir, bundleAbs);
    bundleSha256 = hashFileBytes(bundleAbs).sha256;
    includedVerify = input.includeVerify ?? false;
  } else if (input.includeVerify !== undefined) {
    includedVerify = input.includeVerify;
  }

  const now = input.now ?? new Date();
  const dispatch = DeliveryDispatchSchema.parse({
    id: nextDispatchId(existing.dispatches),
    sent_at: now.toISOString(),
    channel,
    recipient,
    operator,
    ...(note !== undefined && note.length > 0 ? { note } : {}),
    ...(bundleFile !== undefined ? { bundle_file: bundleFile } : {}),
    ...(bundleSha256 !== undefined ? { bundle_sha256: bundleSha256 } : {}),
    ...(includedVerify !== undefined ? { included_verify: includedVerify } : {}),
  });

  const updated = DeliveryYamlSchema.parse({
    ...existing,
    dispatches: [...existing.dispatches, dispatch],
  });
  writeYamlAtomic(deliveryYamlPath, updated);

  return DispatchResultSchema.parse({
    projectDir,
    folderName,
    deliveryDir,
    dispatch,
    delivery: updated,
  });
}

function copyDereferencedTree(
  srcDir: string,
  destDir: string,
  visitedRealDirs: Set<string> = new Set(),
): number {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(srcDir);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PACK_SOURCE_MISSING",
      `Cannot read delivery source directory "${srcDir}": ${reason}`,
      { srcDir },
    );
  }
  if (!stat.isDirectory()) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PACK_SOURCE_NOT_DIR",
      `Delivery source "${srcDir}" is not a directory.`,
      { srcDir },
    );
  }

  const realSrc = fs.realpathSync(srcDir);
  if (visitedRealDirs.has(realSrc)) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "SYMLINK_CYCLE",
      `Detected directory symlink cycle at "${srcDir}".`,
      { srcDir },
    );
  }
  visitedRealDirs.add(realSrc);
  fs.mkdirSync(destDir, { recursive: true });

  let fileCount = 0;
  const entries = fs.readdirSync(srcDir);
  entries.sort();
  for (const name of entries) {
    const fullSrc = path.join(srcDir, name);
    const fullDest = path.join(destDir, name);
    const entryStat = fs.statSync(fullSrc);
    if (entryStat.isDirectory()) {
      fileCount += copyDereferencedTree(fullSrc, fullDest, visitedRealDirs);
    } else if (entryStat.isFile()) {
      fs.copyFileSync(fullSrc, fullDest);
      try {
        fs.chmodSync(fullDest, 0o644);
      } catch {
        // ignore chmod errors on Windows
      }
      fileCount += 1;
    }
  }
  visitedRealDirs.delete(realSrc);
  return fileCount;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    const tableVal = CRC32_TABLE[(c ^ b) & 0xff] ?? 0;
    c = tableVal ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectFilesPosix(rootDir: string): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        out.push(path.relative(rootDir, full).split(path.sep).join("/"));
      }
    }
  }
  walk(rootDir);
  return out;
}

function writeZipFromStagingDir(stagingDir: string, outZipPath: string): void {
  const relFiles = collectFilesPosix(stagingDir);
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const relPath of relFiles) {
    const raw = fs.readFileSync(path.join(stagingDir, relPath));
    const compressed = zlib.deflateRawSync(raw);
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const fileCrc = crc32(raw);
    const nameBytes = Buffer.from(relPath, "utf8");

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12);
    localHeader.writeUInt32LE(fileCrc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(fileCrc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDirSize = centralChunks.reduce((acc, chunk) => acc + chunk.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(relFiles.length, 8);
  eocd.writeUInt16LE(relFiles.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(outZipPath, Buffer.concat([...localChunks, ...centralChunks, eocd]));
}

function createArchiveFromStaging(stagingDir: string, archivePath: string, format: PackFormat): void {
  const typeFlag = format === "7z" ? "-t7z" : "-tzip";
  let ranSevenZip = false;
  try {
    const proc = Bun.spawnSync(["7z", "a", typeFlag, archivePath, "."], {
      cwd: stagingDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    ranSevenZip = true;
    if (proc.exitCode === 0 && fs.existsSync(archivePath)) {
      return;
    }
    if (format === "7z") {
      const stderr = proc.stderr.toString("utf8").trim();
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "PACK_ARCHIVE_FAILED",
        `7z failed to create "${archivePath}" (exit ${proc.exitCode}): ${stderr}`,
        { archivePath, exitCode: proc.exitCode },
      );
    }
  } catch (err) {
    if (err instanceof WpkgError) {
      throw err;
    }
    if (format === "7z" || ranSevenZip) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "PACK_ARCHIVE_FAILED",
        `Failed to invoke 7z for "${archivePath}": ${reason}`,
        { archivePath },
      );
    }
  }

  // Fallback pure-TS ZIP writer when 7z is unavailable
  writeZipFromStagingDir(stagingDir, archivePath);
}

export interface PackDeliveryInput {
  readonly deliveryFolder: string;
  readonly format?: string;
  readonly includeVerify?: boolean;
  readonly dest?: string;
  readonly dispatchId?: string;
  readonly channel?: string;
  readonly recipient?: string;
  readonly operator?: string;
  readonly note?: string;
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly now?: Date;
}

export function packDelivery(input: PackDeliveryInput): PackDeliveryResult {
  const parsedFormat = PackFormatSchema.safeParse(input.format ?? "zip");
  if (!parsedFormat.success) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_PACK_FORMAT",
      `Unsupported pack format "${input.format}": expected "zip" or "7z".`,
      { format: input.format },
    );
  }
  const format = parsedFormat.data;
  const includeVerify = input.includeVerify === true;

  const hasDispatchId = input.dispatchId !== undefined;
  const hasInlineDispatch =
    input.channel !== undefined || input.recipient !== undefined || input.operator !== undefined;
  if (hasDispatchId && (hasInlineDispatch || input.note !== undefined)) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_USAGE",
      "Cannot combine --dispatch-id with --channel/--recipient/--operator/--note.",
    );
  }
  if (
    hasInlineDispatch &&
    (input.channel === undefined || input.recipient === undefined || input.operator === undefined)
  ) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_USAGE",
      "When creating a dispatch during pack, --channel, --recipient, and --operator are all required.",
    );
  }

  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  const folderName = resolveDeliveryFolderName(input.deliveryFolder);
  const deliveryDir = path.join(projectDir, "deliveries", folderName);
  const deliveryYamlPath = path.join(deliveryDir, "delivery.yaml");
  const existing = readDeliveryYaml(deliveryYamlPath);

  if (input.dispatchId !== undefined) {
    const found = existing.dispatches.some((d) => d.id === input.dispatchId);
    if (!found) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "DISPATCH_NOT_FOUND",
        `Dispatch "${input.dispatchId}" not found in "${deliveryYamlPath}".`,
        { dispatchId: input.dispatchId, folderName },
      );
    }
  }

  const pkg8 = stripSha256Prefix(existing.build.pkg_id).slice(0, 8);
  const verifySuffix = includeVerify ? "+verify" : "";
  const defaultDest = path.join(
    deliveryDir,
    "outbound",
    `${folderName}-${pkg8}${verifySuffix}.${format}`,
  );
  let destAbs: string;
  if (input.dest !== undefined) {
    assertNoRetiredRegistryAssetsRef(input.dest);
    destAbs = path.resolve(input.cwd, input.dest);
    assertNotFrozenLegacy([destAbs], input.cwd);
  } else {
    destAbs = defaultDest;
  }

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-pack-"));
  const destDir = path.dirname(destAbs);
  const tmpArchive = path.join(
    destDir,
    `.${path.basename(destAbs)}.tmp.${process.pid}.${Date.now()}.${format}`,
  );

  let fileCount = 0;
  try {
    const deliverableLink = path.join(deliveryDir, "deliverable");
    fileCount += copyDereferencedTree(deliverableLink, path.join(stagingDir, "deliverable"));

    if (includeVerify) {
      const verificationRoot = path.join(deliveryDir, "verification");
      if (fs.existsSync(verificationRoot)) {
        for (const verification of existing.verifications) {
          const vLink = path.join(verificationRoot, verification.name);
          if (fs.existsSync(vLink)) {
            fileCount += copyDereferencedTree(
              vLink,
              path.join(stagingDir, "verification", verification.name),
            );
          }
        }
      }
    }

    fs.mkdirSync(destDir, { recursive: true });
    createArchiveFromStaging(stagingDir, tmpArchive, format);
    if (fs.existsSync(destAbs)) {
      fs.rmSync(destAbs, { force: true });
    }
    fs.renameSync(tmpArchive, destAbs);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    if (fs.existsSync(tmpArchive)) {
      fs.rmSync(tmpArchive, { force: true });
    }
  }

  const bundleSha256 = hashFileBytes(destAbs).sha256;
  const bundleFile = formatBundleFilePath(deliveryDir, destAbs);

  let updatedDelivery = existing;
  let recordedDispatchId: string | undefined;

  if (input.dispatchId !== undefined) {
    recordedDispatchId = input.dispatchId;
    updatedDelivery = DeliveryYamlSchema.parse({
      ...existing,
      dispatches: existing.dispatches.map((d) =>
        d.id === input.dispatchId
          ? {
              ...d,
              bundle_file: bundleFile,
              bundle_sha256: bundleSha256,
              included_verify: includeVerify,
            }
          : d,
      ),
    });
    writeYamlAtomic(deliveryYamlPath, updatedDelivery);
  } else if (
    input.channel !== undefined &&
    input.recipient !== undefined &&
    input.operator !== undefined
  ) {
    const now = input.now ?? new Date();
    const note = input.note !== undefined ? input.note.trim() : undefined;
    const newDispatch = DeliveryDispatchSchema.parse({
      id: nextDispatchId(existing.dispatches),
      sent_at: now.toISOString(),
      channel: assertNonEmptyTrimmed(input.channel, "channel"),
      recipient: assertNonEmptyTrimmed(input.recipient, "recipient"),
      operator: assertNonEmptyTrimmed(input.operator, "operator"),
      ...(note !== undefined && note.length > 0 ? { note } : {}),
      bundle_file: bundleFile,
      bundle_sha256: bundleSha256,
      included_verify: includeVerify,
    });
    recordedDispatchId = newDispatch.id;
    updatedDelivery = DeliveryYamlSchema.parse({
      ...existing,
      dispatches: [...existing.dispatches, newDispatch],
    });
    writeYamlAtomic(deliveryYamlPath, updatedDelivery);
  }

  return PackDeliveryResultSchema.parse({
    projectDir,
    folderName,
    deliveryDir,
    format,
    bundleFile,
    bundleAbsPath: destAbs,
    bundleSha256,
    includedVerify: includeVerify,
    fileCount,
    ...(recordedDispatchId !== undefined ? { dispatchId: recordedDispatchId } : {}),
    delivery: updatedDelivery,
  });
}

export function readSlotYaml(slotYamlPath: string): SlotYaml {
  if (!fs.existsSync(slotYamlPath)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "SLOT_NOT_FOUND",
      `slot.yaml not found at "${slotYamlPath}".`,
      { slotYamlPath },
    );
  }
  let rawText: string;
  try {
    rawText = fs.readFileSync(slotYamlPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "SLOT_READ_ERROR",
      `Failed to read slot.yaml at "${slotYamlPath}": ${reason}`,
      { slotYamlPath },
    );
  }
  let rawYaml: unknown;
  try {
    rawYaml = YAML.parse(rawText);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "SLOT_YAML_CORRUPT",
      `Invalid YAML in slot.yaml at "${slotYamlPath}": ${reason}`,
      { slotYamlPath },
    );
  }
  const parsed = SlotYamlSchema.safeParse(rawYaml);
  if (!parsed.success) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "INVALID_SLOT_YAML",
      `Invalid slot.yaml schema at "${slotYamlPath}": ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
      { slotYamlPath, issues: parsed.error.issues },
    );
  }
  return parsed.data;
}

function verifyLinkTargetParity(
  targetOutDir: string,
  expectedPkgId: Sha256Prefixed,
  sourceFile: string,
): void {
  if (!isDirectory(targetOutDir)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "LINK_TARGET_MISSING",
      `Link target out/ directory missing at "${targetOutDir}" (declared in "${sourceFile}").`,
      { targetOutDir, sourceFile, expectedPkgId },
    );
  }
  const pkgDir = path.dirname(targetOutDir);
  const manifestPath = path.join(pkgDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "LINK_TARGET_MISSING",
      `Target package manifest.json missing at "${manifestPath}" (declared in "${sourceFile}").`,
      { manifestPath, sourceFile, expectedPkgId },
    );
  }
  const manifest = readStoreManifest(pkgDir);
  if (manifest.pkg_id !== expectedPkgId) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "LINK_TARGET_MISMATCH",
      `Link target pkg_id mismatch at "${pkgDir}": expected ${expectedPkgId}, found ${manifest.pkg_id}.`,
      { pkgDir, sourceFile, expectedPkgId, actualPkgId: manifest.pkg_id },
    );
  }
}

function repairSingleLink(
  options: {
    readonly sourceType: "delivery-build" | "delivery-verify" | "current-slot";
    readonly sourceFile: string;
    readonly linkPath: string;
    readonly targetOutDir: string;
    readonly pkgId: Sha256Prefixed;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): RepairLinkItem {
  verifyLinkTargetParity(options.targetOutDir, options.pkgId, options.sourceFile);

  let existingStat: fs.Stats | undefined;
  try {
    existingStat = fs.lstatSync(options.linkPath);
  } catch {
    existingStat = undefined;
  }

  if (existingStat === undefined) {
    const created = createDirectoryLink(options.targetOutDir, options.linkPath, {
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    return {
      sourceType: options.sourceType,
      sourceFile: options.sourceFile,
      linkPath: options.linkPath,
      targetOutDir: options.targetOutDir,
      pkgId: options.pkgId,
      action: "created",
      linkKind: created.kind,
      usedFallback: created.usedFallback,
    };
  }

  if (!existingStat.isSymbolicLink()) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "REAL_PATH_CONFLICT",
      `Refused: "${options.linkPath}" already exists as a real non-link ${existingStat.isDirectory() ? "directory" : "file"} and will not be overwritten.`,
      { linkPath: options.linkPath, sourceFile: options.sourceFile },
    );
  }

  const isHealthy =
    isDirectoryLink(options.linkPath) &&
    fs.existsSync(options.linkPath) &&
    fs.realpathSync(options.linkPath) === fs.realpathSync(options.targetOutDir);

  if (isHealthy) {
    return {
      sourceType: options.sourceType,
      sourceFile: options.sourceFile,
      linkPath: options.linkPath,
      targetOutDir: options.targetOutDir,
      pkgId: options.pkgId,
      action: "unchanged",
    };
  }

  const repaired = replaceDirectoryLink(options.targetOutDir, options.linkPath, {
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  return {
    sourceType: options.sourceType,
    sourceFile: options.sourceFile,
    linkPath: options.linkPath,
    targetOutDir: options.targetOutDir,
    pkgId: options.pkgId,
    action: "repaired",
    linkKind: repaired.kind,
    usedFallback: repaired.usedFallback,
  };
}

export interface RepairProjectLinksInput {
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function repairProjectLinks(input: RepairProjectLinksInput): RepairLinksResult {
  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  const items: RepairLinkItem[] = [];

  const deliveriesDir = path.join(projectDir, "deliveries");
  if (isDirectory(deliveriesDir)) {
    const entries = fs.readdirSync(deliveriesDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const deliveryDir = path.join(deliveriesDir, entry.name);
      const deliveryYamlPath = path.join(deliveryDir, "delivery.yaml");
      if (!fs.existsSync(deliveryYamlPath)) {
        continue;
      }
      const delivery = readDeliveryYaml(deliveryYamlPath);

      const buildTarget = path.resolve(deliveryDir, delivery.build.relpath);
      items.push(
        repairSingleLink({
          sourceType: "delivery-build",
          sourceFile: deliveryYamlPath,
          linkPath: path.join(deliveryDir, "deliverable"),
          targetOutDir: buildTarget,
          pkgId: delivery.build.pkg_id,
          ...(input.env !== undefined ? { env: input.env } : {}),
        }),
      );

      for (const verification of delivery.verifications) {
        const vLinkPath = path.join(deliveryDir, "verification", verification.name);
        const fromDelivery = path.resolve(deliveryDir, verification.relpath);
        const fromLinkParent = path.resolve(path.dirname(vLinkPath), verification.relpath);
        const vTarget = isDirectory(fromDelivery) ? fromDelivery : fromLinkParent;
        items.push(
          repairSingleLink({
            sourceType: "delivery-verify",
            sourceFile: deliveryYamlPath,
            linkPath: vLinkPath,
            targetOutDir: vTarget,
            pkgId: verification.pkg_id,
            ...(input.env !== undefined ? { env: input.env } : {}),
          }),
        );
      }
    }
  }

  const currentDir = path.join(projectDir, "registry", "current");
  if (isDirectory(currentDir)) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const slotDir = path.join(currentDir, entry.name);
      const slotYamlPath = path.join(slotDir, "slot.yaml");
      if (!fs.existsSync(slotYamlPath)) {
        continue;
      }
      const slotData = readSlotYaml(slotYamlPath);
      const slotTarget = path.resolve(slotDir, slotData.pkg_relpath);
      items.push(
        repairSingleLink({
          sourceType: "current-slot",
          sourceFile: slotYamlPath,
          linkPath: path.join(slotDir, "out"),
          targetOutDir: slotTarget,
          pkgId: slotData.pkg_id,
          ...(input.env !== undefined ? { env: input.env } : {}),
        }),
      );
    }
  }

  let createdCount = 0;
  let repairedCount = 0;
  let unchangedCount = 0;
  for (const item of items) {
    if (item.action === "created") {
      createdCount += 1;
    } else if (item.action === "repaired") {
      repairedCount += 1;
    } else {
      unchangedCount += 1;
    }
  }

  return RepairLinksResultSchema.parse({
    projectDir,
    checkedCount: items.length,
    createdCount,
    repairedCount,
    unchangedCount,
    items,
  });
}

export interface SetCurrentSlotInput {
  readonly slot: string;
  readonly pkgRef: string;
  readonly note: string;
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: Date;
}

export function setCurrentSlot(input: SetCurrentSlotInput): SlotSetResult {
  if (input.slot === "assets") {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "RETIRED_REGISTRY_ASSETS",
      `Refused: "registry/assets/" is retired in wpkg v5. Use official Source packages and named registry/current/<slot>/ pointers instead.`,
      { slot: input.slot },
    );
  }
  const parsedSlot = SlotSlugSchema.safeParse(input.slot);
  if (!parsedSlot.success) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_SLOT_SLUG",
      `Invalid slot slug "${input.slot}": ${parsedSlot.error.issues.map((i) => i.message).join("; ")}`,
      { slot: input.slot },
    );
  }
  const slot = parsedSlot.data;
  const note = assertNonEmptyTrimmed(input.note, "note");
  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  const resolved = resolveProjectPkgRef(projectDir, input.pkgRef);

  if (resolved.manifest.identity.role === "verify") {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_PACKAGE_ROLE",
      `Current Slot cannot point to a "verify" package ("${resolved.dirName}"); expected "build" or "source".`,
      { slot, pkgRef: input.pkgRef, pkgId: resolved.pkgId, role: resolved.manifest.identity.role },
    );
  }

  const slotDir = path.join(projectDir, "registry", "current", slot);
  const slotYamlPath = path.join(slotDir, "slot.yaml");
  const outLink = path.join(slotDir, "out");
  const targetOutDir = path.join(resolved.pkgDir, "out");

  let previousPkgId: Sha256Prefixed | undefined;
  if (fs.existsSync(slotYamlPath)) {
    const existingSlot = readSlotYaml(slotYamlPath);
    previousPkgId = existingSlot.pkg_id;
  }

  fs.mkdirSync(slotDir, { recursive: true });
  const linkResult = replaceDirectoryLink(targetOutDir, outLink, {
    ...(input.env !== undefined ? { env: input.env } : {}),
  });

  const now = input.now ?? new Date();
  const slotData = SlotYamlSchema.parse({
    schema: "workdir-current-slot/v5",
    slot,
    pkg_id: resolved.pkgId,
    pkg_relpath: toPosixRelPath(slotDir, targetOutDir),
    note,
    updated_at: now.toISOString(),
    ...(previousPkgId !== undefined ? { previous_pkg_id: previousPkgId } : {}),
  });

  writeYamlAtomic(slotYamlPath, slotData);

  return SlotSetResultSchema.parse({
    projectDir,
    slot,
    slotDir,
    slotYamlPath,
    outLink,
    linkKind: linkResult.kind,
    usedFallback: linkResult.usedFallback,
    slotData,
  });
}

export interface ListCurrentSlotsInput {
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
}

export function listCurrentSlots(input: ListCurrentSlotsInput): SlotListResult {
  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  const currentDir = path.join(projectDir, "registry", "current");
  const slots: SlotListItem[] = [];

  if (isDirectory(currentDir)) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const slotDir = path.join(currentDir, entry.name);
      const slotYamlPath = path.join(slotDir, "slot.yaml");
      if (!fs.existsSync(slotYamlPath)) {
        continue;
      }
      const slotData = readSlotYaml(slotYamlPath);
      const outLink = path.join(slotDir, "out");
      const targetOutDir = path.resolve(slotDir, slotData.pkg_relpath);
      let linkHealthy = false;
      try {
        linkHealthy =
          isDirectoryLink(outLink) &&
          fs.existsSync(outLink) &&
          isDirectory(targetOutDir) &&
          fs.realpathSync(outLink) === fs.realpathSync(targetOutDir);
      } catch {
        linkHealthy = false;
      }
      slots.push({
        slot: slotData.slot,
        slotDir,
        outLink,
        linkHealthy,
        slotData,
      });
    }
  }

  return SlotListResultSchema.parse({
    projectDir,
    slots,
  });
}

function updateReadmeH1(readmePath: string, title: string): void {
  if (!fs.existsSync(readmePath)) {
    fs.writeFileSync(readmePath, `# ${title}\n`, "utf8");
    return;
  }
  const raw = fs.readFileSync(readmePath, "utf8");
  const normalized = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const lines = normalized.split(/\r?\n/);
  const h1Index = lines.findIndex((line) => /^#(?:\s+.*|\s*)$/.test(line));
  if (h1Index >= 0) {
    lines[h1Index] = `# ${title}`;
  } else {
    lines.unshift(`# ${title}`);
  }
  let output = lines.join("\n");
  if (!output.endsWith("\n")) {
    output += "\n";
  }
  fs.writeFileSync(readmePath, output, "utf8");
}

export interface RetitleProjectTargetInput {
  readonly target: string;
  readonly title: string;
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
}

export function retitleProjectTarget(input: RetitleProjectTargetInput): RetitleResult {
  const title = assertNonEmptyTrimmed(input.title, "title");
  if (title.includes("\n") || title.includes("\r")) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_TITLE",
      "Display title must be a single line without newline characters.",
      { title: input.title },
    );
  }

  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);

  if (input.target.startsWith("delivery:")) {
    const folderName = resolveDeliveryFolderName(input.target);
    const deliveryDir = path.join(projectDir, "deliveries", folderName);
    const deliveryYamlPath = path.join(deliveryDir, "delivery.yaml");
    const existing = readDeliveryYaml(deliveryYamlPath);
    const updated = DeliveryYamlSchema.parse({
      ...existing,
      title,
    });
    writeYamlAtomic(deliveryYamlPath, updated);
    return RetitleResultSchema.parse({
      projectDir,
      targetKind: "delivery",
      title,
      pkgId: updated.build.pkg_id,
      deliveryFolder: folderName,
      updatedPaths: [deliveryYamlPath],
    });
  }

  const resolved = resolveProjectPkgRef(projectDir, input.target);
  const allCopies = findAllProjectPkgMatches(projectDir, resolved.pkgId);
  const updatedPaths: string[] = [];
  for (const copy of allCopies) {
    const readmePath = path.join(copy.pkgDir, "README.md");
    updateReadmeH1(readmePath, title);
    updatedPaths.push(readmePath);
  }

  return RetitleResultSchema.parse({
    projectDir,
    targetKind: "package",
    title,
    pkgId: resolved.pkgId,
    updatedPaths,
  });
}

const TIMELINE_HEADING_REGEX = /^##\s+(\d{4}-\d{2}-\d{2}|\d{4}-\d{2})\s+(?:—|-|\|)\s+(.+)$/;

function extractTimelineDeliveryRefs(bodyMarkdown: string): string[] {
  const seen = new Set<string>();
  const refs: string[] = [];
  const addRef = (raw: string | undefined): void => {
    if (raw === undefined) {
      return;
    }
    const cleaned = raw.trim();
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      refs.push(cleaned);
    }
  };

  const relRegex = /\.\.\/deliveries\/([^\s\/)\]>#?"]+)/g;
  for (const match of bodyMarkdown.matchAll(relRegex)) {
    addRef(match[1]);
  }

  const tagRegex = /\[delivery:([^\s\]\/)]+)\]/g;
  for (const match of bodyMarkdown.matchAll(tagRegex)) {
    addRef(match[1]);
  }

  return refs;
}

function finalizeTimelineEntry(
  headingDate: string,
  title: string,
  bodyLines: readonly string[],
  lineNumber: number,
): TimelineEntry {
  let start = 0;
  let end = bodyLines.length;
  while (start < end && (bodyLines[start] ?? "").trim().length === 0) {
    start += 1;
  }
  while (end > start && (bodyLines[end - 1] ?? "").trim().length === 0) {
    end -= 1;
  }
  const bodyMarkdown = bodyLines.slice(start, end).join("\n");
  const deliveryRefs = extractTimelineDeliveryRefs(bodyMarkdown);
  return TimelineEntrySchema.parse({
    headingDate,
    title: title.trim(),
    bodyMarkdown,
    deliveryRefs,
    lineNumber,
  });
}

export function parseTimelineMarkdown(markdown: string): TimelineEntry[] {
  const stripped = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const lines = stripped.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");

  const entries: TimelineEntry[] = [];
  let activeHeading:
    | {
        readonly headingDate: string;
        readonly title: string;
        readonly lineNumber: number;
        readonly bodyLines: string[];
      }
    | undefined;
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^(?:```|~~~)/.test(line.trimStart())) {
      inFence = !inFence;
      if (activeHeading !== undefined) {
        activeHeading.bodyLines.push(line);
      }
      continue;
    }

    if (!inFence) {
      const match = TIMELINE_HEADING_REGEX.exec(line);
      if (match !== null) {
        if (activeHeading !== undefined) {
          entries.push(
            finalizeTimelineEntry(
              activeHeading.headingDate,
              activeHeading.title,
              activeHeading.bodyLines,
              activeHeading.lineNumber,
            ),
          );
        }
        const headingDate = match[1] ?? "";
        const title = match[2] ?? "";
        activeHeading = {
          headingDate,
          title,
          lineNumber: i + 1,
          bodyLines: [],
        };
        continue;
      }
    }

    if (activeHeading !== undefined) {
      activeHeading.bodyLines.push(line);
    }
  }

  if (activeHeading !== undefined) {
    entries.push(
      finalizeTimelineEntry(
        activeHeading.headingDate,
        activeHeading.title,
        activeHeading.bodyLines,
        activeHeading.lineNumber,
      ),
    );
  }

  return entries;
}

export { listProjectCases };
