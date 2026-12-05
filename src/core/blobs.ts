import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import {
  DEFAULT_BLOB_CACHE_BUDGET_BYTES,
  MirrorMarkerSchema,
  type RemovableHddMirror,
  type WpkgConfig,
} from "../schemas/config.ts";
import type { PackageManifest, Sha256Prefixed, TreeEntry } from "../schemas/package.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy, isFrozenLegacyDir } from "./freeze.ts";
import { hashFileBytes, stripSha256Prefix } from "./hash.ts";
import {
  findCaseAncestor,
  isCaseDirectory,
  isDirectory,
  readStoreManifest,
  resolveCaseDir,
  resolvePkgRef,
} from "./store-ref.ts";

export const BLOBS_DIR_NAME = ".wpkg-blobs";

const Win32VolumeItemSchema = z
  .object({
    DeviceID: z.string().nullable().optional(),
    DriveLetter: z.string().nullable().optional(),
    Name: z.string().nullable().optional(),
    Label: z.string().nullable().optional(),
  })
  .strict();

const Win32VolumeListSchema = z.union([Win32VolumeItemSchema, z.array(Win32VolumeItemSchema)]);

export interface MirrorDescriptor {
  readonly kind: "rustfs" | "hdd";
  readonly id: string;
  readonly label: string;
  readonly online: boolean;
  readonly mirrorRoot?: string;
  readonly mountRoot?: string;
  readonly keepPath?: string;
  readonly osVolumeUuid?: string;
}

export interface MirrorSyncSummary {
  readonly onlineMirrorCount: number;
  readonly onlineMirrors: readonly string[];
  readonly copiedCount: number;
  readonly skippedCount: number;
  readonly bytesCopied: number;
  readonly advisories: readonly string[];
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function ensureReadOnly(filePath: string): void {
  const stat = fs.statSync(filePath);
  if ((stat.mode & 0o222) !== 0) {
    fs.chmodSync(filePath, 0o444);
  }
}

export function unlinkReadOnlySafe(filePath: string): void {
  try {
    fs.chmodSync(filePath, 0o666);
  } catch {
    // ignore chmod failures if file is missing or on restricted FS
  }
  fs.unlinkSync(filePath);
}

export function expandHomePath(inputPath: string): string {
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function getBlobStoreRoot(workdirsRoot: string): string {
  return path.join(path.resolve(workdirsRoot), BLOBS_DIR_NAME);
}

export function getBlobPath(workdirsRoot: string, sha256OrHex: string): string {
  const hex = stripSha256Prefix(sha256OrHex);
  return path.join(getBlobStoreRoot(workdirsRoot), "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
}

export function getMirrorBlobPath(mirrorRoot: string, sha256OrHex: string): string {
  const hex = stripSha256Prefix(sha256OrHex);
  return path.join(path.resolve(mirrorRoot), "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
}

export interface StoreBlobResult {
  readonly blobPath: string;
  readonly sha256: Sha256Prefixed;
  readonly hex: string;
  readonly size: number;
  readonly alreadyExisted: boolean;
}

export function storeBlobFromFile(workdirsRoot: string, srcFilePath: string): StoreBlobResult {
  const { size, sha256, hex } = hashFileBytes(srcFilePath);
  const blobPath = getBlobPath(workdirsRoot, hex);

  if (fs.existsSync(blobPath)) {
    const existing = hashFileBytes(blobPath);
    if (existing.size !== size || existing.sha256 !== sha256) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_BLOB",
        `Existing cached blob at ${blobPath} failed integrity check (expected ${sha256}, found ${existing.sha256}).`,
        { blobPath, expected: sha256, actual: existing.sha256 },
      );
    }
    ensureReadOnly(blobPath);
    return {
      blobPath,
      sha256,
      hex,
      size,
      alreadyExisted: true,
    };
  }

  fs.mkdirSync(path.dirname(blobPath), { recursive: true });
  const tmpPath = `${blobPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    fs.copyFileSync(srcFilePath, tmpPath);
    fs.chmodSync(tmpPath, 0o444);
    try {
      fs.renameSync(tmpPath, blobPath);
    } catch (renameErr) {
      if (fs.existsSync(blobPath)) {
        const existing = hashFileBytes(blobPath);
        if (existing.size === size && existing.sha256 === sha256) {
          ensureReadOnly(blobPath);
          return {
            blobPath,
            sha256,
            hex,
            size,
            alreadyExisted: true,
          };
        }
      }
      throw renameErr;
    }
    ensureReadOnly(blobPath);
    return {
      blobPath,
      sha256,
      hex,
      size,
      alreadyExisted: false,
    };
  } catch (err) {
    if (err instanceof WpkgError) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "BLOB_STORE_ERROR",
      `Failed to store blob at ${blobPath}: ${reason}`,
      { blobPath, srcFilePath },
    );
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        unlinkReadOnlySafe(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export function materializeBlobHardlink(
  blobPath: string,
  destPath: string,
): { readonly method: "hardlink" | "copy-exdev" } {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  try {
    fs.linkSync(blobPath, destPath);
    ensureReadOnly(destPath);
    return { method: "hardlink" };
  } catch (err) {
    if (isErrnoException(err) && err.code === "EXDEV") {
      try {
        fs.copyFileSync(blobPath, destPath);
        fs.chmodSync(destPath, 0o444);
        return { method: "copy-exdev" };
      } catch (copyErr) {
        const reason = copyErr instanceof Error ? copyErr.message : String(copyErr);
        throw new WpkgError(
          EXIT_IO_OR_CORRUPT,
          "BLOB_MATERIALIZE_ERROR",
          `Failed to copy blob across volumes from ${blobPath} to ${destPath}: ${reason}`,
          { blobPath, destPath },
        );
      }
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "BLOB_MATERIALIZE_ERROR",
      `Failed to hardlink blob from ${blobPath} to ${destPath}: ${reason}`,
      { blobPath, destPath },
    );
  }
}

interface CandidateMount {
  readonly mountRoot: string;
  readonly osVolumeUuid?: string;
}

function splitScanDirsEnv(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const parts =
    process.platform !== "win32" && !trimmed.includes(":") && trimmed.includes(";")
      ? trimmed.split(";")
      : trimmed.split(path.delimiter);
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const clean = part.trim();
    if (clean.length === 0) {
      continue;
    }
    const abs = path.resolve(expandHomePath(clean));
    if (!seen.has(abs)) {
      seen.add(abs);
      resolved.push(abs);
    }
  }
  return resolved;
}

function extractVolumeUuid(deviceId: string | null | undefined): string | undefined {
  if (!deviceId) {
    return undefined;
  }
  const match = /\\Volume\{([0-9a-fA-F-]+)\}/i.exec(deviceId);
  return match?.[1]?.toLowerCase();
}

function discoverWindowsVolumeMounts(): CandidateMount[] {
  const mounts: CandidateMount[] = [];
  const seenRoots = new Set<string>();

  try {
    const proc = Bun.spawnSync(
      [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Volume | Where-Object { $_.DriveLetter -or ($_.Name -and -not $_.Name.StartsWith('\\\\?\\')) } | Select-Object DeviceID, DriveLetter, Name, Label | ConvertTo-Json -Compress",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode === 0) {
      const stdout = proc.stdout.toString("utf8").trim();
      if (stdout.length > 0) {
        const rawJson: unknown = JSON.parse(stdout);
        const parsed = Win32VolumeListSchema.safeParse(rawJson);
        if (parsed.success) {
          const items = Array.isArray(parsed.data) ? parsed.data : [parsed.data];
          for (const item of items) {
            const rawRoot = item.Name ?? item.DriveLetter;
            if (!rawRoot || rawRoot.startsWith("\\\\?\\")) {
              continue;
            }
            const mountRoot = path.resolve(rawRoot);
            if (!seenRoots.has(mountRoot)) {
              seenRoots.add(mountRoot);
              const uuid = extractVolumeUuid(item.DeviceID);
              mounts.push({
                mountRoot,
                ...(uuid !== undefined ? { osVolumeUuid: uuid } : {}),
              });
            }
          }
          if (mounts.length > 0) {
            return mounts;
          }
        }
      }
    }
  } catch {
    // fallback to mountvol below
  }

  try {
    const proc = Bun.spawnSync(["mountvol"], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode === 0) {
      const lines = proc.stdout.toString("utf8").split(/\r?\n/);
      let currentUuid: string | undefined;
      for (const line of lines) {
        const volMatch = /\\\\\?\\Volume\{([0-9a-fA-F-]+)\}\\?/i.exec(line);
        if (volMatch?.[1]) {
          currentUuid = volMatch[1].toLowerCase();
          continue;
        }
        const trimmed = line.trim();
        if (currentUuid !== undefined && /^[A-Za-z]:\\/.test(trimmed)) {
          const mountRoot = path.resolve(trimmed);
          if (!seenRoots.has(mountRoot)) {
            seenRoots.add(mountRoot);
            mounts.push({ mountRoot, osVolumeUuid: currentUuid });
          }
        } else if (trimmed.length === 0) {
          currentUuid = undefined;
        }
      }
    }
  } catch {
    // ignore mountvol failure
  }

  return mounts;
}

function discoverPosixVolumeMounts(): CandidateMount[] {
  const candidates: CandidateMount[] = [];
  const seen = new Set<string>();
  const parentBases =
    process.platform === "darwin"
      ? ["/Volumes"]
      : ["/mnt", "/media", `/run/media/${os.userInfo().username}`];

  for (const base of parentBases) {
    if (!fs.existsSync(base)) {
      continue;
    }
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const mountRoot = path.resolve(base, entry.name);
        if (!seen.has(mountRoot)) {
          seen.add(mountRoot);
          candidates.push({ mountRoot });
        }
      }
    } catch {
      // ignore unreadable mount parent
    }
  }
  return candidates;
}

function getCandidateMountRoots(env: Readonly<Record<string, string | undefined>>): CandidateMount[] {
  const override = env.WPKG_MIRROR_SCAN_DIRS;
  if (override !== undefined) {
    return splitScanDirsEnv(override).map((mountRoot) => ({ mountRoot }));
  }
  if (process.platform === "win32") {
    return discoverWindowsVolumeMounts();
  }
  return discoverPosixVolumeMounts();
}

function resolveHddMirrorRoot(mountRoot: string): string {
  const nestedBlobs = path.join(mountRoot, "wpkg-blobs");
  try {
    if (fs.existsSync(nestedBlobs) && fs.statSync(nestedBlobs).isDirectory()) {
      return nestedBlobs;
    }
  } catch {
    // fall back to mountRoot
  }
  return mountRoot;
}

function matchConfiguredHdd(
  configured: RemovableHddMirror,
  mounts: readonly CandidateMount[],
): MirrorDescriptor {
  const targetUuid = configured.mirror_uuid.trim().toLowerCase();
  for (const mount of mounts) {
    const markerPath = path.join(mount.mountRoot, ".wpkg-mirror.json");
    if (!fs.existsSync(markerPath)) {
      continue;
    }
    let parsedMarker: unknown;
    try {
      parsedMarker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    } catch {
      continue;
    }
    const markerResult = MirrorMarkerSchema.safeParse(parsedMarker);
    if (!markerResult.success) {
      continue;
    }
    if (markerResult.data.mirror_uuid.trim().toLowerCase() !== targetUuid) {
      continue;
    }
    return {
      kind: "hdd",
      id: configured.mirror_uuid,
      label: configured.label ?? markerResult.data.label ?? configured.mirror_uuid,
      online: true,
      mountRoot: mount.mountRoot,
      mirrorRoot: resolveHddMirrorRoot(mount.mountRoot),
      ...(mount.osVolumeUuid !== undefined ? { osVolumeUuid: mount.osVolumeUuid } : {}),
    };
  }
  return {
    kind: "hdd",
    id: configured.mirror_uuid,
    label: configured.label ?? configured.mirror_uuid,
    online: false,
  };
}

export function discoverMirrors(
  config: WpkgConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): MirrorDescriptor[] {
  if (config.mirrors === undefined) {
    return [];
  }

  const mirrors: MirrorDescriptor[] = [];

  // Priority 1: rustfs mount gated by .keep sentinel
  const rawRustfsRoot =
    config.mirrors.rustfsRoot ?? path.join(os.homedir(), "rustfs-mounted", "wpkg-blobs");
  const rustfsRoot = path.resolve(expandHomePath(rawRustfsRoot));

  let rustfsOnline = false;
  let keepPath: string;
  if (config.mirrors.rustfsKeepPath !== undefined) {
    keepPath = path.resolve(expandHomePath(config.mirrors.rustfsKeepPath));
    rustfsOnline = fs.existsSync(keepPath);
  } else {
    const parentKeep = path.join(path.dirname(rustfsRoot), ".keep");
    const rootKeep = path.join(rustfsRoot, ".keep");
    if (fs.existsSync(parentKeep)) {
      rustfsOnline = true;
      keepPath = parentKeep;
    } else if (fs.existsSync(rootKeep)) {
      rustfsOnline = true;
      keepPath = rootKeep;
    } else {
      rustfsOnline = false;
      keepPath = parentKeep;
    }
  }

  mirrors.push({
    kind: "rustfs",
    id: "rustfs",
    label: "rustfs",
    online: rustfsOnline,
    mirrorRoot: rustfsRoot,
    keepPath,
  });

  // Priority 2: removable HDDs matched via OS volume mounts + .wpkg-mirror.json
  const hdds = config.mirrors.removableHdds ?? [];
  if (hdds.length > 0) {
    const candidateMounts = getCandidateMountRoots(env);
    for (const hdd of hdds) {
      mirrors.push(matchConfiguredHdd(hdd, candidateMounts));
    }
  }

  return mirrors;
}

export function inspectMirrorBlob(
  mirrorBlobPath: string,
  expectedSha256: Sha256Prefixed,
  expectedSize: number,
): "missing" | "verified" | "corrupt" {
  if (!fs.existsSync(mirrorBlobPath)) {
    return "missing";
  }
  try {
    const stat = fs.statSync(mirrorBlobPath);
    if (!stat.isFile() || stat.size !== expectedSize) {
      return "corrupt";
    }
    const actual = hashFileBytes(mirrorBlobPath);
    if (actual.size !== expectedSize || actual.sha256 !== expectedSha256) {
      return "corrupt";
    }
    return "verified";
  } catch {
    return "corrupt";
  }
}

export function copyLocalBlobToMirror(
  localBlobPath: string,
  mirror: MirrorDescriptor,
  sha256: Sha256Prefixed,
  size: number,
): "copied" | "skipped" {
  if (!mirror.online || mirror.mirrorRoot === undefined) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "MIRROR_OFFLINE",
      `Mirror "${mirror.label}" is offline.`,
      { mirrorId: mirror.id },
    );
  }
  const destPath = getMirrorBlobPath(mirror.mirrorRoot, sha256);
  const state = inspectMirrorBlob(destPath, sha256, size);
  if (state === "verified") {
    return "skipped";
  }
  if (state === "corrupt") {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CORRUPT_MIRROR_BLOB",
      `Mirror "${mirror.label}" has corrupt blob at ${destPath} (expected ${sha256}, size ${size}).`,
      { mirrorId: mirror.id, destPath, expectedSha256: sha256, expectedSize: size },
    );
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.copyFileSync(localBlobPath, tmpPath);
    try {
      fs.renameSync(tmpPath, destPath);
    } catch (renameErr) {
      if (inspectMirrorBlob(destPath, sha256, size) === "verified") {
        return "skipped";
      }
      throw renameErr;
    }
    return "copied";
  } catch (err) {
    if (err instanceof WpkgError) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "MIRROR_WRITE_ERROR",
      `Failed to write blob ${sha256} to mirror "${mirror.label}" at ${destPath}: ${reason}`,
      { mirrorId: mirror.id, destPath, sha256 },
    );
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        unlinkReadOnlySafe(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export function syncManifestBlobsToMirrors(
  workdirsRoot: string,
  outputs: readonly TreeEntry[],
  config: WpkgConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): MirrorSyncSummary {
  const mirrors = discoverMirrors(config, env);
  const onlineMirrors = mirrors.filter((m) => m.online);
  if (onlineMirrors.length === 0) {
    return {
      onlineMirrorCount: 0,
      onlineMirrors: [],
      copiedCount: 0,
      skippedCount: 0,
      bytesCopied: 0,
      advisories: [
        "No blob mirrors are online; blobs stored locally only. Run `wpkg blob push` when a mirror is connected.",
      ],
    };
  }

  let copiedCount = 0;
  let skippedCount = 0;
  let bytesCopied = 0;
  const seenBlobs = new Set<string>();

  for (const entry of outputs) {
    if (seenBlobs.has(entry.sha256)) {
      continue;
    }
    seenBlobs.add(entry.sha256);
    const localBlobPath = getBlobPath(workdirsRoot, entry.sha256);
    if (!fs.existsSync(localBlobPath)) {
      continue;
    }
    for (const mirror of onlineMirrors) {
      const action = copyLocalBlobToMirror(localBlobPath, mirror, entry.sha256, entry.size);
      if (action === "copied") {
        copiedCount += 1;
        bytesCopied += entry.size;
      } else {
        skippedCount += 1;
      }
    }
  }

  return {
    onlineMirrorCount: onlineMirrors.length,
    onlineMirrors: onlineMirrors.map((m) => m.label),
    copiedCount,
    skippedCount,
    bytesCopied,
    advisories: [],
  };
}

export interface LocalBlobEntry {
  readonly hex: string;
  readonly sha256: Sha256Prefixed;
  readonly blobPath: string;
  readonly size: number;
  readonly atimeMs: number;
  readonly mtimeMs: number;
}

export interface SourcePackageRecord {
  readonly caseDir: string;
  readonly pkgDir: string;
  readonly dirName: string;
  readonly manifest: PackageManifest;
}

export interface DehydratedPackageSummary {
  readonly pkgId: Sha256Prefixed;
  readonly dirName: string;
  readonly pkgDir: string;
  readonly caseDir: string;
  readonly missingFiles: readonly string[];
}

export interface BlobPushResult {
  readonly scope: "global" | "project" | "case";
  readonly workdirsRoot: string;
  readonly onlineMirrors: readonly string[];
  readonly scannedBlobs: number;
  readonly copiedBlobs: number;
  readonly skippedBlobs: number;
  readonly bytesCopied: number;
}

export interface BlobStatusResult {
  readonly workdirsRoot: string;
  readonly localBlobCount: number;
  readonly localBytes: number;
  readonly budgetBytes: number;
  readonly overBudget: boolean;
  readonly utilizationPercent: number;
  readonly configuredMirrorCount: number;
  readonly onlineMirrorCount: number;
  readonly unsyncedBlobCount: number;
  readonly dehydratedPackageCount: number;
  readonly dehydratedFileCount: number;
  readonly dehydratedPackages: readonly DehydratedPackageSummary[];
  readonly mirrors: readonly MirrorDescriptor[];
}

export function resolveWorkdirsRoot(config: WpkgConfig, cwd: string): string {
  const caseAncestor = findCaseAncestor(cwd);
  if (caseAncestor !== undefined) {
    return path.resolve(caseAncestor, "..", "..");
  }
  return path.resolve(expandHomePath(config.defaultRoot));
}

export function scanLocalBlobs(workdirsRoot: string): LocalBlobEntry[] {
  const sha256Dir = path.join(getBlobStoreRoot(workdirsRoot), "sha256");
  if (!isDirectory(sha256Dir)) {
    return [];
  }
  const blobs: LocalBlobEntry[] = [];
  for (const aaDir of fs.readdirSync(sha256Dir, { withFileTypes: true })) {
    if (!aaDir.isDirectory() || !/^[0-9a-f]{2}$/.test(aaDir.name)) {
      continue;
    }
    const aaPath = path.join(sha256Dir, aaDir.name);
    for (const bbDir of fs.readdirSync(aaPath, { withFileTypes: true })) {
      if (!bbDir.isDirectory() || !/^[0-9a-f]{2}$/.test(bbDir.name)) {
        continue;
      }
      const bbPath = path.join(aaPath, bbDir.name);
      for (const fileEntry of fs.readdirSync(bbPath, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !/^[0-9a-f]{64}$/.test(fileEntry.name)) {
          continue;
        }
        const blobPath = path.join(bbPath, fileEntry.name);
        const stat = fs.statSync(blobPath);
        const hex = fileEntry.name;
        const sha256: Sha256Prefixed = `sha256:${hex}`;
        blobs.push({
          hex,
          sha256,
          blobPath,
          size: stat.size,
          atimeMs: stat.atimeMs,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }
  blobs.sort((a, b) => a.hex.localeCompare(b.hex));
  return blobs;
}

export function listCaseSourcePackages(caseDir: string): SourcePackageRecord[] {
  const storeDir = path.join(caseDir, "store");
  if (!isDirectory(storeDir)) {
    return [];
  }
  const records: SourcePackageRecord[] = [];
  for (const entry of fs.readdirSync(storeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".staging-")) {
      continue;
    }
    const pkgDir = path.join(storeDir, entry.name);
    const manifestPath = path.join(pkgDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      continue;
    }
    const manifest = readStoreManifest(pkgDir);
    if (manifest.identity.role === "source") {
      records.push({
        caseDir,
        pkgDir,
        dirName: entry.name,
        manifest,
      });
    }
  }
  return records;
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
  return cases;
}

export function isBlobVerifiedOnAnyMirror(
  sha256: Sha256Prefixed,
  size: number,
  onlineMirrors: readonly MirrorDescriptor[],
): MirrorDescriptor | undefined {
  for (const mirror of onlineMirrors) {
    if (!mirror.online || mirror.mirrorRoot === undefined) {
      continue;
    }
    const mirrorPath = getMirrorBlobPath(mirror.mirrorRoot, sha256);
    if (inspectMirrorBlob(mirrorPath, sha256, size) === "verified") {
      return mirror;
    }
  }
  return undefined;
}

function collectMissingFilesForSource(record: SourcePackageRecord): string[] {
  const missing: string[] = [];
  for (const out of record.manifest.outputs) {
    const outPath = path.join(record.pkgDir, "out", out.path);
    if (!fs.existsSync(outPath)) {
      missing.push(out.path);
    }
  }
  return missing;
}

function resolvePushTarget(
  target: string,
  config: WpkgConfig,
  cwd: string,
): {
  readonly scope: "global" | "project" | "case";
  readonly workdirsRoot: string;
  readonly caseDirs: readonly string[];
} {
  const defaultRoot = path.resolve(expandHomePath(config.defaultRoot));
  const cwdCandidate = path.resolve(cwd, target);
  const rootCandidate = path.join(defaultRoot, target);
  const resolved = fs.existsSync(cwdCandidate)
    ? cwdCandidate
    : fs.existsSync(rootCandidate)
      ? rootCandidate
      : undefined;

  if (resolved === undefined) {
    assertNotFrozenLegacy([cwdCandidate], cwd);
    throw new WpkgError(
      EXIT_PRECONDITION,
      "TARGET_NOT_FOUND",
      `Push target "${target}" does not exist as a path or project under ${defaultRoot}.`,
      { target, defaultRoot },
    );
  }

  assertNotFrozenLegacy([resolved], cwd);

  if (isCaseDirectory(resolved)) {
    return {
      scope: "case",
      workdirsRoot: path.resolve(resolved, "..", ".."),
      caseDirs: [resolved],
    };
  }

  if (resolved === defaultRoot) {
    return {
      scope: "global",
      workdirsRoot: defaultRoot,
      caseDirs: [],
    };
  }

  if (isDirectory(resolved)) {
    return {
      scope: "project",
      workdirsRoot: path.dirname(resolved),
      caseDirs: listCasesInProject(resolved),
    };
  }

  throw new WpkgError(
    EXIT_PRECONDITION,
    "INVALID_PUSH_TARGET",
    `Push target "${resolved}" must be a Case directory or Project directory.`,
    { target: resolved },
  );
}

export function pushBlobs(options: {
  readonly target?: string;
  readonly config: WpkgConfig;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): BlobPushResult {
  const env = options.env ?? process.env;
  let scope: "global" | "project" | "case" = "global";
  let workdirsRoot = resolveWorkdirsRoot(options.config, options.cwd);
  let targetCases: readonly string[] = [];

  if (options.target !== undefined) {
    const resolved = resolvePushTarget(options.target, options.config, options.cwd);
    scope = resolved.scope;
    workdirsRoot = resolved.workdirsRoot;
    targetCases = resolved.caseDirs;
  }

  const mirrors = discoverMirrors(options.config, env);
  const onlineMirrors = mirrors.filter((m) => m.online);
  if (onlineMirrors.length === 0) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "MIRROR_OFFLINE",
      "No blob mirrors are currently online. Connect rustfs or a configured removable HDD mirror and retry.",
      { mirrors },
    );
  }

  interface BlobTargetItem {
    readonly sha256: Sha256Prefixed;
    readonly size: number;
    readonly localPath: string;
  }

  const items: BlobTargetItem[] = [];
  if (scope === "global") {
    for (const local of scanLocalBlobs(workdirsRoot)) {
      const verified = hashFileBytes(local.blobPath);
      if (verified.sha256 !== local.sha256) {
        throw new WpkgError(
          EXIT_IO_OR_CORRUPT,
          "CORRUPT_BLOB",
          `Local cached blob at ${local.blobPath} failed integrity check (expected ${local.sha256}, found ${verified.sha256}).`,
          { blobPath: local.blobPath },
        );
      }
      items.push({ sha256: local.sha256, size: verified.size, localPath: local.blobPath });
    }
  } else {
    const seen = new Set<string>();
    for (const caseDir of targetCases) {
      for (const pkg of listCaseSourcePackages(caseDir)) {
        for (const out of pkg.manifest.outputs) {
          if (seen.has(out.sha256)) {
            continue;
          }
          seen.add(out.sha256);
          const localPath = getBlobPath(workdirsRoot, out.sha256);
          if (!fs.existsSync(localPath)) {
            const onMirror = isBlobVerifiedOnAnyMirror(out.sha256, out.size, onlineMirrors);
            if (onMirror !== undefined) {
              continue;
            }
            throw new WpkgError(
              EXIT_PRECONDITION,
              "BLOB_NOT_LOCAL",
              `Blob ${out.sha256} for ${pkg.dirName} (${out.path}) is neither in local .wpkg-blobs nor on an online mirror.`,
              { pkgId: pkg.manifest.pkg_id, sha256: out.sha256 },
            );
          }
          items.push({ sha256: out.sha256, size: out.size, localPath });
        }
      }
    }
  }

  let copiedBlobs = 0;
  let skippedBlobs = 0;
  let bytesCopied = 0;

  for (const item of items) {
    for (const mirror of onlineMirrors) {
      const action = copyLocalBlobToMirror(item.localPath, mirror, item.sha256, item.size);
      if (action === "copied") {
        copiedBlobs += 1;
        bytesCopied += item.size;
      } else {
        skippedBlobs += 1;
      }
    }
  }

  return {
    scope,
    workdirsRoot,
    onlineMirrors: onlineMirrors.map((m) => m.label),
    scannedBlobs: items.length,
    copiedBlobs,
    skippedBlobs,
    bytesCopied,
  };
}

export function getBlobStatus(options: {
  readonly config: WpkgConfig;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): BlobStatusResult {
  const env = options.env ?? process.env;
  const workdirsRoot = resolveWorkdirsRoot(options.config, options.cwd);
  const budgetBytes = options.config.blobCache?.budgetBytes ?? DEFAULT_BLOB_CACHE_BUDGET_BYTES;
  const localBlobs = scanLocalBlobs(workdirsRoot);
  const localBytes = localBlobs.reduce((sum, item) => sum + item.size, 0);

  const mirrors = discoverMirrors(options.config, env);
  const onlineMirrors = mirrors.filter((m) => m.online);

  let unsyncedBlobCount = 0;
  if (onlineMirrors.length === 0) {
    unsyncedBlobCount = localBlobs.length;
  } else {
    for (const blob of localBlobs) {
      if (isBlobVerifiedOnAnyMirror(blob.sha256, blob.size, onlineMirrors) === undefined) {
        unsyncedBlobCount += 1;
      }
    }
  }

  const dehydratedPackages: DehydratedPackageSummary[] = [];
  let dehydratedFileCount = 0;
  for (const caseDir of listCasesInRoot(workdirsRoot)) {
    for (const pkg of listCaseSourcePackages(caseDir)) {
      const missingFiles = collectMissingFilesForSource(pkg);
      if (missingFiles.length > 0) {
        dehydratedFileCount += missingFiles.length;
        dehydratedPackages.push({
          pkgId: pkg.manifest.pkg_id,
          dirName: pkg.dirName,
          pkgDir: pkg.pkgDir,
          caseDir,
          missingFiles,
        });
      }
    }
  }

  const utilizationPercent =
    budgetBytes > 0 ? Math.round((localBytes / budgetBytes) * 10000) / 100 : 0;

  return {
    workdirsRoot,
    localBlobCount: localBlobs.length,
    localBytes,
    budgetBytes,
    overBudget: localBytes > budgetBytes,
    utilizationPercent,
    configuredMirrorCount: mirrors.length,
    onlineMirrorCount: onlineMirrors.length,
    unsyncedBlobCount,
    dehydratedPackageCount: dehydratedPackages.length,
    dehydratedFileCount,
    dehydratedPackages,
    mirrors,
  };
}

export interface BlobPruneResult {
  readonly status: "within-budget" | "pruned" | "partial";
  readonly workdirsRoot: string;
  readonly caseDir?: string;
  readonly budgetBytes: number;
  readonly initialBytes: number;
  readonly remainingBytes: number;
  readonly evictedBlobs: number;
  readonly evictedBytes: number;
  readonly unlinkedHardlinks: number;
  readonly blockedUnmirroredCount: number;
  readonly dehydratedPackages: readonly string[];
  readonly advisories: readonly string[];
}

const SIZE_UNIT_MULTIPLIERS: Readonly<Record<string, number>> = {
  "": 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
};

export function parseByteSize(raw: string): number {
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]*)$/.exec(trimmed);
  if (!match) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_BUDGET",
      `Invalid byte size "${raw}": expected non-negative number with optional unit (B, KB, MB, GB, TB, KiB, MiB, GiB, TiB).`,
      { budget: raw },
    );
  }
  const numPart = match[1];
  const unitPart = (match[2] ?? "").toLowerCase();
  const multiplier = SIZE_UNIT_MULTIPLIERS[unitPart];
  if (numPart === undefined || multiplier === undefined) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_BUDGET",
      `Invalid byte size unit in "${raw}": expected B, KB, MB, GB, TB, KiB, MiB, GiB, or TiB.`,
      { budget: raw },
    );
  }
  const value = Number(numPart) * multiplier;
  if (!Number.isFinite(value) || value < 0) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_BUDGET",
      `Invalid byte size "${raw}": resulting byte count is out of range.`,
      { budget: raw },
    );
  }
  return Math.floor(value);
}

interface SourceHardlinkRef {
  readonly caseDir: string;
  readonly pkgDir: string;
  readonly outFilePath: string;
}

function indexSourceHardlinks(workdirsRoot: string): Map<Sha256Prefixed, SourceHardlinkRef[]> {
  const map = new Map<Sha256Prefixed, SourceHardlinkRef[]>();
  for (const caseDir of listCasesInRoot(workdirsRoot)) {
    for (const pkg of listCaseSourcePackages(caseDir)) {
      for (const out of pkg.manifest.outputs) {
        const outFilePath = path.join(pkg.pkgDir, "out", out.path);
        const list = map.get(out.sha256) ?? [];
        list.push({ caseDir, pkgDir: pkg.pkgDir, outFilePath });
        map.set(out.sha256, list);
      }
    }
  }
  return map;
}

export function pruneBlobs(options: {
  readonly config: WpkgConfig;
  readonly cwd: string;
  readonly budget?: string;
  readonly caseOption?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): BlobPruneResult {
  const env = options.env ?? process.env;
  const budgetBytes =
    options.budget !== undefined
      ? parseByteSize(options.budget)
      : (options.config.blobCache?.budgetBytes ?? DEFAULT_BLOB_CACHE_BUDGET_BYTES);

  const scopedCaseDir =
    options.caseOption !== undefined ? resolveCaseDir(options.caseOption, options.cwd) : undefined;
  const workdirsRoot =
    scopedCaseDir !== undefined
      ? path.resolve(scopedCaseDir, "..", "..")
      : resolveWorkdirsRoot(options.config, options.cwd);

  const allLocalBlobs = scanLocalBlobs(workdirsRoot);
  const refsBySha = indexSourceHardlinks(workdirsRoot);

  const candidateBlobs =
    scopedCaseDir !== undefined
      ? allLocalBlobs.filter((b) =>
          (refsBySha.get(b.sha256) ?? []).some(
            (ref) => ref.caseDir === scopedCaseDir && fs.existsSync(ref.outFilePath),
          ),
        )
      : allLocalBlobs;

  const initialBytes = candidateBlobs.reduce((sum, b) => sum + b.size, 0);
  if (initialBytes <= budgetBytes) {
    return {
      status: "within-budget",
      workdirsRoot,
      ...(scopedCaseDir !== undefined ? { caseDir: scopedCaseDir } : {}),
      budgetBytes,
      initialBytes,
      remainingBytes: initialBytes,
      evictedBlobs: 0,
      evictedBytes: 0,
      unlinkedHardlinks: 0,
      blockedUnmirroredCount: 0,
      dehydratedPackages: [],
      advisories: [],
    };
  }

  const mirrors = discoverMirrors(options.config, env);
  const onlineMirrors = mirrors.filter((m) => m.online);

  // Oldest atime first, then mtime, then hex tiebreaker
  const sorted = [...candidateBlobs].sort((a, b) => {
    if (a.atimeMs !== b.atimeMs) {
      return a.atimeMs - b.atimeMs;
    }
    if (a.mtimeMs !== b.mtimeMs) {
      return a.mtimeMs - b.mtimeMs;
    }
    return a.hex.localeCompare(b.hex);
  });

  let remainingBytes = initialBytes;
  let evictedBlobs = 0;
  let evictedBytes = 0;
  let unlinkedHardlinks = 0;
  let blockedUnmirroredCount = 0;
  const dehydratedPkgDirs = new Set<string>();

  for (const blob of sorted) {
    if (remainingBytes <= budgetBytes) {
      break;
    }

    // HARD SAFETY INVARIANT: never evict unless exact sha256 + size verified on >= 1 online mirror
    const verifiedMirror = isBlobVerifiedOnAnyMirror(blob.sha256, blob.size, onlineMirrors);
    if (verifiedMirror === undefined) {
      blockedUnmirroredCount += 1;
      continue;
    }

    const refs = refsBySha.get(blob.sha256) ?? [];
    const targetRefs =
      scopedCaseDir !== undefined ? refs.filter((r) => r.caseDir === scopedCaseDir) : refs;

    for (const ref of targetRefs) {
      if (fs.existsSync(ref.outFilePath)) {
        unlinkReadOnlySafe(ref.outFilePath);
        unlinkedHardlinks += 1;
        dehydratedPkgDirs.add(ref.pkgDir);
      }
    }

    const otherCaseStillUsesBlob =
      scopedCaseDir !== undefined &&
      refs.some((r) => r.caseDir !== scopedCaseDir && fs.existsSync(r.outFilePath));

    if (!otherCaseStillUsesBlob && fs.existsSync(blob.blobPath)) {
      unlinkReadOnlySafe(blob.blobPath);
    }

    evictedBlobs += 1;
    evictedBytes += blob.size;
    remainingBytes -= blob.size;
  }

  if (evictedBlobs === 0 && blockedUnmirroredCount > 0) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PRUNE_UNMIRRORED_REFUSED",
      `Refused to evict ${blockedUnmirroredCount} un-mirrored or unverified blob(s): no online mirror holds a verified sha256+size copy. Run \`wpkg blob push\` with a mirror online before pruning.`,
      {
        workdirsRoot,
        budgetBytes,
        initialBytes,
        blockedUnmirroredCount,
        onlineMirrors: onlineMirrors.map((m) => m.label),
      },
    );
  }

  const advisories: string[] = [];
  let status: "pruned" | "partial" = "pruned";
  if (remainingBytes > budgetBytes && blockedUnmirroredCount > 0) {
    status = "partial";
    advisories.push(
      `Skipped ${blockedUnmirroredCount} un-mirrored/unverified blob(s) to prevent data loss (${remainingBytes} bytes remain vs ${budgetBytes} byte budget). Run \`wpkg blob push\` when a mirror is online.`,
    );
  }

  return {
    status,
    workdirsRoot,
    ...(scopedCaseDir !== undefined ? { caseDir: scopedCaseDir } : {}),
    budgetBytes,
    initialBytes,
    remainingBytes,
    evictedBlobs,
    evictedBytes,
    unlinkedHardlinks,
    blockedUnmirroredCount,
    dehydratedPackages: Array.from(dehydratedPkgDirs).sort(),
    advisories,
  };
}

export interface RehydratePackageResult {
  readonly pkgId: Sha256Prefixed;
  readonly dirName: string;
  readonly pkgDir: string;
  readonly role: "source" | "build" | "verify";
  readonly pulledBlobs: number;
  readonly linkedFiles: number;
  readonly alreadyHydrated: number;
}

export interface BlobPullResult {
  readonly scope: "case" | "package";
  readonly workdirsRoot: string;
  readonly pulledBlobs: number;
  readonly linkedFiles: number;
  readonly alreadyHydrated: number;
  readonly packages: readonly RehydratePackageResult[];
}

export function rehydratePackageIfNeeded(
  workdirsRoot: string,
  pkgDir: string,
  config: WpkgConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): RehydratePackageResult {
  const resolvedRoot = path.resolve(workdirsRoot);
  const resolvedPkgDir = path.resolve(pkgDir);
  const manifest = readStoreManifest(resolvedPkgDir);

  if (manifest.identity.role !== "source") {
    return {
      pkgId: manifest.pkg_id,
      dirName: path.basename(resolvedPkgDir),
      pkgDir: resolvedPkgDir,
      role: manifest.identity.role,
      pulledBlobs: 0,
      linkedFiles: 0,
      alreadyHydrated: manifest.outputs.length,
    };
  }

  let onlineMirrorsCache: MirrorDescriptor[] | undefined;
  const getOnlineMirrors = (): MirrorDescriptor[] => {
    if (onlineMirrorsCache === undefined) {
      onlineMirrorsCache = discoverMirrors(config, env).filter((m) => m.online);
    }
    return onlineMirrorsCache;
  };

  let pulledBlobs = 0;
  let linkedFiles = 0;
  let alreadyHydrated = 0;

  for (const out of manifest.outputs) {
    const outFilePath = path.join(resolvedPkgDir, "out", out.path);
    const localBlobPath = getBlobPath(resolvedRoot, out.sha256);

    if (fs.existsSync(outFilePath)) {
      const actual = hashFileBytes(outFilePath);
      if (actual.size !== out.size || actual.sha256 !== out.sha256) {
        throw new WpkgError(
          EXIT_IO_OR_CORRUPT,
          "CORRUPT_STORE_OUTPUT",
          `Store output file ${outFilePath} failed integrity check (expected ${out.sha256}, found ${actual.sha256}).`,
          { outFilePath, expected: out.sha256, actual: actual.sha256 },
        );
      }
      alreadyHydrated += 1;
      continue;
    }

    if (!fs.existsSync(localBlobPath)) {
      const onlineMirrors = getOnlineMirrors();
      let verifiedMirrorPath: string | undefined;
      let sawCorruptMirror = false;

      for (const mirror of onlineMirrors) {
        if (mirror.mirrorRoot === undefined) {
          continue;
        }
        const candidatePath = getMirrorBlobPath(mirror.mirrorRoot, out.sha256);
        const state = inspectMirrorBlob(candidatePath, out.sha256, out.size);
        if (state === "verified") {
          verifiedMirrorPath = candidatePath;
          break;
        }
        if (state === "corrupt") {
          sawCorruptMirror = true;
        }
      }

      if (verifiedMirrorPath === undefined) {
        if (sawCorruptMirror) {
          throw new WpkgError(
            EXIT_IO_OR_CORRUPT,
            "CORRUPT_MIRROR_BLOB",
            `Mirror copy for blob ${out.sha256} (${out.path}) failed sha256/size verification.`,
            { pkgId: manifest.pkg_id, sha256: out.sha256, path: out.path },
          );
        }
        throw new WpkgError(
          EXIT_PRECONDITION,
          "MIRROR_OFFLINE",
          `Cannot rehydrate dehydrated Source file "${out.path}" (${out.sha256}): no online mirror has a verified copy.`,
          { pkgId: manifest.pkg_id, sha256: out.sha256, path: out.path },
        );
      }

      const stored = storeBlobFromFile(resolvedRoot, verifiedMirrorPath);
      if (!stored.alreadyExisted) {
        pulledBlobs += 1;
      }
    } else {
      const existing = hashFileBytes(localBlobPath);
      if (existing.size !== out.size || existing.sha256 !== out.sha256) {
        throw new WpkgError(
          EXIT_IO_OR_CORRUPT,
          "CORRUPT_BLOB",
          `Existing cached blob at ${localBlobPath} failed integrity check (expected ${out.sha256}, found ${existing.sha256}).`,
          { blobPath: localBlobPath, expected: out.sha256, actual: existing.sha256 },
        );
      }
    }

    materializeBlobHardlink(localBlobPath, outFilePath);
    linkedFiles += 1;
  }

  return {
    pkgId: manifest.pkg_id,
    dirName: path.basename(resolvedPkgDir),
    pkgDir: resolvedPkgDir,
    role: manifest.identity.role,
    pulledBlobs,
    linkedFiles,
    alreadyHydrated,
  };
}

function resolvePullTargetsAcrossRoot(
  workdirsRoot: string,
  pkgRef: string,
): Array<{ readonly caseDir: string; readonly pkgDir: string; readonly pkgId: Sha256Prefixed }> {
  const matches: Array<{
    readonly caseDir: string;
    readonly pkgDir: string;
    readonly pkgId: Sha256Prefixed;
  }> = [];

  for (const caseDir of listCasesInRoot(workdirsRoot)) {
    try {
      const resolved = resolvePkgRef(caseDir, pkgRef);
      matches.push({ caseDir, pkgDir: resolved.pkgDir, pkgId: resolved.pkgId });
    } catch (err) {
      if (err instanceof WpkgError && err.code === "PKG_NOT_FOUND") {
        continue;
      }
      throw err;
    }
  }

  if (matches.length === 0) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PKG_NOT_FOUND",
      `No package matching "${pkgRef}" found across Cases under ${workdirsRoot}.`,
      { pkgRef, workdirsRoot },
    );
  }

  const distinctIds = new Set(matches.map((m) => m.pkgId));
  if (distinctIds.size > 1) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "AMBIGUOUS_PKG_REF",
      `Ambiguous package reference "${pkgRef}" matched multiple distinct packages under ${workdirsRoot}: ${Array.from(
        distinctIds,
      ).join(", ")}.`,
      { pkgRef, pkgIds: Array.from(distinctIds) },
    );
  }

  return matches;
}

export function pullBlobs(options: {
  readonly target: string;
  readonly config: WpkgConfig;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): BlobPullResult {
  const env = options.env ?? process.env;
  const cwdCandidate = path.resolve(options.cwd, options.target);
  assertNotFrozenLegacy([cwdCandidate], options.cwd);

  let scope: "case" | "package" = "package";
  let workdirsRoot = resolveWorkdirsRoot(options.config, options.cwd);
  const targetPkgDirs: string[] = [];

  if (fs.existsSync(cwdCandidate) && isCaseDirectory(cwdCandidate)) {
    scope = "case";
    workdirsRoot = path.resolve(cwdCandidate, "..", "..");
    for (const pkg of listCaseSourcePackages(cwdCandidate)) {
      targetPkgDirs.push(pkg.pkgDir);
    }
  } else if (
    fs.existsSync(cwdCandidate) &&
    fs.existsSync(path.join(cwdCandidate, "manifest.json"))
  ) {
    scope = "package";
    const inferredCase = path.resolve(cwdCandidate, "..", "..");
    workdirsRoot = isCaseDirectory(inferredCase)
      ? path.resolve(inferredCase, "..", "..")
      : resolveWorkdirsRoot(options.config, options.cwd);
    targetPkgDirs.push(cwdCandidate);
  } else {
    scope = "package";
    const caseAncestor = findCaseAncestor(options.cwd);
    if (caseAncestor !== undefined) {
      workdirsRoot = path.resolve(caseAncestor, "..", "..");
      const resolved = resolvePkgRef(caseAncestor, options.target);
      targetPkgDirs.push(resolved.pkgDir);
    } else {
      const matches = resolvePullTargetsAcrossRoot(workdirsRoot, options.target);
      for (const m of matches) {
        targetPkgDirs.push(m.pkgDir);
      }
    }
  }

  const packages: RehydratePackageResult[] = [];
  let pulledBlobs = 0;
  let linkedFiles = 0;
  let alreadyHydrated = 0;

  for (const pkgDir of targetPkgDirs) {
    const res = rehydratePackageIfNeeded(workdirsRoot, pkgDir, options.config, env);
    packages.push(res);
    pulledBlobs += res.pulledBlobs;
    linkedFiles += res.linkedFiles;
    alreadyHydrated += res.alreadyHydrated;
  }

  return {
    scope,
    workdirsRoot,
    pulledBlobs,
    linkedFiles,
    alreadyHydrated,
    packages,
  };
}
