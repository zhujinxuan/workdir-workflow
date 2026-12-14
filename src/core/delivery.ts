import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import {
  AttachVerifyResultSchema,
  CancelDeliveryResultSchema,
  DeliveryDispatchSchema,
  DeliverResultSchema,
  DeliveryYamlSchema,
  DispatchResultSchema,
  MAX_DELIVERY_FOLDER_LENGTH,
  PackDeliveryResultSchema,
  PackFormatSchema,
  RepairLinksResultSchema,
  RetitleResultSchema,
  SlotCheckResultSchema,
  SlotListResultSchema,
  SlotSetResultSchema,
  SlotSlugSchema,
  SlotYamlSchema,
  type AttachVerifyResult,
  type CancelDeliveryResult,
  type DeliverResult,
  type DeliveryDispatch,
  type DeliveryYaml,
  type DispatchResult,
  type PackDeliveryResult,
  type RepairLinkItem,
  type RepairLinksResult,
  type RetitleResult,
  type SlotCheckResult,
  type SlotListItem,
  type SlotListResult,
  type SlotSetResult,
  type SlotSlug,
} from "../schemas/delivery.ts";
import type { PackageManifest, Sha256Prefixed } from "../schemas/package.ts";
import { assertArchiveSignature, publishOutboundArchive } from "./archive.ts";
import { formatLocalDatePrefix } from "./case.ts";
import { assertReplaceableSlot, installSlotGeneration, listSlotNames, readSlotSnapshot, repairSlotPointers, resolveSlotStorage, withCurrentSlotPublicationLock, withSlotWriter } from "./current-slot.ts";
import { WpkgError } from "./exit.ts";
import { withFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy, isFrozenLegacyDir } from "./freeze.ts";
import { computePackageHashesAndId, hashFileBytes, stripSha256Prefix } from "./hash.ts";
import { assertNotRealPathConflict, createDirectoryLink, isDirectoryLink, readDirectoryLinkTarget, removeDirectoryLink, replaceDirectoryLink } from "./links.ts";
import { findMarkdownH1 } from "./markdown-heading.ts";
import { pathContains, relativeWithin } from "./path-containment.ts";
import { analyzeSlotConsistency, preferredConsistencyCopy, type SlotConsistencyFinding, type SlotConsistencyRoot } from "./slot-consistency.ts";
import {
  findAllProjectPkgMatches,
  isCaseDirectory,
  listProjectCases,
  readStoreManifest,
  resolveProjectPkgRef,
  type ResolvedPackageRef,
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

function withDeliveryLock<T>(
  deliveryYamlPath: string,
  cwd: string,
  run: (existing: DeliveryYaml) => T,
  beforeLock?: (existing: DeliveryYaml) => void,
): T {
  const lockPath = path.join(path.dirname(deliveryYamlPath), ".delivery.lock");
  assertNotFrozenLegacy([deliveryYamlPath, lockPath], cwd);
  if (!fs.lstatSync(deliveryYamlPath, { throwIfNoEntry: false })?.isFile()) {
    throw new WpkgError(
      EXIT_PRECONDITION, "DELIVERY_NOT_FOUND",
      `Expected a regular delivery.yaml at "${deliveryYamlPath}".`, { deliveryYamlPath },
    );
  }
  if (beforeLock !== undefined) beforeLock(readDeliveryYaml(deliveryYamlPath));
  return withFileLock(lockPath, () => run(readDeliveryYaml(deliveryYamlPath)));
}

function updateDelivery<T extends { readonly delivery: DeliveryYaml; readonly rollback?: () => void }>(
  deliveryYamlPath: string,
  cwd: string,
  mutate: (existing: DeliveryYaml) => T,
): T {
  return withDeliveryLock(deliveryYamlPath, cwd, (existing) => {
    const result = mutate(existing);
    try {
      writeYamlAtomic(deliveryYamlPath, result.delivery);
    } catch (error) {
      // Keep the writer lock until any newly created Link has been rolled back.
      try {
        result.rollback?.();
      } catch (rollbackError) {
        const reason = error instanceof Error ? error.message : String(error);
        const rollbackReason = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new WpkgError(
          EXIT_IO_OR_CORRUPT, "YAML_WRITE_ERROR",
          `${reason} Verify Link rollback failed: ${rollbackReason}`, { filePath: deliveryYamlPath },
        );
      }
      throw error;
    }
    return result;
  });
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
  assertNotFrozenLegacy([deliveryYamlPath, deliverableLink, targetOutDir], input.cwd);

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

  const targetOutDir = path.join(resolved.pkgDir, "out");
  const verificationLink = path.join(deliveryDir, "verification", verificationName);
  assertNotFrozenLegacy([verificationLink, targetOutDir], input.cwd);
  const { linkResult, delivery } = updateDelivery(deliveryYamlPath, input.cwd, (existing) => {
    if (existing.verifications.some((v) => v.name === verificationName)) {
      throw new WpkgError(
        EXIT_PRECONDITION, "VERIFICATION_ALREADY_EXISTS",
        `Verification "${verificationName}" is already attached to delivery "${folderName}".`,
        { folderName, verificationName },
      );
    }
    const delivery = DeliveryYamlSchema.parse({
      ...existing,
      verifications: [
        ...existing.verifications,
        {
          name: verificationName,
          pkg_id: resolved.pkgId,
          relpath: toPosixRelPath(deliveryDir, targetOutDir),
          attached_at: (input.now ?? new Date()).toISOString(),
        },
      ],
    });
    const linkResult = createDirectoryLink(targetOutDir, verificationLink, {
      ...(input.env !== undefined ? { env: input.env } : {}),
    });
    return { linkResult, delivery, rollback: () => removeDirectoryLink(verificationLink) };
  });

  return AttachVerifyResultSchema.parse({
    projectDir,
    folderName,
    deliveryDir,
    verificationName,
    verificationLink,
    linkKind: linkResult.kind,
    usedFallback: linkResult.usedFallback,
    delivery,
  });
}

function nextDispatchId(dispatches: readonly DeliveryDispatch[]): string {
  let maxNum = 0n;
  for (const item of dispatches) {
    const parsed = BigInt(item.id.slice(1));
    if (parsed > maxNum) maxNum = parsed;
  }
  return `d${String(maxNum + 1n).padStart(2, "0")}`;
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

function assertDeliverySendable(delivery: DeliveryYaml, folderName: string): void {
  if (delivery.do_not_send !== undefined) {
    throw new WpkgError(
      EXIT_PRECONDITION, "DELIVERY_DO_NOT_SEND",
      `Delivery "${folderName}" is already marked do-not-send.`, { folderName },
    );
  }
}

export interface CancelDeliveryInput {
  readonly deliveryFolder: string;
  readonly reason: string;
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly now?: Date;
}

export function cancelDelivery(input: CancelDeliveryInput): CancelDeliveryResult {
  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  const folderName = resolveDeliveryFolderName(input.deliveryFolder);
  const deliveryDir = path.join(projectDir, "deliveries", folderName);
  const deliveryYamlPath = path.join(deliveryDir, "delivery.yaml");
  const reason = assertNonEmptyTrimmed(input.reason, "reason");

  return updateDelivery(deliveryYamlPath, input.cwd, (existing) => {
    if (existing.dispatches.length > 0) {
      throw new WpkgError(
        EXIT_PRECONDITION, "DELIVERY_ALREADY_DISPATCHED",
        `Cannot mark an already-dispatched Delivery as do-not-send: "${folderName}".`, { folderName },
      );
    }
    assertDeliverySendable(existing, folderName);
    return CancelDeliveryResultSchema.parse({
      projectDir,
      folderName,
      deliveryDir,
      delivery: {
        ...existing,
        do_not_send: { marked_at: (input.now ?? new Date()).toISOString(), reason },
      },
    });
  });
}

function resolveExistingAncestors(candidate: string): string {
  if (fs.lstatSync(candidate, { throwIfNoEntry: false }) !== undefined) {
    return fs.realpathSync.native(candidate);
  }
  const parent = path.dirname(candidate);
  if (parent === candidate) return candidate;
  return path.join(resolveExistingAncestors(parent), path.basename(candidate));
}

function findRecordedBundle(
  deliveryDir: string,
  existing: DeliveryYaml,
  bundleAbsPath: string,
): DeliveryDispatch | undefined {
  function findIn(dir: string, data: DeliveryYaml): DeliveryDispatch | undefined {
    return data.dispatches.find(({ bundle_file }) => bundle_file !== undefined &&
      path.relative(bundleAbsPath, path.resolve(dir, bundle_file)) === "");
  }
  const realDelivery = fs.realpathSync.native(deliveryDir);
  const own = findIn(realDelivery, existing);
  if (own !== undefined) return own;
  const zone = path.dirname(realDelivery);
  for (const entry of fs.readdirSync(zone, { withFileTypes: true })) {
    const other = path.join(zone, entry.name);
    if (!entry.isDirectory() || path.relative(realDelivery, other) === "") continue;
    const ledger = path.join(other, "delivery.yaml");
    if (!fs.lstatSync(ledger, { throwIfNoEntry: false })?.isFile()) continue;
    const match = findIn(other, readDeliveryYaml(ledger));
    if (match !== undefined) return match;
  }
  return undefined;
}

function readDispatchBundle(bundle: string, candidate: string) {
  const before = fs.statSync(candidate, { bigint: true, throwIfNoEntry: false });
  if (!before?.isFile()) {
    throw new WpkgError(
      EXIT_PRECONDITION, "BUNDLE_NOT_FOUND",
      `Dispatch bundle file not found: "${bundle}".`, { bundle },
    );
  }
  const bundleAbsPath = fs.realpathSync.native(candidate);
  assertArchiveSignature(bundleAbsPath);
  const { sha256 } = hashFileBytes(bundleAbsPath);
  const after = fs.statSync(candidate, { bigint: true, throwIfNoEntry: false });
  if (after === undefined || before.dev !== after.dev || before.ino !== after.ino ||
      before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new WpkgError(EXIT_PRECONDITION, "BUNDLE_CHANGED", `Dispatch bundle changed while reading: "${bundle}".`, { bundle });
  }
  return { bundleAbsPath, sha256 };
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
  assertNotFrozenLegacy([deliveryYamlPath], input.cwd);

  const channel = assertNonEmptyTrimmed(input.channel, "channel");
  const recipient = assertNonEmptyTrimmed(input.recipient, "recipient");
  const operator = assertNonEmptyTrimmed(input.operator, "operator");
  const note = input.note !== undefined ? input.note.trim() : undefined;

  if (input.bundle === undefined && input.includeVerify === true) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_USAGE", "--include-verify requires --bundle.");
  }
  let bundlePath: string | undefined;
  if (input.bundle !== undefined) {
    assertNonEmptyTrimmed(input.bundle, "bundle");
    assertNoRetiredRegistryAssetsRef(input.bundle);
    bundlePath = path.resolve(input.cwd, input.bundle);
    assertNotFrozenLegacy([bundlePath], input.cwd);
  }
  const includedVerify = input.includeVerify === true;
  const recorded = updateDelivery(deliveryYamlPath, input.cwd, (existing) => {
    assertDeliverySendable(existing, folderName);
    let bundleFacts = {};
    if (input.bundle !== undefined && bundlePath !== undefined) {
      const { bundleAbsPath, sha256 } = readDispatchBundle(input.bundle, bundlePath);
      const prior = findRecordedBundle(deliveryDir, existing, bundleAbsPath);
      if (prior !== undefined && (
        (prior.bundle_sha256 !== undefined && prior.bundle_sha256 !== sha256) ||
        (prior.included_verify !== undefined && prior.included_verify !== includedVerify)
      )) {
        throw new WpkgError(
          EXIT_PRECONDITION, "BUNDLE_FACT_MISMATCH",
          `Bundle "${bundleAbsPath}" does not match its prior send facts. Use the exact archive sent.`,
          { bundle: bundleAbsPath, dispatchId: prior.id },
        );
      }
      const relative = relativeWithin(fs.realpathSync.native(deliveryDir), bundleAbsPath);
      bundleFacts = {
        bundle_file: relative?.split(path.sep).join("/") ?? bundleAbsPath,
        bundle_sha256: sha256,
        included_verify: includedVerify,
      };
    }
    const dispatch = DeliveryDispatchSchema.parse({
      id: nextDispatchId(existing.dispatches),
      sent_at: (input.now ?? new Date()).toISOString(),
      channel,
      recipient,
      operator,
      ...(note ? { note } : {}),
      ...bundleFacts,
    });
    return {
      dispatch,
      delivery: DeliveryYamlSchema.parse({ ...existing, dispatches: [...existing.dispatches, dispatch] }),
    };
  });
  return DispatchResultSchema.parse({ projectDir, folderName, deliveryDir, ...recorded });
}

export interface PackDeliveryInput {
  readonly deliveryFolder: string;
  readonly format?: string;
  readonly includeVerify?: boolean;
  readonly dest?: string;
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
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

  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  const folderName = resolveDeliveryFolderName(input.deliveryFolder);
  const deliveryDir = path.join(projectDir, "deliveries", folderName);
  const deliveryYamlPath = path.join(deliveryDir, "delivery.yaml");
  const outbound = path.join(deliveryDir, "outbound");
  let requestedDest: string | undefined;
  if (input.dest !== undefined) {
    assertNoRetiredRegistryAssetsRef(input.dest);
    requestedDest = path.resolve(input.cwd, assertNonEmptyTrimmed(input.dest, "dest"));
  }
  assertNotFrozenLegacy([requestedDest ?? outbound], input.cwd);
  const checkSources = (existing: DeliveryYaml) => checkedPackSources(deliveryDir, existing, includeVerify, input.cwd);

  // Reject frozen sources before opening the lock, then recheck the locked ledger.
  // Keep cancellation and archive publication mutually exclusive.
  return withDeliveryLock(deliveryYamlPath, input.cwd, (existing) => {
    assertDeliverySendable(existing, folderName);
    const sources = checkSources(existing);

    const pkg8 = stripSha256Prefix(existing.build.pkg_id).slice(0, 8);
    const verifySuffix = includeVerify ? "+verify" : "";
    const requested = requestedDest ?? path.join(outbound, `${folderName}-${pkg8}${verifySuffix}.${format}`);
    if (process.platform === "win32" &&
        requested.slice(path.parse(requested).root.length).split(path.sep)
          .some((part) => WINDOWS_INVALID_FILENAME_CHARS.test(part) || /[. ]$/.test(part))) {
      throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_PACK_DESTINATION", `Invalid Windows archive path "${requested}".`, { dest: requested });
    }
    assertNotFrozenLegacy([requested], input.cwd);
    const destAbs = path.join(resolveExistingAncestors(path.dirname(requested)), path.basename(requested));
    const realProject = fs.realpathSync.native(projectDir);
    const realOutbound = path.join(realProject, "deliveries", folderName, "outbound");
    const workdirs = path.resolve(input.config.defaultRoot);
    const lexicalMember = relativeWithin(outbound, requested);
    const canonicalMember = relativeWithin(realOutbound, destAbs);
    const inOutbound = lexicalMember !== undefined && canonicalMember !== undefined && canonicalMember !== "" &&
      path.relative(path.join(realOutbound, lexicalMember), destAbs) === "";
    if (!inOutbound && (
      pathContains(projectDir, requested) || pathContains(realProject, destAbs) ||
      pathContains(workdirs, requested) || pathContains(resolveExistingAncestors(workdirs), destAbs) ||
      hasManagedAncestor(path.dirname(destAbs))
    )) {
      throw new WpkgError(
        EXIT_PRECONDITION, "PACK_DESTINATION_PROTECTED",
        `Cannot write into Project or Store evidence at "${requested}". Use this Delivery's outbound/ or export outside the managed workdirs.`,
        { dest: requested },
      );
    }
    if (fs.lstatSync(destAbs, { throwIfNoEntry: false }) !== undefined) {
      throw new WpkgError(
        EXIT_PRECONDITION, "PACK_DESTINATION_EXISTS",
        `Archive destination already exists: "${requested}". Choose a new --dest.`, { dest: requested },
      );
    }
    const prior = findRecordedBundle(deliveryDir, existing, destAbs);
    if (prior !== undefined) {
      throw new WpkgError(
        EXIT_PRECONDITION, "PACK_DESTINATION_RECORDED",
        `Archive destination "${requested}" is retained in the send ledger. Choose a new --dest.`,
        { dest: requested, dispatchId: prior.id },
      );
    }
    const trees = sources.map((source) => packSource(deliveryYamlPath, source));
    if (includeVerify && trees.length === 1) {
      throw new WpkgError(EXIT_PRECONDITION, "PACK_VERIFICATION_MISSING", "No Verify evidence is attached to this Delivery.");
    }
    const { fileCount, sha256: bundleSha256 } = publishOutboundArchive(destAbs, format, trees);
    const archiveMember = relativeWithin(path.dirname(realOutbound), destAbs);
    const bundleFile = archiveMember?.split(path.sep).join("/") ?? destAbs;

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
    });
  }, checkSources);
}

function hasManagedAncestor(dir: string): boolean {
  for (let current = dir;; current = path.dirname(current)) {
    if (isCaseDirectory(current) || isDirectory(path.join(current, "deliveries")) ||
        isDirectory(path.join(current, "registry")) || path.basename(current) === ".wpkg-blobs") {
      return true;
    }
    if (path.dirname(current) === current) return false;
  }
}

interface PackSource {
  readonly archivePath: string;
  readonly link: string;
  readonly target: string;
  readonly pkgId: Sha256Prefixed;
}

function checkedPackSources(
  deliveryDir: string,
  delivery: DeliveryYaml,
  includeVerify: boolean,
  cwd: string,
): PackSource[] {
  const checked = (archivePath: string, binding: DeliveryYaml["build"]): PackSource => {
    const target = path.resolve(deliveryDir, binding.relpath);
    const link = path.join(deliveryDir, archivePath);
    assertNotFrozenLegacy([link, target, path.join(path.dirname(target), "manifest.json")], cwd);
    return { archivePath, link, target, pkgId: binding.pkg_id };
  };
  const sources = [checked("deliverable", delivery.build)];
  if (includeVerify) {
    for (const verification of delivery.verifications) {
      const name = normalizeSingleFolderName(verification.name, "INVALID_VERIFICATION_NAME", "verification name");
      sources.push(checked(`verification/${name}`, verification));
    }
  }
  return sources;
}

function packSource(deliveryYamlPath: string, { archivePath, link, target, pkgId }: PackSource) {
  verifyLinkTargetParity(target, pkgId, deliveryYamlPath);
  const sourceDir = fs.realpathSync.native(target);
  if (!isDirectoryLink(link) || !fs.existsSync(link) || path.relative(sourceDir, fs.realpathSync.native(link)) !== "") {
    throw new WpkgError(
      EXIT_PRECONDITION, "PACK_LINK_DRIFT",
      `Cannot pack "${link}": it does not point to the recorded Package. Run wpkg project repair-links.`,
      { link, target },
    );
  }
  return { sourceDir, archivePath };
}

function verifyLinkTargetParity(
  targetOutDir: string,
  expectedPkgId: Sha256Prefixed,
  sourceFile: string,
): PackageManifest {
  if (path.basename(targetOutDir) !== "out" || !fs.lstatSync(targetOutDir, { throwIfNoEntry: false })?.isDirectory()) {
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
  const recomputed = computePackageHashesAndId(manifest.identity);
  if (manifest.pkg_id !== expectedPkgId || recomputed.pkg_id !== expectedPkgId ||
      recomputed.hashes.inputs !== manifest.hashes.inputs ||
      recomputed.hashes.spec !== manifest.hashes.spec ||
      recomputed.hashes.impl !== manifest.hashes.impl) {
    throw new WpkgError(
      EXIT_PRECONDITION, "LINK_TARGET_MISMATCH",
      `Link target manifest identity mismatch at "${pkgDir}": expected ${expectedPkgId}, claimed ${manifest.pkg_id}, recomputed ${recomputed.pkg_id}.`,
      { pkgDir, sourceFile, expectedPkgId, actualPkgId: recomputed.pkg_id, claimedPkgId: manifest.pkg_id },
    );
  }
  return manifest;
}

interface RepairLinkPlan {
  readonly sourceType: "delivery-build" | "delivery-verify" | "current-slot";
  readonly sourceFile: string;
  readonly linkPath: string;
  readonly targetOutDir: string;
  readonly pkgId: Sha256Prefixed;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function repairSingleLink(options: RepairLinkPlan): RepairLinkItem {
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

  const written = readDirectoryLinkTarget(options.linkPath);
  const linkTarget = path.resolve(path.dirname(options.linkPath), written);
  const isHealthy = path.normalize(written) === written &&
    (path.relative(linkTarget, options.targetOutDir) === "" || path.relative(linkTarget, fs.realpathSync(options.targetOutDir)) === "") &&
    fs.existsSync(options.linkPath);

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
  const deliveryRepairs: RepairLinkPlan[] = [];

  const deliveriesDir = path.join(projectDir, "deliveries");
  assertNotFrozenLegacy([deliveriesDir], input.cwd);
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
      assertNotFrozenLegacy([deliveryYamlPath], input.cwd);
      const delivery = readDeliveryYaml(deliveryYamlPath);

      const buildTarget = path.resolve(deliveryDir, delivery.build.relpath);
      deliveryRepairs.push({
        sourceType: "delivery-build",
        sourceFile: deliveryYamlPath,
        linkPath: path.join(deliveryDir, "deliverable"),
        targetOutDir: buildTarget,
        pkgId: delivery.build.pkg_id,
        ...(input.env !== undefined ? { env: input.env } : {}),
      });

      for (const verification of delivery.verifications) {
        const name = normalizeSingleFolderName(verification.name, "INVALID_VERIFICATION_NAME", "verification name");
        const vLinkPath = path.join(deliveryDir, "verification", name);
        const fromDelivery = path.resolve(deliveryDir, verification.relpath);
        const fromLinkParent = path.resolve(path.dirname(vLinkPath), verification.relpath);
        const vTarget = isDirectory(fromDelivery) ? fromDelivery : fromLinkParent;
        deliveryRepairs.push({
          sourceType: "delivery-verify",
          sourceFile: deliveryYamlPath,
          linkPath: vLinkPath,
          targetOutDir: vTarget,
          pkgId: verification.pkg_id,
          ...(input.env !== undefined ? { env: input.env } : {}),
        });
      }
    }
  }
  for (const repair of deliveryRepairs) {
    const { linkPath, targetOutDir } = repair;
    assertNotFrozenLegacy([linkPath, targetOutDir, path.join(path.dirname(targetOutDir), "manifest.json")], input.cwd);
  }
  const currentDir = path.join(projectDir, "registry", "current");
  assertNotFrozenLegacy([currentDir], input.cwd);
  const slots: string[] = [];
  for (const name of listSlotNames(currentDir, true)) {
    const slotDir = path.join(currentDir, name);
    const storage = resolveSlotStorage(slotDir);
    if (storage === undefined) {
      throw new WpkgError(EXIT_PRECONDITION, "SLOT_RECOVERY_UNPROVEN", `Cannot repair '${slotDir}': no exact committed generation is established. Leave existing files untouched.`, { slotDir });
    }
    if (storage.kind === "managed") assertReplaceableSlot(slotDir, storage);
    const record = path.join(storage.dir, "slot.yaml");
    assertNotFrozenLegacy([record], input.cwd);
    const snapshot = readSlotSnapshot(slotDir, storage);
    if (snapshot === undefined) continue;
    const target = path.resolve(slotDir, snapshot.slotData.pkg_relpath);
    assertNotFrozenLegacy([target, path.join(path.dirname(target), "manifest.json")], input.cwd);
    slots.push(slotDir);
  }
  for (const repair of deliveryRepairs) items.push(repairSingleLink(repair));

  const options = input.env === undefined ? {} : { env: input.env };
  const workdirsRoot = path.dirname(fs.realpathSync(projectDir));
  for (const slotDir of slots) {
    const item = withSlotWriter(slotDir, input.cwd, () => {
      const snapshot = readSlotSnapshot(slotDir);
      if (snapshot === undefined) return undefined;
      const { storage, slotData } = snapshot;
      if (storage.kind === "managed") assertReplaceableSlot(slotDir, storage);
      const visibleMissing = fs.lstatSync(slotDir, { throwIfNoEntry: false }) === undefined;
      const sourceFile = path.join(storage.dir, "slot.yaml");
      const linkPath = path.join(storage.dir, "out");
      const targetOutDir = path.resolve(slotDir, slotData.pkg_relpath);
      assertNotFrozenLegacy([sourceFile, targetOutDir], input.cwd);
      const repaired = repairSingleLink({
        sourceType: "current-slot", sourceFile, linkPath, targetOutDir, pkgId: slotData.pkg_id, ...options,
      });
      const rebuiltPointer = withCurrentSlotPublicationLock(workdirsRoot, input.cwd, () =>
        repairSlotPointers(slotDir, storage, options));
      const action: RepairLinkItem["action"] = rebuiltPointer ? (visibleMissing ? "created" : "repaired") : repaired.action;
      return {
        ...repaired,
        sourceFile: path.join(slotDir, "slot.yaml"),
        linkPath: path.join(slotDir, "out"),
        action,
      };
    });
    if (item !== undefined) items.push(item);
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

interface ProjectSlotRoot extends SlotConsistencyRoot {
  readonly caseDir: string;
  readonly manifest: PackageManifest;
}

function slotRoot(name: string, pkg: ResolvedPackageRef): ProjectSlotRoot {
  return { name, pkgId: pkg.pkgId, caseDir: path.resolve(pkg.pkgDir, "..", ".."), manifest: pkg.manifest };
}

function readBoundSlotPackage(projectDir: string, slot: string): ResolvedPackageRef | undefined {
  const slotDir = path.join(projectDir, "registry", "current", slot);
  const storage = resolveSlotStorage(slotDir);
  const record = path.join(storage?.dir ?? slotDir, "slot.yaml");
  assertNotFrozenLegacy([record], projectDir);
  if (storage === undefined) return undefined;
  const snapshot = readSlotSnapshot(slotDir, storage);
  if (snapshot === undefined) return undefined;
  const { pkg_id: pkgId, pkg_relpath: relpath } = snapshot.slotData;
  const target = path.resolve(slotDir, relpath);
  const pkgDir = path.dirname(target);
  assertNotFrozenLegacy([target, path.join(pkgDir, "manifest.json")], projectDir);
  const manifest = verifyLinkTargetParity(target, pkgId, record);
  return { pkgId, pkgDir, dirName: path.basename(pkgDir), manifest };
}

function requireBoundSlotPackage(projectDir: string, slot: string): ResolvedPackageRef {
  const pkg = readBoundSlotPackage(projectDir, slot);
  if (pkg !== undefined) return pkg;
  throw new WpkgError(EXIT_PRECONDITION, "SLOT_NOT_FOUND", `Current Slot "${slot}" is not set.`, { slot, projectDir });
}

function resolveSlotPackageRef(projectDir: string, ref: string): ResolvedPackageRef {
  if (ref.startsWith("current:")) {
    return requireBoundSlotPackage(projectDir, parseSlotName(ref.slice("current:".length)));
  }
  return resolveProjectPkgRef(projectDir, ref);
}

function activeSlotRoots(projectDir: string, excluding?: string): ProjectSlotRoot[] {
  const currentDir = path.join(projectDir, "registry", "current");
  assertNotFrozenLegacy([currentDir], projectDir);
  const roots: ProjectSlotRoot[] = [];
  for (const name of listSlotNames(currentDir)) {
    if (name === excluding) continue;
    const pkg = readBoundSlotPackage(projectDir, name);
    if (pkg !== undefined) roots.push(slotRoot(name, pkg));
  }
  return roots;
}

type ConsistencyCopy = { readonly caseName: string; readonly manifest: PackageManifest };

function collectProjectConsistencyCopies(projectDir: string): Map<Sha256Prefixed, ConsistencyCopy[]> {
  const copiesById = new Map<Sha256Prefixed, ConsistencyCopy[]>();
  for (const caseDir of listProjectCases(projectDir)) {
    const storeDir = path.join(caseDir, "store");
    if (!fs.lstatSync(storeDir, { throwIfNoEntry: false })?.isDirectory() || isFrozenLegacyDir(storeDir)) continue;
    const caseName = path.basename(caseDir);
    const entries = fs.readdirSync(storeDir, { withFileTypes: true })
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".staging-")) continue;
      const pkgDir = path.join(storeDir, entry.name);
      const record = fs.lstatSync(path.join(pkgDir, "manifest.json"), { throwIfNoEntry: false });
      if (!record?.isFile() || isFrozenLegacyDir(pkgDir)) continue;
      const manifest = readStoreManifest(pkgDir);
      const copy = { caseName, manifest };
      const copies = copiesById.get(manifest.pkg_id);
      if (copies === undefined) copiesById.set(manifest.pkg_id, [copy]);
      else copies.push(copy);
    }
  }
  return copiesById;
}

function projectSlotFindings(projectDir: string, roots: readonly ProjectSlotRoot[]): SlotConsistencyFinding[] {
  let copiesById: Map<Sha256Prefixed, ConsistencyCopy[]> | undefined;
  return analyzeSlotConsistency(roots, (id, root) => {
    if (id === root.pkgId) return root.manifest;
    copiesById ??= collectProjectConsistencyCopies(projectDir);
    const copies = copiesById.get(id);
    return copies === undefined ? undefined : preferredConsistencyCopy(copies, path.basename(root.caseDir))?.manifest;
  });
}

function assertSlotConsistency(projectDir: string, findings: SlotConsistencyFinding[]): void {
  if (findings.length === 0) return;
  const lines = [`Found ${findings.length} Current Slot divergence finding(s):`];
  for (const { left, right, signals, outputsEqual, diffSummary } of findings) {
    lines.push(
      `  ${left.pkgId} (${left.roots.join(", ")}) vs ${right.pkgId} (${right.roots.join(", ")}): ${signals.join(", ")}`,
      `    Output bytes: ${outputsEqual ? "identical" : "different"} (outputsEqual=${outputsEqual})`,
    );
    if (diffSummary.onlyInLeft.length > 0) lines.push(`    Only in left: ${diffSummary.onlyInLeft.join(", ")}`);
    if (diffSummary.onlyInRight.length > 0) lines.push(`    Only in right: ${diffSummary.onlyInRight.join(", ")}`);
    if (diffSummary.modified.length > 0) lines.push(`    Modified: ${diffSummary.modified.join(", ")}`);
  }
  throw new WpkgError(EXIT_PRECONDITION, "SLOT_DIVERGENCE", lines.join("\n"), { projectDir, findings });
}

interface SlotConsistencyOverride {
  readonly allowDivergence?: boolean;
  readonly reason?: string;
}

function slotOverrideReason(input: SlotConsistencyOverride): string | undefined {
  return input.allowDivergence ? assertNonEmptyTrimmed(input.reason ?? "", "reason") : undefined;
}

interface SlotPreflightInput extends SlotConsistencyOverride {
  readonly projectRoot: string;
  readonly roots: readonly ProjectSlotRoot[];
  readonly replacingSlot?: string;
}

/** Read-only preflight; supplying a replacement Slot also checks remaining active Slots. */
export function preflightSlotConsistency(input: SlotPreflightInput): SlotConsistencyFinding[] {
  const reason = slotOverrideReason(input);
  const roots = input.replacingSlot === undefined
    ? input.roots
    : [...input.roots, ...activeSlotRoots(input.projectRoot, input.replacingSlot)];
  const findings = projectSlotFindings(input.projectRoot, roots);
  if (reason === undefined) assertSlotConsistency(input.projectRoot, findings);
  return findings;
}

interface CheckCurrentSlotsInput {
  readonly refs: readonly string[];
  readonly slot?: string;
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
}

export function checkCurrentSlots(input: CheckCurrentSlotsInput): SlotCheckResult {
  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  const slot = input.slot === undefined ? undefined : parseSlotName(input.slot);
  const selected = input.refs.map(ref => {
    const namedSlot = SlotSlugSchema.safeParse(ref);
    const pkg = (namedSlot.success ? readBoundSlotPackage(projectDir, namedSlot.data) : undefined)
      ?? resolveSlotPackageRef(projectDir, ref);
    return slotRoot(slot !== undefined && input.refs.length === 1 ? slot : ref, pkg);
  });
  if (slot !== undefined && selected.length === 0) selected.push(slotRoot(slot, requireBoundSlotPackage(projectDir, slot)));
  const roots = slot !== undefined || selected.length === 0
    ? [...selected, ...activeSlotRoots(projectDir, slot)]
    : selected;
  // A scoped check reports only pairs that are actually related to a requested
  // root, including conflicts within a replacement's own input closure.
  let findings = projectSlotFindings(projectDir, roots);
  if (slot !== undefined) {
    const focusedNames = new Set(selected.map(root => root.name));
    findings = findings.filter(({ left, right }) =>
      left.roots.some(name => focusedNames.has(name)) || right.roots.some(name => focusedNames.has(name)),
    );
  }
  assertSlotConsistency(projectDir, findings);
  return SlotCheckResultSchema.parse({ projectDir, findings });
}

function parseSlotName(slot: string): SlotSlug {
  if (slot === "assets") {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "RETIRED_REGISTRY_ASSETS",
      `Refused: "registry/assets/" is retired in wpkg v5. Use official Source packages and named registry/current/<slot>/ pointers instead.`,
      { slot },
    );
  }
  const parsedSlot = SlotSlugSchema.safeParse(slot);
  if (!parsedSlot.success) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_SLOT_SLUG",
      `Invalid slot slug "${slot}": ${parsedSlot.error.issues.map((i) => i.message).join("; ")}`,
      { slot },
    );
  }
  return parsedSlot.data;
}

export function validateCurrentSlotSelection(slot: string, note: string): { slot: SlotSlug; note: string } {
  return { slot: parseSlotName(slot), note: assertNonEmptyTrimmed(note, "note") };
}

type CheckSlotCandidate = (resolved: ResolvedPackageRef) => SlotConsistencyFinding[];
type SealSlotCandidate = (checkCandidate: CheckSlotCandidate) => ResolvedPackageRef;

export type SetCurrentSlotInput = SlotConsistencyOverride & {
  readonly slot: string;
  readonly note: string;
  readonly projectOption?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: Date;
} & (
  | { readonly pkgRef: string; readonly seal?: never }
  // Seal must check the exact candidate before publication or successful reuse.
  | { readonly pkgRef?: never; readonly seal: SealSlotCandidate }
);

function assertSlotCandidateWritable(slot: SlotSlug, resolved: ResolvedPackageRef, cwd: string, pkgRef?: string): void {
  if (resolved.manifest.identity.role === "verify") {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_PACKAGE_ROLE",
      `Current Slot cannot point to a "verify" package ("${resolved.dirName}"); expected "build" or "source".`,
      { slot, pkgRef, pkgId: resolved.pkgId, role: resolved.manifest.identity.role },
    );
  }
  assertNotFrozenLegacy([path.join(resolved.pkgDir, "out"), path.join(resolved.pkgDir, "manifest.json")], cwd);
}

function assertActiveSlotGenerationsNotFrozen(currentDir: string, cwd: string): void {
  for (const name of listSlotNames(currentDir)) {
    const slotDir = path.join(currentDir, name);
    const storage = resolveSlotStorage(slotDir);
    if (storage === undefined) continue;
    assertNotFrozenLegacy([path.join(storage.dir, "slot.yaml"), path.join(storage.dir, "out")], cwd);
  }
}

export function setCurrentSlot(input: SetCurrentSlotInput): SlotSetResult {
  const { slot, note } = validateCurrentSlotSelection(input.slot, input.note);
  const reason = slotOverrideReason(input);
  const projectDir = resolveProjectDir(input.projectOption, input.cwd, input.config);
  let selectCandidate: SealSlotCandidate;
  if (input.seal === undefined) {
    const resolved = resolveSlotPackageRef(projectDir, input.pkgRef);
    assertSlotCandidateWritable(slot, resolved, input.cwd, input.pkgRef);
    selectCandidate = () => resolved;
  } else {
    selectCandidate = input.seal;
  }

  const currentDir = path.join(projectDir, "registry", "current");
  const slotDir = path.join(currentDir, slot);
  const slotYamlPath = path.join(slotDir, "slot.yaml");
  const outLink = path.join(slotDir, "out");

  // Keep the decision and publication under the same Project lock, and retain
  // the per-Slot writer lock to exclude repair of this specific pointer.
  const projectLock = path.join(projectDir, ".wpkg-current-slots.lock");
  assertNotFrozenLegacy([slotYamlPath, outLink, projectLock], input.cwd);
  // The Project lock is a persistent filesystem entry. A frozen generation
  // (even one with a missing public pointer) must refuse before creating it.
  assertActiveSlotGenerationsNotFrozen(currentDir, input.cwd);
  return withFileLock(projectLock, () => withSlotWriter(slotDir, input.cwd, () => {
    assertActiveSlotGenerationsNotFrozen(currentDir, input.cwd);
    const previous = resolveSlotStorage(slotDir);
    assertReplaceableSlot(slotDir, previous);
    if (previous !== undefined) assertNotRealPathConflict(path.join(previous.dir, "out"));
    const previousPkgId = readSlotSnapshot(slotDir, previous)?.slotData.pkg_id;
    let checked: { readonly candidate: ResolvedPackageRef; readonly findings: SlotConsistencyFinding[] } | undefined;
    const checkCandidate: CheckSlotCandidate = candidate => {
      assertSlotCandidateWritable(slot, candidate, input.cwd, input.pkgRef);
      const findings = preflightSlotConsistency({
        projectRoot: projectDir,
        roots: [slotRoot(slot, candidate)],
        replacingSlot: slot,
        ...(reason === undefined ? {} : { allowDivergence: true, reason }),
      });
      checked = { candidate, findings };
      return findings;
    };
    const resolved = selectCandidate(checkCandidate);
    const targetOutDir = path.join(resolved.pkgDir, "out");
    verifyLinkTargetParity(targetOutDir, resolved.pkgId, slotYamlPath);
    if (input.seal !== undefined && (checked?.candidate.pkgId !== resolved.pkgId || checked.candidate.pkgDir !== resolved.pkgDir)) {
      throw new Error("Seal must preflight the Package being installed in the Current Slot.");
    }
    const findings = checked?.findings ?? checkCandidate(resolved);
    const updatedAt = (input.now ?? new Date()).toISOString();
    const slotData = SlotYamlSchema.parse({
      schema: "workdir-current-slot/v5",
      slot,
      pkg_id: resolved.pkgId,
      pkg_relpath: toPosixRelPath(slotDir, targetOutDir),
      note,
      updated_at: updatedAt,
      ...(previousPkgId !== undefined ? { previous_pkg_id: previousPkgId } : {}),
      ...(reason !== undefined && findings.length > 0
        ? { divergence_override: { acknowledged_at: updatedAt, reason, finding_count: findings.length } }
        : {}),
    });
    const options = input.env === undefined ? {} : { env: input.env };
    const workdirsRoot = path.dirname(fs.realpathSync(projectDir));
    const link = withCurrentSlotPublicationLock(workdirsRoot, input.cwd, () =>
      installSlotGeneration(slotDir, previous, slotData, targetOutDir, options));
    return SlotSetResultSchema.parse({
      projectDir, slot, slotDir, slotYamlPath, outLink, linkKind: link.kind, usedFallback: link.usedFallback, slotData,
    });
  }));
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
    for (const name of listSlotNames(currentDir)) {
      const slotDir = path.join(currentDir, name);
      const snapshot = readSlotSnapshot(slotDir);
      if (snapshot === undefined) continue;
      const { storage, slotData } = snapshot;
      const outLink = path.join(slotDir, "out");
      const pinnedOut = path.join(storage.dir, "out");
      const targetOutDir = path.resolve(slotDir, slotData.pkg_relpath);
      let linkHealthy = false;
      try {
        linkHealthy =
          !storage.needsRepair &&
          isDirectoryLink(pinnedOut) &&
          isDirectory(targetOutDir) &&
          path.relative(fs.realpathSync(pinnedOut), fs.realpathSync(targetOutDir)) === "";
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
  // A title ending in spaced hashes needs its own ATX closer so the title's hashes are literal.
  const heading = /(?:^|[\t ])#+$/.test(title) ? `# ${title} #` : `# ${title}`;
  const raw = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, "utf8") : "";
  const existing = findMarkdownH1(raw);
  let output: string;
  if (existing !== undefined) {
    output = raw.slice(0, existing.start) + heading + raw.slice(existing.end);
  } else {
    const first = raw.startsWith("\uFEFF") ? 1 : 0;
    const newline = /\r\n|\n|\r/.exec(raw)?.[0] ?? "\n";
    output = raw.slice(0, first) + heading + newline + raw.slice(first);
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
    assertNotFrozenLegacy([deliveryYamlPath], input.cwd);
    const { delivery: updated } = updateDelivery(deliveryYamlPath, input.cwd, (existing) => ({
      delivery: DeliveryYamlSchema.parse({ ...existing, title }),
    }));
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
  assertNotFrozenLegacy(allCopies.map((copy) => path.join(copy.pkgDir, "README.md")), input.cwd);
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

export { listProjectCases };
