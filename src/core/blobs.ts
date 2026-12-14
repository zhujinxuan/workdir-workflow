import { dlopen, FFIType } from "bun:ffi";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";
import type { BlobPrunePlan, BlobStatusResultSchema } from "../schemas/blob.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import {
  DEFAULT_BLOB_CACHE_BUDGET_BYTES,
  MirrorMarkerSchema,
  type RemovableHddMirror,
  type WpkgConfig,
} from "../schemas/config.ts";
import type { PackageManifest, Sha256Prefixed, TreeEntry } from "../schemas/package.ts";
import { acquireBlobUseLease, readActiveBlobUses, type ActiveBlobUses } from "./blob-in-use.ts";
import { BLOBS_DIR_NAME } from "./blob-policy.ts";
import { pruneFileIdentity, type ConfirmedPruneRound } from "./blob-prune-round.ts";
import { collectBlobCacheChange, flushBlobCacheChanges, trackedBlobCacheBytes } from "./blob-cache-usage.ts";
import { BlobNotVerifiedError, BlobSourceError, readBlobCandidates } from "./blob-read.ts";
import { managedBlobLocation, requestRustFsObject, rustFsCandidate } from "./blob-remote.ts";
import { rankBlobsByUse } from "./blob-usage.ts";
import { listBlobWork, readBlobWorkProtectedDigests, withBlobWorkPruneGuard } from "./blob-work-queue.ts";
import { withCurrentSlotPublicationLock } from "./current-slot.ts";
import { readCurrentSlotBlobProtection, withCurrentSlotBlobPruneGuard, type CurrentSlotBlobProtection } from "./current-slot-blobs.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy, findFrozenLegacyAncestor } from "./freeze.ts";
import { hashFileBytes, stripSha256Prefix } from "./hash.ts";
import { pathContains, relativeWithin } from "./path-containment.ts";
import {
  findCaseAncestor,
  findPkgMatchesAcrossRoot,
  isCaseDirectory,
  isDirectory,
  listProjectCases,
  listCasesInRoot,
  readStoreManifest,
  resolveCaseDir,
  resolvePkgRef,
} from "./store-ref.ts";
import { discoverSystemVolumes, type SystemVolumeMount } from "./system-volumes.ts";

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

export type OnlineHddMirror = MirrorDescriptor & {
  readonly kind: "hdd";
  readonly online: true;
  readonly mirrorRoot: string;
  readonly mountRoot: string;
};

const RUSTFS_READ_ONLY = "RustFS mounts are read-only for mirror sync. Use `wpkg blob backfill <sha256>` to explicitly upload a verified blob to the configured managed store.";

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

function openWindowsDeletionApi() {
  const lib = dlopen("kernel32.dll", {
    CreateFileW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
      returns: FFIType.u64,
    },
    SetFileInformationByHandle: {
      args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  });
  const flags = new Uint32Array([0x01 | 0x02 | 0x10]); // DELETE | POSIX_SEMANTICS | IGNORE_READONLY_ATTRIBUTE
  return (filePath: string): boolean => {
    const widePath = Buffer.from(`${path.toNamespacedPath(filePath)}\0`, "utf16le");
    const handle = lib.symbols.CreateFileW(widePath, 0x00010000, 0x07, null, 3, 0x00200000, null);
    if (handle === 0xffffffffffffffffn) {
      return false;
    }
    try {
      const fileDispositionInfoEx = 21;
      return lib.symbols.SetFileInformationByHandle(handle, fileDispositionInfoEx, flags, flags.byteLength) !== 0;
    } finally {
      lib.symbols.CloseHandle(handle);
    }
  };
}

let unlinkWindowsFile: ((filePath: string) => boolean) | undefined;

export function unlinkReadOnlySafe(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
    return;
  } catch (err) {
    if (process.platform !== "win32" || !isErrnoException(err) ||
        (err.code !== "EACCES" && err.code !== "EPERM")) {
      throw err;
    }

    // Bun uses DeleteFileW, which refuses +R files. Delete only this name
    // instead of clearing +R on the inode shared by every Source hardlink.
    if (!(unlinkWindowsFile ??= openWindowsDeletionApi())(filePath)) {
      throw err;
    }
  }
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

interface StoreBlobResult {
  readonly blobPath: string;
  readonly sha256: Sha256Prefixed;
  readonly size: number;
  readonly alreadyExisted: boolean;
}

function assertCacheWritePaths(workdirsRoot: string, paths: readonly string[]): void {
  assertNotFrozenLegacy(paths, workdirsRoot);
  for (const blobPath of paths) {
    if (!hasCanonicalLayout(workdirsRoot, blobPath)) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_BLOB",
        `Refused to write cached blob through a linked path at ${blobPath}.`,
        { blobPath },
      );
    }
  }
}

function removeBlobSnapshot(stagingDir: string): void {
  const snapshot = path.join(stagingDir, "blob");
  if (fs.lstatSync(snapshot, { throwIfNoEntry: false }) !== undefined) {
    unlinkReadOnlySafe(snapshot);
  }
  fs.rmdirSync(stagingDir);
}

function assertRegularCacheBlob(blobPath: string): void {
  const entry = fs.lstatSync(blobPath, { throwIfNoEntry: false });
  if (entry !== undefined && !entry.isFile()) {
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "CORRUPT_BLOB", `Cached blob path is not a regular file: ${blobPath}.`, { blobPath });
  }
}

function publishBlobSnapshot(
  workdirsRoot: string,
  snapshot: string,
  blobPath: string,
  { sha256, size }: Pick<TreeEntry, "sha256" | "size">,
): StoreBlobResult {
  const created = fs.mkdirSync(path.dirname(blobPath), { recursive: true });
  ensureReadOnly(snapshot);
  try {
    try {
      // Publish without replacing an inode already linked into another Case.
      fs.linkSync(snapshot, blobPath);
    } catch (err) {
      if (!isErrnoException(err) || err.code !== "EXDEV") {
        throw err;
      }
      const localStagingDir = fs.mkdtempSync(path.join(path.dirname(blobPath), ".staging-"));
      try {
        const localSnapshot = path.join(localStagingDir, "blob");
        fs.copyFileSync(snapshot, localSnapshot, fs.constants.COPYFILE_EXCL);
        ensureReadOnly(localSnapshot);
        fs.linkSync(localSnapshot, blobPath);
      } finally {
        removeBlobSnapshot(localStagingDir);
      }
    }
    collectBlobCacheChange(workdirsRoot, sha256, blobPath, true,
      created !== undefined && pathContains(created, path.join(getBlobStoreRoot(workdirsRoot), "sha256")));
    return { blobPath, sha256, size, alreadyExisted: false };
  } catch (err) {
    if (!isErrnoException(err) || err.code !== "EEXIST") {
      throw err;
    }
    assertRegularCacheBlob(blobPath);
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
    return { blobPath, sha256, size, alreadyExisted: true };
  }
}

export function storeBlobFromFile(
  workdirsRoot: string,
  srcFilePath: string,
  expected?: Pick<TreeEntry, "sha256" | "size">,
): StoreBlobResult {
  const cacheRoot = getBlobStoreRoot(workdirsRoot);
  assertCacheWritePaths(workdirsRoot, [
    cacheRoot,
    ...(expected !== undefined ? [getBlobPath(workdirsRoot, expected.sha256)] : []),
  ]);
  let stagingDir: string | undefined;
  let blobPath: string | undefined;
  try {
    fs.mkdirSync(cacheRoot, { recursive: true });
    stagingDir = fs.mkdtempSync(path.join(cacheRoot, ".staging-"));
    const snapshot = path.join(stagingDir, "blob");
    fs.copyFileSync(srcFilePath, snapshot, fs.constants.COPYFILE_EXCL);
    const { size, sha256, hex } = hashFileBytes(snapshot);
    if (expected !== undefined && (size !== expected.size || sha256 !== expected.sha256)) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_MIRROR_BLOB",
        `Mirror copy at ${srcFilePath} changed after verification (expected ${expected.sha256}, found ${sha256}).`,
      );
    }

    blobPath = getBlobPath(workdirsRoot, hex);
    assertCacheWritePaths(workdirsRoot, [blobPath]);
    return publishBlobSnapshot(workdirsRoot, snapshot, blobPath, { sha256, size });
  } catch (err) {
    if (err instanceof WpkgError) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "BLOB_STORE_ERROR",
      `Failed to store blob from ${srcFilePath}: ${reason}`,
      { blobPath: blobPath ?? cacheRoot, srcFilePath },
    );
  } finally {
    if (stagingDir !== undefined) {
      removeBlobSnapshot(stagingDir);
    }
  }
}

/** Fill a private cache snapshot once, then publish it at the digest verified while writing it. */
export async function storeVerifiedBlobSnapshot<T extends Pick<TreeEntry, "sha256" | "size">>(
  workdirsRoot: string,
  fillSnapshot: (snapshot: string) => Promise<T>,
  expectedSha256: Sha256Prefixed | undefined,
): Promise<{ readonly verified: T; readonly alreadyExisted: boolean }> {
  const cacheRoot = getBlobStoreRoot(workdirsRoot);
  const expectedPath = expectedSha256 === undefined ? undefined : getBlobPath(workdirsRoot, expectedSha256);
  assertCacheWritePaths(workdirsRoot, expectedPath === undefined ? [cacheRoot] : [cacheRoot, expectedPath]);
  if (expectedPath !== undefined) assertRegularCacheBlob(expectedPath);
  // Do not recreate a missing Workdirs root as a side effect of publishing a snapshot.
  if (fs.lstatSync(cacheRoot, { throwIfNoEntry: false }) === undefined) {
    try {
      fs.mkdirSync(cacheRoot);
    } catch (error) {
      if (!isErrnoException(error) || error.code !== "EEXIST") throw error;
      assertCacheWritePaths(workdirsRoot, [cacheRoot]);
    }
  }
  const stagingDir = fs.mkdtempSync(path.join(cacheRoot, ".staging-"));
  const stagingIdentity = fs.lstatSync(stagingDir, { bigint: true });
  try {
    const snapshot = path.join(stagingDir, "blob");
    const verified = await fillSnapshot(snapshot);
    const blobPath = getBlobPath(workdirsRoot, verified.sha256);
    assertCacheWritePaths(workdirsRoot, [snapshot, blobPath]);
    const snapshotEntry = fs.lstatSync(snapshot, { throwIfNoEntry: false });
    if (!sameFile(stagingIdentity, fs.lstatSync(stagingDir, { bigint: true, throwIfNoEntry: false })) ||
        !snapshotEntry?.isFile() || snapshotEntry.size !== verified.size) {
      throw new WpkgError(EXIT_IO_OR_CORRUPT, "CORRUPT_BLOB", `The verified cache snapshot changed before publication: ${snapshot}.`);
    }
    assertRegularCacheBlob(blobPath);
    const { alreadyExisted } = publishBlobSnapshot(workdirsRoot, snapshot, blobPath, verified);
    return { verified, alreadyExisted };
  } finally {
    if (hasCanonicalLayout(workdirsRoot, stagingDir) &&
        sameFile(stagingIdentity, fs.lstatSync(stagingDir, { bigint: true, throwIfNoEntry: false })) &&
        findFrozenLegacyAncestor(stagingDir) === undefined) {
      removeBlobSnapshot(stagingDir);
    }
  }
}

export function storeSourceBlobBatch(
  workdirsRoot: string,
  files: readonly { readonly srcPath: string; readonly relPath: string }[],
  config: WpkgConfig | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly sourceTree: TreeEntry[]; readonly newBlobCount: number; readonly onlineMirrors: readonly OnlineHddMirror[] } {
  const cacheRoot = getBlobStoreRoot(workdirsRoot);
  assertCacheWritePaths(workdirsRoot, [cacheRoot]);
  let stagingDir: string | undefined;
  let srcFilePath = cacheRoot;
  try {
    // Plan every content address with read-only I/O before creating any scratch files.
    const cachePaths = new Map<Sha256Prefixed, string>();
    const plan = files.map(({ srcPath, relPath }) => {
      srcFilePath = srcPath;
      const { sha256, size } = hashFileBytes(srcPath);
      const entry: TreeEntry = { path: relPath, sha256, size };
      const blobPath = cachePaths.has(sha256) ? undefined : getBlobPath(workdirsRoot, sha256);
      if (blobPath !== undefined) {
        cachePaths.set(sha256, blobPath);
      }
      return { srcPath, entry, blobPath };
    });

    // Even a .keep probe can block on the RustFS mount; discover only HDDs for ingest.
    const onlineMirrors = config === undefined ? [] : [...discoverHddMirrorCandidates(config, env, workdirsRoot)].filter(isOnlineHddMirror);
    assertCacheWritePaths(workdirsRoot, [...cachePaths.values()]);
    assertMirrorWritePaths(workdirsRoot, cachePaths.keys(), onlineMirrors);
    const scratchRoot = fs.realpathSync(os.tmpdir());
    assertNotFrozenLegacy([scratchRoot], workdirsRoot);
    stagingDir = fs.mkdtempSync(path.join(scratchRoot, "wpkg-ingest-"));

    // Verify the whole batch before publishing even one blob. The addresses must
    // come from the plan, never from bytes captured after the Freeze checks.
    for (const [index, { srcPath, entry, blobPath }] of plan.entries()) {
      srcFilePath = srcPath;
      const snapshot = path.join(stagingDir, String(index));
      let matchesPlan = false;
      try {
        fs.copyFileSync(srcPath, snapshot, fs.constants.COPYFILE_EXCL);
        const { sha256, size } = hashFileBytes(snapshot);
        matchesPlan = sha256 === entry.sha256 && size === entry.size;
      } catch (err) {
        if (!isErrnoException(err) || (err.code !== "ENOENT" && err.code !== "ENOTDIR" && err.code !== "EISDIR")) {
          throw err;
        }
        // The input disappeared or is no longer a regular file.
      }
      if (!matchesPlan) {
        throw new WpkgError(
          EXIT_PRECONDITION,
          "SOURCE_CHANGED",
          `Source file "${srcPath}" changed after planning. Finish writing the inputs and retry ingest.`,
          { fromPath: srcPath },
        );
      }
      if (blobPath === undefined) {
        unlinkReadOnlySafe(snapshot);
      }
    }
    let newBlobCount = 0;
    for (const [index, { srcPath, entry, blobPath }] of plan.entries()) {
      if (blobPath === undefined) continue;
      srcFilePath = srcPath;
      const stored = publishBlobSnapshot(workdirsRoot, path.join(stagingDir, String(index)), blobPath, entry);
      if (!stored.alreadyExisted) {
        newBlobCount += 1;
      }
    }
    return { sourceTree: plan.map(({ entry }) => entry), newBlobCount, onlineMirrors };
  } catch (err) {
    if (err instanceof WpkgError) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "BLOB_STORE_ERROR",
      `Failed to store Source blob from ${srcFilePath}: ${reason}`,
      { blobPath: cacheRoot, srcFilePath },
    );
  } finally {
    if (stagingDir !== undefined) {
      for (const file of fs.readdirSync(stagingDir)) {
        unlinkReadOnlySafe(path.join(stagingDir, file));
      }
      fs.rmdirSync(stagingDir);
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
        fs.copyFileSync(blobPath, destPath, fs.constants.COPYFILE_EXCL);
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

function getCandidateMountRoots(
  env: Readonly<Record<string, string | undefined>>,
  rustFsRoots: readonly string[],
): SystemVolumeMount[] {
  const configuredScanDirs = env.WPKG_MIRROR_SCAN_DIRS;
  const roots = configuredScanDirs === undefined ? undefined : splitScanDirsEnv(configuredScanDirs);
  if (roots?.length === 0) {
    return [];
  }
  // Reject an overlapping OS volume by path alone, before querying it or reading its marker.
  const disjointFromRustFs = (mountRoot: string) => !rustFsRoots.some((root) =>
    pathContains(root, mountRoot) ||
    pathContains(path.join(mountRoot, "wpkg-blobs"), root) ||
    pathContains(path.join(mountRoot, "sha256"), root));
  try {
    if (process.platform === "darwin") {
      const macRoots = roots ?? fs.readdirSync("/Volumes").map((name) => path.join("/Volumes", name));
      return discoverSystemVolumes(macRoots.filter(disjointFromRustFs));
    }
    const mounts = discoverSystemVolumes();
    return mounts.filter(({ mountRoot }) => disjointFromRustFs(mountRoot) &&
      (roots === undefined || roots.some((root) => path.relative(mountRoot, root) === "")));
  } catch {
    return [];
  }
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
  mounts: readonly SystemVolumeMount[],
): MirrorDescriptor {
  const targetUuid = configured.mirror_uuid.trim().toLowerCase();
  for (const mount of mounts) {
    const osVolumeUuid = mount.volume?.id.trim().toLowerCase();
    if (osVolumeUuid !== targetUuid) {
      continue;
    }
    const markerPath = path.join(mount.mountRoot, ".wpkg-mirror.json");
    try {
      if (!fs.lstatSync(markerPath).isFile()) {
        continue;
      }
      const markerResult = MirrorMarkerSchema.safeParse(JSON.parse(fs.readFileSync(markerPath, "utf8")));
      if (!markerResult.success || markerResult.data.mirror_uuid.trim().toLowerCase() !== targetUuid) {
        continue;
      }
      const mirrorRoot = resolveHddMirrorRoot(mount.mountRoot);
      const realMount = fs.realpathSync(mount.mountRoot);
      const realMirror = fs.realpathSync(mirrorRoot);
      if (!pathContains(realMount, realMirror) || fs.statSync(realMount).dev !== fs.statSync(realMirror).dev) {
        continue;
      }
      return {
        kind: "hdd",
        id: configured.mirror_uuid,
        label: configured.label ?? markerResult.data.label ?? configured.mirror_uuid,
        online: true,
        mountRoot: mount.mountRoot,
        mirrorRoot,
        osVolumeUuid,
      };
    } catch {
      // Unreadable marker or a mount disappearing during discovery is offline.
    }
  }
  return {
    kind: "hdd",
    id: configured.mirror_uuid,
    label: configured.label ?? configured.mirror_uuid,
    online: false,
  };
}

function canonicalLocation(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch (err) {
    const parent = path.dirname(filePath);
    if (!isErrnoException(err) || err.code !== "ENOENT" || parent === filePath ||
        fs.lstatSync(filePath, { throwIfNoEntry: false }) !== undefined) {
      throw err;
    }
    return path.join(canonicalLocation(parent), path.basename(filePath));
  }
}

function hasCanonicalLayout(root: string, candidate: string): boolean {
  const relative = relativeWithin(root, candidate);
  if (relative === undefined) {
    return false;
  }
  try {
    const expected = path.join(canonicalLocation(root), relative);
    return path.relative(expected, canonicalLocation(candidate)) === "";
  } catch {
    return false;
  }
}

function sameFile(a: fs.BigIntStats, b: fs.BigIntStats | undefined): boolean {
  return b !== undefined && a.dev === b.dev && (a.ino === 0n || b.ino === 0n || a.ino === b.ino);
}

function isIndependentMirrorRoot(cacheRoot: string, mirrorRoot: string): boolean {
  try {
    const local = canonicalLocation(cacheRoot);
    const mirror = canonicalLocation(mirrorRoot);
    if (pathContains(local, mirror) || pathContains(mirror, local)) {
      return false;
    }
    const mirrorStat = fs.statSync(mirror, { bigint: true, throwIfNoEntry: false });
    return mirrorStat === undefined || (mirrorStat.isDirectory() &&
      !sameFile(mirrorStat, fs.statSync(local, { bigint: true, throwIfNoEntry: false })));
  } catch {
    return false;
  }
}

function rustFsContentRoot(config: WpkgConfig): string {
  const root = config.mirrors?.rustfsRoot ?? path.join(os.homedir(), "rustfs-mounted", "wpkg-blobs");
  return path.resolve(expandHomePath(root));
}

export function discoverMirrors(
  config: WpkgConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
  workdirsRoot = path.resolve(expandHomePath(config.defaultRoot)),
): MirrorDescriptor[] {
  return [...discoverMirrorCandidates(config, env, workdirsRoot)];
}

/** Discover mirrors in legacy priority order, without probing a later mirror early. */
export function* discoverMirrorCandidates(
  config: WpkgConfig,
  env: Readonly<Record<string, string | undefined>>,
  workdirsRoot: string,
): Generator<MirrorDescriptor> {
  if (config.mirrors === undefined) return;

  // Priority 1: rustfs mount gated by .keep sentinel
  const rustfsRoot = rustFsContentRoot(config);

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

  yield {
    kind: "rustfs",
    id: "rustfs",
    label: "rustfs",
    online: rustfsOnline && isIndependentMirrorRoot(getBlobStoreRoot(workdirsRoot), rustfsRoot),
    mirrorRoot: rustfsRoot,
    keepPath,
  };

  yield* discoverHddMirrorCandidates(config, env, workdirsRoot);
}

/** HDD admission is independent of the RustFS mount and its availability. */
function* discoverHddMirrorCandidates(
  config: WpkgConfig,
  env: Readonly<Record<string, string | undefined>>,
  workdirsRoot: string,
): Generator<MirrorDescriptor> {
  const hdds = config.mirrors?.removableHdds ?? [];
  if (hdds.length > 0) {
    const rustFsRoots = [rustFsContentRoot(config)];
    const bindingRoot = config.blobRemote?.mountBinding?.root;
    const absoluteRoot = bindingRoot === undefined ? undefined : absoluteBindingPath(bindingRoot);
    if (absoluteRoot !== undefined) rustFsRoots.push(absoluteRoot);
    const candidateMounts = getCandidateMountRoots(env, rustFsRoots);
    for (const hdd of hdds) {
      const mirror = matchConfiguredHdd(hdd, candidateMounts);
      yield mirror.mirrorRoot !== undefined && !isIndependentMirrorRoot(getBlobStoreRoot(workdirsRoot), mirror.mirrorRoot)
        ? { ...mirror, online: false }
        : mirror;
    }
  }
}

function isOnlineHddMirror(mirror: MirrorDescriptor): mirror is OnlineHddMirror {
  return mirror.kind === "hdd" && mirror.online && mirror.mirrorRoot !== undefined && mirror.mountRoot !== undefined;
}

function inspectMirrorBlob(
  workdirsRoot: string,
  mirror: MirrorDescriptor,
  expectedSha256: Sha256Prefixed,
  expectedSize: number,
  otherLocalPaths: readonly string[] = [],
): "missing" | "verified" | "corrupt" {
  if (!mirror.online || mirror.mirrorRoot === undefined) {
    return "missing";
  }
  try {
    const mirrorRoot = canonicalLocation(mirror.mirrorRoot);
    const mirrorBlobPath = canonicalLocation(getMirrorBlobPath(mirror.mirrorRoot, expectedSha256));
    const localBlobPath = getBlobPath(workdirsRoot, expectedSha256);
    if (!pathContains(mirrorRoot, mirrorBlobPath) ||
        pathContains(canonicalLocation(getBlobStoreRoot(workdirsRoot)), mirrorBlobPath) ||
        path.relative(canonicalLocation(localBlobPath), mirrorBlobPath) === "") {
      return "corrupt";
    }
    const stat = fs.statSync(mirrorBlobPath, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) {
      return "missing";
    }
    if (!stat.isFile() || stat.size !== BigInt(expectedSize) ||
        sameFile(stat, fs.statSync(localBlobPath, { bigint: true, throwIfNoEntry: false })) ||
        otherLocalPaths.some((file) => sameFile(stat, fs.statSync(file, { bigint: true, throwIfNoEntry: false }))) ||
        (mirror.mountRoot !== undefined && stat.dev !== fs.statSync(mirror.mountRoot, { bigint: true }).dev)) {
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

function assertMirrorWritePaths(
  workdirsRoot: string,
  digests: Iterable<Sha256Prefixed>,
  mirrors: readonly OnlineHddMirror[],
): void {
  const targets: string[] = [];
  for (const digest of digests) {
    for (const mirror of mirrors) {
      targets.push(getMirrorBlobPath(mirror.mirrorRoot, digest));
    }
  }
  assertNotFrozenLegacy(targets, workdirsRoot);
}

function copyLocalBlobToMirror(
  workdirsRoot: string,
  mirror: OnlineHddMirror,
  sha256: Sha256Prefixed,
  size: number,
): "copied" | "skipped" {
  const destPath = getMirrorBlobPath(mirror.mirrorRoot, sha256);
  const state = inspectMirrorBlob(workdirsRoot, mirror, sha256, size);
  if (state === "verified") {
    return "skipped";
  }
  if (state === "corrupt") {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CORRUPT_MIRROR_BLOB",
      `Mirror "${mirror.label}" lacks an independent, intact copy at ${destPath} (expected ${sha256}, size ${size}).`,
      { mirrorId: mirror.id, destPath, expectedSha256: sha256, expectedSize: size },
    );
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp-${crypto.randomUUID()}`;
  let ownsStagingFile = false;
  try {
    fs.copyFileSync(getBlobPath(workdirsRoot, sha256), tmpPath, fs.constants.COPYFILE_EXCL);
    ownsStagingFile = true;
    const actual = hashFileBytes(tmpPath);
    if (actual.size !== size || actual.sha256 !== sha256) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "MIRROR_WRITE_ERROR",
        `Staged copy for "${mirror.label}" failed verification (expected ${sha256}, size ${size}; found ${actual.sha256}, size ${actual.size}).`,
        { mirrorId: mirror.id, destPath, sha256 },
      );
    }
    fs.renameSync(tmpPath, destPath);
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
    if (ownsStagingFile && fs.existsSync(tmpPath)) {
      unlinkReadOnlySafe(tmpPath);
    }
  }
}

export function syncManifestBlobsToMirrors(
  workdirsRoot: string,
  outputs: readonly TreeEntry[],
  onlineMirrors: readonly OnlineHddMirror[],
): MirrorSyncSummary {
  if (onlineMirrors.length === 0) {
    return {
      onlineMirrorCount: 0,
      onlineMirrors: [],
      copiedCount: 0,
      skippedCount: 0,
      bytesCopied: 0,
      advisories: [
        "No independent removable HDD mirror is online; blobs stored locally only. Run `wpkg blob push` when an HDD mirror is connected.",
        RUSTFS_READ_ONLY,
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
    for (const mirror of onlineMirrors) {
      const action = copyLocalBlobToMirror(workdirsRoot, mirror, entry.sha256, entry.size);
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
  readonly mtimeMs: number;
}

export interface SourcePackageRecord {
  readonly caseDir: string;
  readonly pkgDir: string;
  readonly dirName: string;
  readonly manifest: PackageManifest;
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

export function resolveWorkdirsRoot(config: WpkgConfig, cwd: string): string {
  const caseAncestor = findCaseAncestor(cwd);
  if (caseAncestor !== undefined) {
    return path.resolve(caseAncestor, "..", "..");
  }
  return path.resolve(expandHomePath(config.defaultRoot));
}

export function scanLocalBlobs(workdirsRoot: string): LocalBlobEntry[] {
  const cacheRoot = getBlobStoreRoot(workdirsRoot);
  if (!fs.lstatSync(cacheRoot, { throwIfNoEntry: false })?.isDirectory()) return [];
  const sha256Dir = path.join(cacheRoot, "sha256");
  if (!fs.lstatSync(sha256Dir, { throwIfNoEntry: false })?.isDirectory()) {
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
        if (!fileEntry.isFile() || !/^[0-9a-f]{64}$/.test(fileEntry.name) ||
            !fileEntry.name.startsWith(aaDir.name + bbDir.name)) {
          continue;
        }
        const blobPath = path.join(bbPath, fileEntry.name);
        const stat = fs.lstatSync(blobPath, { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        const hex = fileEntry.name;
        const sha256: Sha256Prefixed = `sha256:${hex}`;
        blobs.push({
          hex,
          sha256,
          blobPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }
  blobs.sort((a, b) => a.hex.localeCompare(b.hex));
  return blobs;
}

export function blobCacheWatermarks(config: WpkgConfig) {
  const highWaterBytes = config.blobCache?.budgetBytes ?? DEFAULT_BLOB_CACHE_BUDGET_BYTES;
  return { highWaterBytes, lowWaterBytes: config.blobCache?.lowWaterBytes ?? Math.floor(highWaterBytes / 2) };
}

/** Measure local metadata for the estimate only on a high-water growth event. */
export function takeBlobCacheGrowthAdvisories(loadConfig: () => WpkgConfig): string[] {
  const growth = flushBlobCacheChanges(scanLocalBlobs);
  if (growth.length === 0) return [];
  let config: WpkgConfig;
  try {
    config = loadConfig();
  } catch {
    return ["Source Blob Cache grew; its local watermark config could not be reloaded. Use wpkg blob status to inspect usage."];
  }
  const { highWaterBytes, lowWaterBytes } = blobCacheWatermarks(config);
  const advisories: string[] = [];
  for (const { root, bytes } of growth) {
    if (bytes < highWaterBytes) continue;
    const summary = `Source Blob Cache high-water reached at ${root}: ${bytes} bytes (high ${highWaterBytes}, target ${lowWaterBytes}).`;
    try {
      const estimate = estimateBlobWatermark({ config, cwd: root }, root, scanLocalBlobs(root),
        indexSourceHardlinks(listCasesInRoot(root)), lowWaterBytes);
      advisories.push(`${summary} ${estimate.protectedBytes} protected bytes, up to ${estimate.potentialReclaimBytes} bytes reclaimable, ` +
        `up to ${estimate.potentialReadbackBytes} remote bytes to verify. Use wpkg blob prune --confirm to authorize one background round.`,
        ...estimate.advisories);
    } catch (error) {
      advisories.push(`${summary} Cannot estimate safe reclamation: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }
  return advisories;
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

function isBlobVerifiedOnAnyMirror(
  workdirsRoot: string,
  sha256: Sha256Prefixed,
  size: number,
  onlineMirrors: readonly MirrorDescriptor[],
  otherLocalPaths?: readonly string[],
): MirrorDescriptor | undefined {
  for (const mirror of onlineMirrors) {
    if (inspectMirrorBlob(workdirsRoot, mirror, sha256, size, otherLocalPaths) === "verified") {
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
  assertNotFrozenLegacy([cwdCandidate], cwd);

  let resolved = cwdCandidate;
  if (!fs.existsSync(resolved)) {
    resolved = path.resolve(defaultRoot, target);
    assertNotFrozenLegacy([resolved], cwd);
    if (!fs.existsSync(resolved)) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "TARGET_NOT_FOUND",
        `Push target "${target}" does not exist as a path or project under ${defaultRoot}.`,
        { target, defaultRoot },
      );
    }
  }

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
      caseDirs: listProjectCases(resolved),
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
}): BlobPushResult & { readonly advisories: readonly string[] } {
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

  const mirrors = [...discoverHddMirrorCandidates(options.config, env, workdirsRoot)];
  const onlineMirrors = mirrors.filter(isOnlineHddMirror);
  if (onlineMirrors.length === 0) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "MIRROR_OFFLINE",
      `No independent removable HDD mirror is online. Connect a configured HDD mirror and retry. ${RUSTFS_READ_ONLY}`,
      { mirrors },
    );
  }

  const items: Pick<TreeEntry, "sha256" | "size">[] = [];
  if (scope === "global") {
    for (const local of scanLocalBlobs(workdirsRoot)) {
      items.push(local);
    }
  } else {
    const seen = new Set<string>();
    for (const caseDir of targetCases) {
      assertNotFrozenLegacy([path.join(caseDir, "store")], options.cwd);
      for (const pkg of listCaseSourcePackages(caseDir)) {
        assertNotFrozenLegacy([pkg.pkgDir], options.cwd);
        for (const out of pkg.manifest.outputs) {
          if (seen.has(out.sha256)) {
            continue;
          }
          seen.add(out.sha256);
          const localPath = getBlobPath(workdirsRoot, out.sha256);
          if (!fs.existsSync(localPath)) {
            const onMirror = isBlobVerifiedOnAnyMirror(workdirsRoot, out.sha256, out.size, onlineMirrors);
            if (onMirror !== undefined) {
              continue;
            }
            throw new WpkgError(
              EXIT_PRECONDITION,
              "BLOB_NOT_LOCAL",
              `Blob ${out.sha256} for ${pkg.dirName} (${out.path}) is neither in local .wpkg-blobs nor on an online removable HDD mirror. Pull it before pushing.`,
              { pkgId: pkg.manifest.pkg_id, sha256: out.sha256 },
            );
          }
          items.push(out);
        }
      }
    }
  }

  assertMirrorWritePaths(workdirsRoot, items.map((item) => item.sha256), onlineMirrors);

  let copiedBlobs = 0;
  let skippedBlobs = 0;
  let bytesCopied = 0;

  for (const item of items) {
    for (const mirror of onlineMirrors) {
      const action = copyLocalBlobToMirror(workdirsRoot, mirror, item.sha256, item.size);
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
    advisories: [RUSTFS_READ_ONLY],
  };
}

export function getBlobStatus(options: {
  readonly config: WpkgConfig;
  readonly cwd: string;
}): z.input<typeof BlobStatusResultSchema> {
  const workdirsRoot = resolveWorkdirsRoot(options.config, options.cwd);
  const work = listBlobWork(workdirsRoot);
  const watermarks = blobCacheWatermarks(options.config);
  const budgetBytes = watermarks.highWaterBytes;
  const localBlobs = scanLocalBlobs(workdirsRoot);
  const localBytes = localBlobs.reduce((sum, item) => sum + item.size, 0);

  // Configuration is local; even existence or UUID checks of mounted mirrors can block.
  const mirrors: z.input<typeof BlobStatusResultSchema>["mirrors"] = [];
  const binding = options.config.blobRemote?.mountBinding;
  const configured = options.config.mirrors;
  if (configured !== undefined || binding !== undefined) {
    mirrors.push({
      kind: "rustfs", id: "rustfs", label: "rustfs", online: null,
      mirrorRoot: binding?.root ?? rustFsContentRoot(options.config),
      ...(configured?.rustfsKeepPath === undefined ? {} : { keepPath: configured.rustfsKeepPath }),
    });
  }
  for (const hdd of configured?.removableHdds ?? []) {
    mirrors.push({ kind: "hdd", id: hdd.mirror_uuid, label: hdd.label ?? hdd.mirror_uuid, online: null });
  }

  const dehydratedPackages: z.input<typeof BlobStatusResultSchema>["dehydratedPackages"] = [];
  let dehydratedFileCount = 0;
  const estimateRefs = localBytes >= budgetBytes ? new Map<Sha256Prefixed, SourceHardlinkRef[]>() : undefined;
  for (const caseDir of listCasesInRoot(workdirsRoot)) {
    for (const pkg of listCaseSourcePackages(caseDir)) {
      if (estimateRefs !== undefined) addSourceHardlinks(estimateRefs, caseDir, pkg);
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
    onlineMirrorCount: null,
    unsyncedBlobCount: null,
    dehydratedPackageCount: dehydratedPackages.length,
    dehydratedFileCount,
    dehydratedPackages,
    mirrors,
    observedAt: new Date().toISOString(),
    watermark: {
      ...watermarks,
      reached: localBytes >= budgetBytes,
      estimate: estimateRefs === undefined ? null : estimateBlobWatermark(
        options, workdirsRoot, localBlobs, estimateRefs, watermarks.lowWaterBytes,
      ),
    },
    work,
  };
}

export interface BlobPruneResult {
  readonly status: "within-budget" | "below-high-water" | "pruned" | "partial";
  readonly workdirsRoot: string;
  readonly caseDir?: string;
  readonly budgetBytes: number;
  readonly initialBytes: number;
  readonly remainingBytes: number;
  readonly overBudgetBytes: number;
  readonly evictedBlobs: number;
  readonly evictedBytes: number;
  readonly unlinkedHardlinks: number;
  readonly blockedUnmirroredCount: number;
  readonly protectedBlobCount: number;
  readonly protectedBytes: number;
  readonly activeBlobCount: number;
  readonly activeBytes: number;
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
  readonly size: number;
}

function indexSourceHardlinks(caseDirs: readonly string[]): Map<Sha256Prefixed, SourceHardlinkRef[]> {
  const map = new Map<Sha256Prefixed, SourceHardlinkRef[]>();
  for (const caseDir of caseDirs) {
    for (const pkg of listCaseSourcePackages(caseDir)) {
      addSourceHardlinks(map, caseDir, pkg);
    }
  }
  return map;
}

function addSourceHardlinks(map: Map<Sha256Prefixed, SourceHardlinkRef[]>, caseDir: string, pkg: SourcePackageRecord): void {
  for (const out of pkg.manifest.outputs) {
    const ref = { caseDir, pkgDir: pkg.pkgDir, outFilePath: path.join(pkg.pkgDir, "out", out.path), size: out.size };
    const list = map.get(out.sha256);
    if (list === undefined) map.set(out.sha256, [ref]);
    else list.push(ref);
  }
}

function matchesBlob(filePath: string, expected: Pick<TreeEntry, "sha256" | "size">): boolean {
  const actual = hashFileBytes(filePath);
  return actual.size === expected.size && actual.sha256 === expected.sha256;
}

function absoluteBindingPath(input: string): string | undefined {
  if (input.includes("\0") || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(input)) return undefined;
  const expanded = expandHomePath(input);
  if (!path.isAbsolute(expanded) || (process.platform === "win32" && path.parse(expanded).root.length === 1)) {
    return undefined;
  }
  return path.resolve(expanded);
}

/** Check the declared mapping lexically. The mount may block or be entirely offline. */
export function bindRustFsPruneTarget(config: WpkgConfig, workdirsRoot: string) {
  const remote = config.blobRemote;
  const binding = remote?.mountBinding;
  if (remote === undefined || binding === undefined) {
    return { reason: "A RustFS VFS mount hit does not prove an independent copy; no direct mount binding is configured." } as const;
  }
  const mountRoot = absoluteBindingPath(binding.root);
  const contentRoot = config.mirrors?.rustfsRoot === undefined ? undefined : absoluteBindingPath(config.mirrors.rustfsRoot);
  const relative = mountRoot === undefined || contentRoot === undefined ? undefined : relativeWithin(mountRoot, contentRoot);
  if (relative === undefined || contentRoot === undefined) {
    return { reason: "RustFS mount binding cannot resolve mirrors.rustfsRoot under its declared absolute mount root." } as const;
  }
  const cacheRoot = getBlobStoreRoot(workdirsRoot);
  if (pathContains(contentRoot, cacheRoot) || pathContains(cacheRoot, contentRoot)) {
    return { reason: "RustFS mount binding overlaps the local Source Blob Cache." } as const;
  }
  const relativeKey = relative.split(path.sep).join("/");
  const prefix = [binding.prefix, relativeKey].filter(Boolean).join("/");
  const managed = remote.stores[remote.managedStore];
  if (managed === undefined || binding.bucket !== managed.bucket || prefix !== (managed.prefix ?? "")) {
    return { reason: "RustFS mount binding conflicts with the managed store bucket or prefix." } as const;
  }
  return { remote } as const;
}

/** HEAD classifies the exact key; only this attempt's full direct GET can prove its bytes. */
async function confirmRustFsPruneTarget(
  remote: NonNullable<WpkgConfig["blobRemote"]>,
  env: Readonly<Record<string, string | undefined>>,
  blob: LocalBlobEntry,
) {
  const location = managedBlobLocation(remote, blob);
  await requestRustFsObject(remote, env, location, "HEAD");
  await readBlobCandidates(blob, [rustFsCandidate(remote, env, location)]);
}

interface BlobPruneOptions {
  readonly config: WpkgConfig;
  readonly cwd: string;
  readonly budget?: string;
  readonly caseOption?: string;
}

interface BlobTally {
  count: number;
  bytes: number;
}

function protectionCounts(slotProtected: BlobTally, activeProtected: BlobTally) {
  return {
    protectedBlobCount: slotProtected.count, protectedBytes: slotProtected.bytes,
    activeBlobCount: activeProtected.count, activeBytes: activeProtected.bytes,
  };
}

interface BlobPruneScope {
  readonly workdirsRoot: string;
  readonly scopedCaseDir: string | undefined;
  readonly budgetBytes: number;
  readonly initialBytes: number;
  readonly slotProtected: BlobTally;
  readonly activeProtected: BlobTally;
  readonly active: ActiveBlobUses;
  readonly candidateBlobs: readonly LocalBlobEntry[];
  readonly protection: CurrentSlotBlobProtection;
  readonly refsBySha: ReadonlyMap<Sha256Prefixed, SourceHardlinkRef[]>;
  readonly isInPruneScope: (ref: SourceHardlinkRef) => boolean;
}

// A local snapshot must not follow a link to another disk, particularly a VFS.
// Missing paths and unsafe paths have different consequences for materialization.
function localPruneStat(root: string, filename: string): fs.BigIntStats | undefined | null {
  const relative = relativeWithin(root, filename);
  if (relative === undefined) return null;
  const parts = relative.split(path.sep);
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!);
    const stat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    if (stat.isSymbolicLink()) return null;
    if (i === parts.length - 1) return stat;
    if (!stat.isDirectory()) return null;
  }
}

function readPruneScope(options: BlobPruneOptions, observed?: {
  readonly root: string;
  readonly blobs: readonly LocalBlobEntry[];
  readonly refs: Map<Sha256Prefixed, SourceHardlinkRef[]>;
}): BlobPruneScope {
  const budgetBytes =
    options.budget !== undefined
      ? parseByteSize(options.budget)
      : (options.config.blobCache?.budgetBytes ?? DEFAULT_BLOB_CACHE_BUDGET_BYTES);

  const scopedCaseDir =
    options.caseOption !== undefined ? fs.realpathSync(resolveCaseDir(options.caseOption, options.cwd)) : undefined;
  const workdirsRoot =
    scopedCaseDir !== undefined
      ? path.resolve(scopedCaseDir, "..", "..")
      : observed?.root ?? resolveWorkdirsRoot(options.config, options.cwd);

  const cacheIndex = path.join(getBlobStoreRoot(workdirsRoot), "sha256");
  const indexStat = localPruneStat(workdirsRoot, cacheIndex);
  if (indexStat === null || (indexStat !== undefined && !indexStat.isDirectory())) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CORRUPT_BLOB",
      `Refused to prune a linked cache index at ${cacheIndex}.`,
      { blobPath: cacheIndex },
    );
  }
  assertNotFrozenLegacy([cacheIndex], options.cwd);
  const allLocalBlobs = observed?.blobs ?? scanLocalBlobs(workdirsRoot);
  const protection = readCurrentSlotBlobProtection(workdirsRoot);
  const active = readActiveBlobUses(workdirsRoot);
  let refsBySha: Map<Sha256Prefixed, SourceHardlinkRef[]>;
  try {
    // If protection is already blocked, only read enough to count this scope.
    refsBySha = observed?.refs ?? indexSourceHardlinks(protection.state === "known"
      ? listCasesInRoot(workdirsRoot)
      : scopedCaseDir === undefined ? [] : [scopedCaseDir]);
  } catch (error) {
    if (protection.state === "known") throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "PRUNE_SLOT_PROTECTION_UNPROVEN",
      `Current Slot protection could not be established: ${protection.reason} No files removed; the Case budget shortfall could not be calculated: ${reason}`,
      { workdirsRoot, caseDir: scopedCaseDir, budgetBytes, slotProtectionReason: protection.reason });
  }
  const isInPruneScope = (ref: SourceHardlinkRef): boolean =>
    scopedCaseDir === undefined || path.relative(ref.caseDir, scopedCaseDir) === "";

  const candidateBlobs =
    scopedCaseDir !== undefined
      ? allLocalBlobs.filter((b) =>
          (refsBySha.get(b.sha256) ?? []).some(
            (ref) => isInPruneScope(ref) && localPruneStat(ref.caseDir, ref.outFilePath) !== undefined,
          ),
        )
      : allLocalBlobs;

  const initialBytes = candidateBlobs.reduce((sum, b) => sum + b.size, 0);
  const slotProtected: BlobTally = { count: 0, bytes: 0 };
  if (protection.state === "known") {
    for (const blob of candidateBlobs) {
      if (protection.protectedDigests.has(blob.sha256)) {
        slotProtected.count++;
        slotProtected.bytes += blob.size;
      }
    }
  }
  const activeProtected: BlobTally = { count: 0, bytes: 0 };
  if (active.state === "known") {
    for (const blob of candidateBlobs) {
      if (active.digests.has(blob.sha256)) {
        activeProtected.count++;
        activeProtected.bytes += blob.size;
      }
    }
  }
  return { workdirsRoot, budgetBytes, scopedCaseDir, candidateBlobs, initialBytes, protection,
    refsBySha, isInPruneScope, active, slotProtected, activeProtected };
}

function localPruneCandidates(scope: BlobPruneScope, metadataOnly = false) {
  const eligible: LocalBlobEntry[] = [];
  const scopedDehydrateOnly: LocalBlobEntry[] = [];
  let retainedSharedCount = 0;
  let retainedDriftedCount = 0;
  let retainedBackfillCount = 0;
  let totalProtectedBytes = 0;
  let pendingBytes = 0;
  let pending: ReadonlySet<Sha256Prefixed>;
  try {
    pending = readBlobWorkProtectedDigests(scope.workdirsRoot);
  } catch (error) {
    const queueProtectionError = error instanceof Error ? error.message : String(error);
    return { eligible, scopedDehydrateOnly, retainedSharedCount, retainedDriftedCount, retainedBackfillCount, pendingBytes, totalProtectedBytes, queueProtectionError };
  }
  if (scope.protection.state === "known" && scope.active.state === "known") {
    for (const blob of scope.candidateBlobs) {
      if (pending.has(blob.sha256)) {
        retainedBackfillCount++;
        pendingBytes += blob.size;
        totalProtectedBytes += blob.size;
        continue;
      }
      if (scope.protection.protectedDigests.has(blob.sha256) || scope.active.digests.has(blob.sha256)) {
        totalProtectedBytes += blob.size;
        continue;
      }
      const cacheStat = localPruneStat(scope.workdirsRoot, blob.blobPath);
      if (cacheStat === undefined) continue;
      if (!cacheStat?.isFile() || cacheStat.size !== BigInt(blob.size) ||
          (!metadataOnly && (cacheStat.mode & 0o222n) !== 0n && !matchesBlob(blob.blobPath, blob))) {
        retainedDriftedCount++;
        continue;
      }
      let localHardlinks = 0n;
      let shared = false;
      let drifted = false;
      for (const ref of scope.refsBySha.get(blob.sha256) ?? []) {
        const stat = localPruneStat(ref.caseDir, ref.outFilePath);
        if (!scope.isInPruneScope(ref)) {
          shared ||= stat !== undefined;
        } else if (ref.size !== blob.size || stat === null ||
            (stat !== undefined && (!stat.isFile() || stat.size !== cacheStat.size))) {
          drifted = true;
          break;
        } else if (stat !== undefined) {
          if (cacheStat.ino !== 0n && stat.dev === cacheStat.dev && stat.ino === cacheStat.ino) {
            localHardlinks++;
          } else if (!metadataOnly && !matchesBlob(ref.outFilePath, blob)) {
            drifted = true;
            break;
          }
        }
      }
      if (drifted) {
        retainedDriftedCount++;
      } else if (shared) {
        // Preserve explicit Case dehydration, but these bytes cannot be reclaimed
        // within that scope and must not affect the rank of reclaimable digests.
        scopedDehydrateOnly.push(blob);
      } else if (cacheStat.ino !== 0n && cacheStat.nlink > localHardlinks + 1n) {
        retainedSharedCount++;
      } else {
        eligible.push(blob);
      }
    }
  }
  return { eligible, scopedDehydrateOnly, retainedSharedCount, retainedDriftedCount, retainedBackfillCount, pendingBytes, totalProtectedBytes };
}

function estimateBlobWatermark(options: BlobPruneOptions, root: string, blobs: readonly LocalBlobEntry[],
  refs: Map<Sha256Prefixed, SourceHardlinkRef[]>, lowWaterBytes: number) {
  const scope = readPruneScope({ ...options, budget: `${lowWaterBytes}B` }, { root, blobs, refs });
  const selection = localPruneCandidates(scope, true);
  const { eligible, totalProtectedBytes, queueProtectionError } = selection;
  const advisory = scope.protection.state === "unknown" ? scope.protection.reason
    : scope.active.state === "unknown" ? scope.active.reason : queueProtectionError;
  const direct = !("reason" in bindRustFsPruneTarget(options.config, root));
  const hdd = (options.config.mirrors?.removableHdds?.length ?? 0) > 0;
  const eligibleBytes = eligible.reduce((sum, blob) => sum + blob.size, 0);
  let potentialReclaimBytes = 0;
  if (direct || hdd) {
    const { ranked } = rankBlobsByUse(root, eligible, Date.now());
    for (const { blob } of ranked) {
      if (scope.initialBytes - potentialReclaimBytes <= lowWaterBytes) break;
      potentialReclaimBytes += blob.size;
    }
  }
  return {
    protectedBytes: advisory === undefined ? totalProtectedBytes : scope.initialBytes,
    potentialReclaimBytes,
    potentialReadbackBytes: direct ? eligibleBytes : 0,
    advisories: [
      "Local estimate only; file contents and independent mirrors were not verified.",
      ...(advisory === undefined ? [] : [advisory]),
    ],
  };
}

/** Estimate reclaimable local bytes only; independent-copy proof is always deferred to execution. */
export function planBlobPrune(options: BlobPruneOptions): BlobPrunePlan {
  const scope = readPruneScope(options);
  const candidates = localPruneCandidates(scope);
  const now = Date.now();
  const { history, ranked } = rankBlobsByUse(scope.workdirsRoot, candidates.eligible, now);
  const overBudgetBytes = Math.max(0, scope.initialBytes - scope.budgetBytes);
  let candidateBytes = 0;
  let potentialReclaimBytes = 0;
  const advisories: string[] = [];
  if (scope.protection.state === "unknown") {
    advisories.push(`Current Slot protection could not be established: ${scope.protection.reason}`);
  }
  if (scope.active.state === "unknown") advisories.push(`Active Source use could not be established: ${scope.active.reason}`);
  if (candidates.queueProtectionError !== undefined) advisories.push(`Backfill protection could not be established: ${candidates.queueProtectionError}`);
  if (history === "unavailable") advisories.push("Local usage history unavailable; using cache file modification times.");
  const sharedCount = candidates.retainedSharedCount + candidates.scopedDehydrateOnly.length;
  if (sharedCount > 0) advisories.push(`Excluded ${sharedCount} shared cache blob(s) that this scope cannot reclaim.`);
  if (candidates.retainedDriftedCount > 0) {
    advisories.push(`Excluded ${candidates.retainedDriftedCount} cache blob(s) with changed bytes, manifest size, or linked paths.`);
  }
  return {
    workdirsRoot: scope.workdirsRoot,
    ...(scope.scopedCaseDir === undefined ? {} : { caseDir: scope.scopedCaseDir }),
    plannedAt: new Date(now).toISOString(),
    budgetBytes: scope.budgetBytes,
    initialBytes: scope.initialBytes,
    overBudgetBytes,
    ...protectionCounts(scope.slotProtected, scope.activeProtected),
    pendingBlobCount: candidates.retainedBackfillCount,
    pendingBytes: candidates.pendingBytes,
    usageHistory: history,
    candidates: ranked.map(({ blob, lastUsedAtMs, ...rank }) => {
      candidateBytes += blob.size;
      if (potentialReclaimBytes < overBudgetBytes) potentialReclaimBytes += blob.size;
      return { sha256: blob.sha256, size: blob.size, lastUsedAt: new Date(lastUsedAtMs).toISOString(), ...rank };
    }),
    candidateBytes,
    potentialReclaimBytes,
    // If proof fails, execution may try every ranked digest and any explicit
    // Case-scoped dehydration that cannot reclaim globally shared bytes.
    potentialReadbackBytes: overBudgetBytes === 0 ? 0 : candidateBytes +
      candidates.scopedDehydrateOnly.reduce((sum, blob) => sum + blob.size, 0),
    advisories,
  };
}

export async function pruneBlobs(options: BlobPruneOptions & {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly round?: ConfirmedPruneRound;
}): Promise<BlobPruneResult> {
  const env = options.env ?? process.env;
  const scope = readPruneScope(options);
  const { workdirsRoot, scopedCaseDir, budgetBytes, initialBytes: observedBytes, protection, refsBySha, isInPruneScope } = scope;
  const round = options.round;
  const resumed = round?.progress;
  const initialBytes = resumed?.initialBytes ?? observedBytes;
  const { slotProtected, activeProtected } = scope;
  if (!resumed && (observedBytes <= budgetBytes || (round !== undefined && observedBytes < round.intent.highWaterBytes))) {
    return {
      status: round === undefined ? "within-budget" : "below-high-water",
      workdirsRoot,
      ...(scopedCaseDir !== undefined ? { caseDir: scopedCaseDir } : {}),
      budgetBytes,
      initialBytes,
      remainingBytes: initialBytes,
      overBudgetBytes: Math.max(0, initialBytes - budgetBytes),
      evictedBlobs: 0,
      evictedBytes: 0,
      unlinkedHardlinks: 0,
      blockedUnmirroredCount: 0,
      ...protectionCounts(slotProtected, activeProtected),
      dehydratedPackages: [],
      advisories: round === undefined ? [] : [
        `No new prune round ran: ${observedBytes} bytes are below the confirmed ${round.intent.highWaterBytes} byte high-water mark.`,
      ],
    };
  }

  const mutationPaths = new Set(scope.candidateBlobs.map((blob) => blob.blobPath));
  for (const [sha256, refs] of refsBySha) {
    for (const ref of refs) {
      if (isInPruneScope(ref)) {
        mutationPaths.add(ref.outFilePath);
        mutationPaths.add(getBlobPath(workdirsRoot, sha256));
      }
    }
  }
  assertNotFrozenLegacy([...mutationPaths], options.cwd);

  const selection = localPruneCandidates(scope);
  let snapshot = round?.intent.candidates;
  // Each candidate gets a fresh name. Reusing a recently deleted name can
  // transplant another file's creation time on NTFS (file-system tunneling).
  const retirementPath = (index: number) => path.join(getBlobStoreRoot(workdirsRoot), `.prune-${round!.taskId}-${index}.retiring`);
  let cursor = resumed?.cursor ?? 0;
  let remainingBytes = observedBytes;
  let evictedBlobs = resumed?.evictedBlobs ?? 0;
  let evictedBytes = resumed?.evictedBytes ?? 0;
  let unlinkedHardlinks = resumed?.unlinkedHardlinks ?? 0;
  let blockedUnmirroredCount = resumed?.blockedUnmirroredCount ?? 0;
  const directFailures = new Map(Object.entries(resumed?.verificationFailures ?? {}));
  let retirementAdvisory: string | undefined;
  const save = (status: "checking" | "unlinking" | "restoring", candidates?: typeof snapshot, nextCursor = cursor) => {
    if (round === undefined) return;
    round.checkpoint({
      status, checkedAt: new Date().toISOString(), cursor: nextCursor, candidateCount: snapshot?.length ?? 0, initialBytes, remainingBytes,
      evictedBlobs, evictedBytes, unlinkedHardlinks, blockedUnmirroredCount, verificationFailures: Object.fromEntries(directFailures),
    }, candidates);
  };
  const assertConfirmedRoot = () => {
    const rootStat = fs.lstatSync(workdirsRoot, { bigint: true, throwIfNoEntry: false });
    if (!rootStat?.isDirectory() || pruneFileIdentity(rootStat) !== round!.intent.rootIdentity) {
      throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_ROOT_CHANGED", "The confirmed Workdirs root changed during mirror verification.");
    }
  };
  const settleRetirement = (file: string, index: number, status: "checking" | "unlinking" | "restoring") =>
    withCurrentSlotPublicationLock(workdirsRoot, options.cwd, () => {
      assertConfirmedRoot();
      const record = localPruneStat(workdirsRoot, file);
      const candidate = snapshot?.[index];
      if (!record?.isFile() || candidate === undefined || pruneFileIdentity(record) !== candidate.identity ||
          record.size !== BigInt(candidate.size)) {
        throw new WpkgError(EXIT_IO_OR_CORRUPT, "INVALID_PRUNE_CHECKPOINT", "Refused to remove an unrecognized prune retirement file.");
      }
      const blobPath = getBlobPath(workdirsRoot, candidate.sha256);
      const cacheFile = localPruneStat(workdirsRoot, blobPath);
      const slots = readCurrentSlotBlobProtection(workdirsRoot);
      const active = readActiveBlobUses(workdirsRoot);
      let retain: string | undefined;
      if (slots.state === "unknown") retain = `Current Slot protection could not be established: ${slots.reason}`;
      else if (slots.protectedDigests.has(candidate.sha256)) {
        if (cacheFile === undefined || protection.state !== "known" || !protection.protectedDigests.has(candidate.sha256)) {
          slotProtected.count++;
          slotProtected.bytes += candidate.size;
        }
        retain = "an active Current Slot now protects it";
      } else if (active.state === "unknown") retain = `active Source use could not be established: ${active.reason}`;
      else if (active.digests.has(candidate.sha256)) {
        if (cacheFile === undefined || scope.active.state !== "known" || !scope.active.digests.has(candidate.sha256)) {
          activeProtected.count++;
          activeProtected.bytes += candidate.size;
        }
        retain = "an active Source operation now needs it";
      } else if (cacheFile !== undefined || status === "restoring") retain = "its cache path is being restored or was recreated";
      if (retain === undefined) {
        if (status === "unlinking") {
          evictedBlobs++;
          evictedBytes += candidate.size;
          save("checking", undefined, index + 1);
          status = "checking";
        }
        const cleared = withBlobWorkPruneGuard(workdirsRoot, candidate.sha256, () => {
          unlinkReadOnlySafe(file);
          return true;
        });
        if (cleared) {
          collectBlobCacheChange(workdirsRoot, candidate.sha256, blobPath, false);
          return;
        }
        retain = "backfill work now needs it";
      }
      // Reinstall the retirement inode without replacing any cache path. A
      // crash either leaves the durable retirement file or a canonical copy.
      if (status === "checking") {
        evictedBlobs--;
        evictedBytes -= candidate.size;
      }
      save("restoring", undefined, index);
      if (cacheFile === undefined) {
        assertCacheWritePaths(workdirsRoot, [blobPath]);
        fs.linkSync(file, blobPath);
        remainingBytes += candidate.size;
      } else if (!cacheFile?.isFile() || (pruneFileIdentity(cacheFile) !== candidate.identity && !matchesBlob(blobPath, candidate))) {
        throw new WpkgError(EXIT_IO_OR_CORRUPT, "INVALID_PRUNE_CHECKPOINT", "Retained the retirement file because its cache path is not a verified copy.");
      }
      unlinkReadOnlySafe(file);
      collectBlobCacheChange(workdirsRoot, candidate.sha256, blobPath, false);
      save("checking", undefined, index + 1);
      retirementAdvisory = `Retained ${candidate.sha256} during eviction recovery because ${retain}.`;
    });
  if (resumed !== undefined && resumed !== null) {
    const index = resumed.status === "checking" ? cursor - 1 : cursor;
    const retirement = retirementPath(index);
    if (index >= 0 && localPruneStat(workdirsRoot, retirement) !== undefined) {
      settleRetirement(retirement, index, resumed.status);
      cursor = index + 1;
    } else if (resumed.status === "restoring") {
      // Restoration finished before the worker could advance the checkpoint.
      cursor++;
      save("checking");
    }
  }
  let ordered: (LocalBlobEntry | undefined)[];
  if (snapshot === undefined) {
    const { ranked } = rankBlobsByUse(workdirsRoot, selection.eligible, Date.now());
    ordered = ranked.map(({ blob }) => blob).concat(selection.scopedDehydrateOnly);
  } else {
    const available = new Map(selection.eligible.map(blob => [blob.sha256, blob]));
    const matching = snapshot.map(candidate => {
      const blob = available.get(candidate.sha256);
      if (blob === undefined || blob.size !== candidate.size) return;
      const stat = localPruneStat(workdirsRoot, blob.blobPath);
      if (stat?.isFile() && pruneFileIdentity(stat) === candidate.identity) return blob;
    });
    if (resumed === null) {
      const allowed = new Map(snapshot.map(candidate => [candidate.sha256, candidate]));
      const { ranked } = rankBlobsByUse(workdirsRoot, matching.filter(blob => blob !== undefined), Date.now());
      ordered = ranked.map(({ blob }) => blob);
      snapshot = ranked.map(({ blob }) => allowed.get(blob.sha256)!);
      save("checking", snapshot);
    } else {
      ordered = matching;
    }
  }
  const hddIds = round === undefined ? undefined : new Set(round.intent.hddIds);
  const removableHdds = hddIds === undefined ? options.config.mirrors?.removableHdds
    : options.config.mirrors?.removableHdds?.filter(hdd => hddIds.has(hdd.mirror_uuid.trim().toLowerCase()));
  const mirrorConfig = { ...options.config, mirrors: { ...options.config.mirrors, removableHdds } };
  const independentMirrors = remainingBytes > budgetBytes && ordered.some(Boolean)
    ? [...discoverHddMirrorCandidates(mirrorConfig, env, workdirsRoot)].filter(mirror => mirror.online)
    : [];
  const binding = bindRustFsPruneTarget(options.config, workdirsRoot);
  const directTarget = "reason" in binding || round === undefined || round.readbackStillMatches ? binding
    : { reason: "The eligible direct RustFS target no longer matches this round's confirmation." };
  let { retainedSharedCount, retainedDriftedCount, retainedBackfillCount } = selection;
  let slotProtectionBlocked = protection.state === "unknown" ? protection.reason : undefined;
  let activeUseBlocked = scope.active.state === "unknown" ? scope.active.reason : undefined;
  const dehydratedPkgDirs = new Set<string>();

  const actualRemainingBytes = () => scanLocalBlobs(workdirsRoot).reduce((sum, blob) => sum + blob.size, 0);
  for (; cursor < ordered.length; cursor++) {
    if (remainingBytes <= budgetBytes) {
      if (round !== undefined) remainingBytes = actualRemainingBytes();
      if (remainingBytes <= budgetBytes) break;
    }
    const blob = ordered[cursor];
    if (blob === undefined) continue;
    save("checking");
    const tombstone = round === undefined ? undefined : retirementPath(cursor);
    let retired = false;

    const refs = refsBySha.get(blob.sha256) ?? [];
    const targetRefs = refs.filter(isInPruneScope);
    if (!hasCanonicalLayout(workdirsRoot, blob.blobPath) ||
        targetRefs.some((ref) => ref.size !== blob.size || !hasCanonicalLayout(ref.caseDir, ref.outFilePath))) {
      retainedDriftedCount += 1;
      continue;
    }

    // A backup must not share an inode with a local materialization.
    const verifiedMirror = isBlobVerifiedOnAnyMirror(
      workdirsRoot, blob.sha256, blob.size, independentMirrors,
      refs.filter((ref) => isInPruneScope(ref) || hasCanonicalLayout(ref.caseDir, ref.outFilePath))
        .map((ref) => ref.outFilePath),
    );
    if (verifiedMirror === undefined) {
      if ("reason" in directTarget) {
        directFailures.set("binding", directTarget.reason);
        blockedUnmirroredCount += 1;
        continue;
      }
      try {
        await confirmRustFsPruneTarget(directTarget.remote, env, blob);
      } catch (error) {
        const failure = error instanceof BlobNotVerifiedError ? error.attempts[0]
          : error instanceof BlobSourceError ? { status: error.status, reason: error.message } : undefined;
        if (failure === undefined) throw error;
        if (!directFailures.has(failure.status)) {
          directFailures.set(failure.status, `Direct RustFS confirmation failed (${failure.status}): ${failure.reason}.`);
        }
        blockedUnmirroredCount += 1;
        continue;
      }
      // The network wait did not hold local locks. Do not use pre-GET path checks for mutation.
      if (!hasCanonicalLayout(workdirsRoot, blob.blobPath) ||
          targetRefs.some((ref) => !hasCanonicalLayout(ref.caseDir, ref.outFilePath))) {
        retainedDriftedCount += 1;
        continue;
      }
      assertNotFrozenLegacy([blob.blobPath, ...targetRefs.map((ref) => ref.outFilePath)], options.cwd);
    }

    const cacheStat = fs.lstatSync(blob.blobPath, { bigint: true, throwIfNoEntry: false });
    if (cacheStat === undefined) {
      continue;
    }
    if (!cacheStat.isFile() || !matchesBlob(blob.blobPath, blob)) {
      retainedDriftedCount += 1;
      continue;
    }

    const materialized: { ref: SourceHardlinkRef; stat: fs.BigIntStats }[] = [];
    let drifted = false;
    for (const ref of targetRefs) {
      const stat = fs.lstatSync(ref.outFilePath, { bigint: true, throwIfNoEntry: false });
      if (stat === undefined) {
        continue;
      }
      const verifiedInode = cacheStat.ino !== 0n && stat.dev === cacheStat.dev && stat.ino === cacheStat.ino &&
        stat.mtimeNs === cacheStat.mtimeNs && stat.ctimeNs === cacheStat.ctimeNs;
      if (!stat.isFile() || stat.size !== BigInt(ref.size) || (!verifiedInode && !matchesBlob(ref.outFilePath, blob))) {
        drifted = true;
        break;
      }
      materialized.push({ ref, stat });
    }
    if (drifted) {
      retainedDriftedCount += 1;
      continue;
    }
    const unlink = (): true | undefined => {
      if (round !== undefined) {
        assertConfirmedRoot();
        if (tombstone !== undefined && localPruneStat(workdirsRoot, tombstone) !== undefined) {
          throw new WpkgError(EXIT_IO_OR_CORRUPT, "INVALID_PRUNE_CHECKPOINT", "Refused to overwrite an existing prune retirement file.");
        }
        const current = localPruneStat(workdirsRoot, blob.blobPath);
        const authorized = snapshot?.[cursor];
        if (!current?.isFile() || authorized === undefined || pruneFileIdentity(current) !== authorized.identity ||
            current.size !== cacheStat.size || current.mtimeNs !== cacheStat.mtimeNs) {
          retainedDriftedCount++;
          return;
        }
        const knownLinks = materialized.filter(({ stat }) => stat.dev === current.dev && stat.ino === current.ino).length;
        if (current.ino !== 0n && current.nlink > BigInt(knownLinks + 1)) {
          retainedSharedCount++;
          return;
        }
      }
      for (const { ref, stat } of materialized) {
        const current = hasCanonicalLayout(ref.caseDir, ref.outFilePath)
          ? fs.lstatSync(ref.outFilePath, { bigint: true, throwIfNoEntry: false })
          : undefined;
        if (current === undefined || !current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino ||
            current.size !== stat.size || current.mtimeNs !== stat.mtimeNs) {
          drifted = true;
          continue;
        }
        unlinkReadOnlySafe(ref.outFilePath);
        unlinkedHardlinks += 1;
        dehydratedPkgDirs.add(ref.pkgDir);
      }
      if (drifted) {
        retainedDriftedCount += 1;
        return;
      }

      const otherCaseStillUsesBlob = refs.some((ref) =>
        !isInPruneScope(ref) && (!hasCanonicalLayout(ref.caseDir, ref.outFilePath) || fs.existsSync(ref.outFilePath)),
      );
      const currentCacheStat = fs.lstatSync(blob.blobPath, { bigint: true, throwIfNoEntry: false });
      if (otherCaseStillUsesBlob || (currentCacheStat !== undefined && currentCacheStat.nlink > 1n)) {
        retainedSharedCount += 1;
        return;
      }
      if (currentCacheStat === undefined) return;
      if (!hasCanonicalLayout(workdirsRoot, blob.blobPath) || !currentCacheStat.isFile() ||
          currentCacheStat.ino !== cacheStat.ino || currentCacheStat.dev !== cacheStat.dev ||
          currentCacheStat.size !== cacheStat.size || currentCacheStat.mtimeNs !== cacheStat.mtimeNs) {
        retainedDriftedCount += 1;
        return;
      }
      if (tombstone === undefined) {
        unlinkReadOnlySafe(blob.blobPath);
      } else {
        // The rename is the logical eviction. Keep its inode as a durable
        // receipt until the queue advances, then release the physical bytes.
        fs.renameSync(blob.blobPath, tombstone);
        retired = true;
      }

      evictedBlobs += 1;
      evictedBytes += blob.size;
      remainingBytes -= blob.size;
      return true;
    };
    // The publication lock and the work database guard cover the same local
    // unlinks. Neither was held while verifying the independent copy.
    let workProtected = false;
    let reachedBudget = false;
    save("unlinking");
    const guard = withCurrentSlotBlobPruneGuard(workdirsRoot, options.cwd, blob.sha256, () => {
      if (round !== undefined && (trackedBlobCacheBytes(workdirsRoot) ?? 0) <= budgetBytes) {
        remainingBytes = actualRemainingBytes();
        if (remainingBytes <= budgetBytes) {
          reachedBudget = true;
          return;
        }
      }
      const active = readActiveBlobUses(workdirsRoot);
      if (active.state === "unknown") {
        activeUseBlocked = active.reason;
        return;
      }
      if (active.digests.has(blob.sha256)) {
        activeProtected.count++;
        activeProtected.bytes += blob.size;
        return;
      }
      workProtected = !withBlobWorkPruneGuard(workdirsRoot, blob.sha256, unlink);
    });
    if (retired && tombstone !== undefined) {
      save("checking", undefined, cursor + 1);
      settleRetirement(tombstone, cursor, "checking");
    }
    if (reachedBudget) break;
    if (activeUseBlocked !== undefined) break;
    if (workProtected) retainedBackfillCount += 1;
    if (guard.state === "unknown") {
      slotProtectionBlocked = guard.reason;
      break;
    }
    if (guard.state === "protected") {
      slotProtected.count++;
      slotProtected.bytes += blob.size;
    }
  }
  if (round !== undefined) remainingBytes = actualRemainingBytes();

  const unverifiedReason = ["No independent mirror verified SHA-256 and size.", ...directFailures.values()].join(" ");
  const overBudgetBytes = Math.max(0, remainingBytes - budgetBytes);
  const backfillReason = retainedBackfillCount === 0 ? "" : `Retained ${retainedBackfillCount} cache blob(s) still needed by backfill work.`;
  if (round === undefined && evictedBlobs === 0 && unlinkedHardlinks === 0 && blockedUnmirroredCount > 0 &&
      slotProtectionBlocked === undefined && activeUseBlocked === undefined) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PRUNE_UNMIRRORED_REFUSED",
      `Refused to evict ${blockedUnmirroredCount} blob(s). ${unverifiedReason} ${remainingBytes} bytes retained (${overBudgetBytes} bytes over the ${budgetBytes} byte budget).` +
        (slotProtected.count === 0 ? "" : ` Current Slots protected ${slotProtected.count} cache blob(s) (${slotProtected.bytes} bytes).`) +
        (backfillReason === "" ? "" : ` ${backfillReason}`),
      {
        workdirsRoot,
        budgetBytes,
        initialBytes,
        remainingBytes,
        overBudgetBytes,
        blockedUnmirroredCount,
        ...protectionCounts(slotProtected, activeProtected),
        onlineMirrors: independentMirrors.map((m) => m.label),
      },
    );
  }

  const advisories: string[] = retirementAdvisory === undefined ? [] : [retirementAdvisory];
  const status = remainingBytes <= budgetBytes ? "pruned" : "partial";
  if (slotProtected.count !== 0) {
    advisories.push(`Current Slots protected ${slotProtected.count} cache blob(s) (${slotProtected.bytes} bytes); ${overBudgetBytes} bytes over budget.`);
  }
  if (backfillReason !== "") advisories.push(backfillReason);
  if (selection.queueProtectionError !== undefined) {
    advisories.push(`Prune stopped because backfill protection could not be established: ${selection.queueProtectionError}.`);
  }
  if (slotProtectionBlocked !== undefined) {
    advisories.push(`Prune stopped because Current Slot protection could not be established: ${slotProtectionBlocked} ${remainingBytes} bytes retained (${overBudgetBytes} bytes over budget).`);
  }
  if (activeProtected.count > 0) {
    advisories.push(`Retained ${activeProtected.count} cache blob(s) (${activeProtected.bytes} bytes) in active Source use.`);
  }
  if (activeUseBlocked !== undefined) {
    advisories.push(`Prune stopped because active Source use could not be established: ${activeUseBlocked} ${remainingBytes} bytes retained (${overBudgetBytes} bytes over budget).`);
  }
  if (blockedUnmirroredCount > 0) {
    advisories.push(
      `Skipped ${blockedUnmirroredCount} blob(s). ${unverifiedReason} ${remainingBytes} bytes remain (${overBudgetBytes} bytes over the ${budgetBytes} byte budget).`,
    );
  }
  if (status === "partial") {
    if (retainedSharedCount > 0) {
      advisories.push(
        `Retained ${retainedSharedCount} shared cache blob(s) still linked or used outside the prune scope (${remainingBytes} bytes remain vs ${budgetBytes} byte budget).`,
      );
    }
    if (retainedDriftedCount > 0) {
      advisories.push(
        `Retained ${retainedDriftedCount} cache blob(s) with changed bytes, manifest size, or linked local paths. Inspect the affected Sources before pruning.`,
      );
    }
    if (round !== undefined && advisories.length === 0) {
      advisories.push("No authorized eviction remains in this round. New or replaced files require a fresh confirmation.");
    }
  }

  return {
    status,
    workdirsRoot,
    ...(scopedCaseDir !== undefined ? { caseDir: scopedCaseDir } : {}),
    budgetBytes,
    initialBytes,
    remainingBytes,
    overBudgetBytes,
    evictedBlobs,
    evictedBytes,
    unlinkedHardlinks,
    blockedUnmirroredCount,
    ...protectionCounts(slotProtected, activeProtected),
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

interface RehydrateTarget {
  readonly pkgDir: string;
  readonly manifest: PackageManifest;
}

export function assertRehydrationPaths(workdirsRoot: string, { pkgDir, manifest }: RehydrateTarget): void {
  const outputs = manifest.identity.role === "source" ? manifest.outputs : [];
  assertNotFrozenLegacy(outputs.map((out) => path.join(pkgDir, "out", out.path)), pkgDir);
  const cachePaths = new Set<string>();
  const outputRoot = pathContains(workdirsRoot, pkgDir) ? workdirsRoot : pkgDir;
  for (const out of outputs) {
    const destPath = path.join(pkgDir, "out", out.path);
    if (fs.existsSync(destPath)) {
      continue;
    }
    const blobPath = getBlobPath(workdirsRoot, out.sha256);
    if (!hasCanonicalLayout(outputRoot, destPath)) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "BLOB_MATERIALIZE_ERROR",
        `Refused to materialize Source output through a linked path at ${destPath}.`,
        { blobPath, destPath },
      );
    }
    cachePaths.add(blobPath);
  }
  if (cachePaths.size > 0) {
    assertCacheWritePaths(workdirsRoot, [...cachePaths]);
  }
}

export function assertSourceCachePaths(workdirsRoot: string, digests: ReadonlySet<Sha256Prefixed>): void {
  if (digests.size === 0) return;
  const paths = [getBlobStoreRoot(workdirsRoot)];
  for (const digest of digests) paths.push(getBlobPath(workdirsRoot, digest));
  assertCacheWritePaths(workdirsRoot, paths);
}

export function rehydratePackageIfNeeded(
  workdirsRoot: string,
  pkgDir: string,
  config: WpkgConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): RehydratePackageResult {
  const resolvedRoot = path.resolve(workdirsRoot);
  const resolvedPkgDir = path.resolve(pkgDir);
  assertNotFrozenLegacy([], resolvedPkgDir);
  const target = { pkgDir: resolvedPkgDir, manifest: readStoreManifest(resolvedPkgDir) };
  assertRehydrationPaths(resolvedRoot, target);
  return rehydratePackage(resolvedRoot, target, config, env);
}

/** Materialize a resolved Package after its paths have passed preflight. */
export function rehydratePackage(
  resolvedRoot: string,
  { pkgDir: resolvedPkgDir, manifest }: RehydrateTarget,
  config: WpkgConfig,
  env: Readonly<Record<string, string | undefined>>,
): RehydratePackageResult {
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
      onlineMirrorsCache = discoverMirrors(config, env, resolvedRoot).filter((m) => m.online);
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
        const state = inspectMirrorBlob(resolvedRoot, mirror, out.sha256, out.size);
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
          `Cannot rehydrate dehydrated Source file "${out.path}" (${out.sha256}): no online mirror has a verified copy. Mount rustfs (with .keep sentinel) or connect a configured removable HDD mirror (with .wpkg-mirror.json), or run \`wpkg blob pull\` once online.`,
          { pkgId: manifest.pkg_id, sha256: out.sha256, path: out.path },
        );
      }

      const stored = storeBlobFromFile(resolvedRoot, verifiedMirrorPath, out);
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
  const targets: RehydrateTarget[] = [];

  if (fs.existsSync(cwdCandidate) && isCaseDirectory(cwdCandidate)) {
    scope = "case";
    workdirsRoot = path.resolve(cwdCandidate, "..", "..");
    assertNotFrozenLegacy([path.join(cwdCandidate, "store")], options.cwd);
    targets.push(...listCaseSourcePackages(cwdCandidate));
  } else if (
    fs.existsSync(cwdCandidate) &&
    fs.existsSync(path.join(cwdCandidate, "manifest.json"))
  ) {
    scope = "package";
    const inferredCase = path.resolve(cwdCandidate, "..", "..");
    workdirsRoot = isCaseDirectory(inferredCase)
      ? path.resolve(inferredCase, "..", "..")
      : resolveWorkdirsRoot(options.config, options.cwd);
    targets.push({ pkgDir: cwdCandidate, manifest: readStoreManifest(cwdCandidate) });
  } else {
    scope = "package";
    const caseAncestor = findCaseAncestor(options.cwd);
    if (caseAncestor !== undefined) {
      workdirsRoot = path.resolve(caseAncestor, "..", "..");
      assertNotFrozenLegacy([path.join(caseAncestor, "store")], options.cwd);
      targets.push(resolvePkgRef(caseAncestor, options.target));
    } else {
      targets.push(...findPkgMatchesAcrossRoot(workdirsRoot, options.target));
    }
  }

  for (const target of targets) {
    assertRehydrationPaths(workdirsRoot, target);
  }

  const inUse = new Set<Sha256Prefixed>();
  for (const { manifest } of targets) {
    if (manifest.identity.role !== "source") continue;
    for (const { sha256 } of manifest.outputs) inUse.add(sha256);
  }
  using sourceUse = acquireBlobUseLease(workdirsRoot, options.cwd, inUse);

  const packages: RehydratePackageResult[] = [];
  let pulledBlobs = 0;
  let linkedFiles = 0;
  let alreadyHydrated = 0;

  for (const target of targets) {
    const res = rehydratePackage(workdirsRoot, target, options.config, env);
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
