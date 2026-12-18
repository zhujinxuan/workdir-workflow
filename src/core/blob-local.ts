import fsSync, { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { BLOB_SOURCE_ORDER, type BlobSource } from "../schemas/blob-remote.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import { hostBlobCandidate } from "./blob-host.ts";
import { BlobSourceError, type BlobByteReader, type BlobCandidate, type BlobQuery } from "./blob-read.ts";
import { volumeBlobCandidate } from "./blob-volume.ts";
import { discoverMirrorCandidates, expandHomePath, getBlobPath, getBlobStoreRoot, getMirrorBlobPath, resolveWorkdirsRoot } from "./blobs.ts";
import { relativeWithin } from "./path-containment.ts";

export function isLocalBlobPath(value: string): boolean {
  // Interpret the same path on Windows and POSIX; disallow UNC, drives, ADS and DOS aliases.
  return value.isWellFormed() && !/[\\:<>"|?*\x00-\x1f\x7f]/.test(value) && value.split("/").every(part =>
    part !== "" && !/[. ]$/.test(part) &&
    !/^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)/i.test(part));
}

/** Open a regular file beneath the configured root, and stream that same handle. */
export async function openLocalBlob(root: string, relativePath: string, sameDeviceAs?: string): Promise<BlobByteReader> {
  if (!isLocalBlobPath(relativePath)) {
    throw new BlobSourceError("invalid_location", "Expected an exact relative path without traversal or special path segments");
  }
  try {
    const canonicalRoot = await fs.realpath(root);
    const filename = path.join(canonicalRoot, relativePath);
    const canonicalFile = await fs.realpath(filename);
    const relative = relativeWithin(canonicalRoot, canonicalFile);
    if (!relative) throw new BlobSourceError("invalid_location", "Blob path escapes its configured root or names the root itself");
    const before = await fs.lstat(canonicalFile, { bigint: true });
    if (!before.isFile()) throw new BlobSourceError("invalid_location", "Blob path is not a regular file");
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
    const file = await fs.open(canonicalFile, flags);
    try {
      const actual = await file.stat({ bigint: true });
      if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino ||
          await fs.realpath(filename) !== canonicalFile || await fs.realpath(root) !== canonicalRoot) {
        throw new BlobSourceError("invalid_location", "Blob path changed while being opened");
      }
      if (sameDeviceAs !== undefined && actual.dev !== (await fs.stat(sameDeviceAs, { bigint: true })).dev) {
        throw new BlobSourceError("invalid_location", "Blob path is not on its configured volume");
      }
      return Readable.toWeb(file.createReadStream()).getReader();
    } catch (error) {
      await file.close();
      throw error;
    }
  } catch (error) {
    if (error instanceof BlobSourceError) throw error;
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") throw new BlobSourceError("missing", "Local blob file or root not found");
    if (code === "EACCES" || code === "EPERM") {
      throw new BlobSourceError("forbidden", error instanceof Error ? error.message : "Local filesystem refused read access");
    }
    if (code === "ELOOP") throw new BlobSourceError("invalid_location", "Blob path contains an unresolved link");
    throw new BlobSourceError("unavailable", `Could not open local blob${typeof code === "string" ? ` (${code})` : ""}`);
  }
}

function* cacheBlobCandidates(config: WpkgConfig, query: BlobQuery, cwd: string): Generator<BlobCandidate> {
  const workdirsRoot = resolveWorkdirsRoot(config, cwd);
  const root = getBlobStoreRoot(workdirsRoot);
  try {
    // A machine with no cache has no cache candidate. A configured but inaccessible
    // cache still gets an attempt and its reason from the normal open path.
    if (fsSync.statSync(root, { throwIfNoEntry: false }) === undefined) return;
  } catch {
    // Report the actual failure at open time.
  }
  const relative = path.relative(root, getBlobPath(workdirsRoot, query.sha256)).split(path.sep).join("/");
  yield { location: { kind: "cache", path: relative }, open: () => openLocalBlob(root, relative) };
}

type Env = Readonly<Record<string, string | undefined>>;

function* mirrorBlobCandidates(config: WpkgConfig, query: BlobQuery, cwd: string, env: Env): Generator<BlobCandidate> {
  if (config.mirrors === undefined) return;
  const workdirsRoot = resolveWorkdirsRoot(config, cwd);
  const relative = path.relative(workdirsRoot, getMirrorBlobPath(workdirsRoot, query.sha256)).split(path.sep).join("/");
  for (const mirror of discoverMirrorCandidates(config, env, workdirsRoot)) {
    yield {
      location: { kind: "mirror", mirror: mirror.id, path: relative },
      async open() {
        if (!mirror.online || mirror.mirrorRoot === undefined) {
          throw new BlobSourceError("unavailable", "Configured legacy mirror is offline or unavailable");
        }
        return openLocalBlob(mirror.mirrorRoot, relative, mirror.mountRoot);
      },
    };
  }
}

function* registeredBlobCandidates(config: WpkgConfig, query: BlobQuery, cwd: string): Generator<BlobCandidate> {
  const remote = config.blobRemote;
  const locations = remote?.locations?.[query.sha256.slice("sha256:".length)];
  for (const location of locations ?? []) {
    if (location.kind === "host") {
      yield hostBlobCandidate(location, remote?.roots, (root, relative) =>
        openLocalBlob(path.resolve(cwd, expandHomePath(root)), relative));
    } else {
      yield volumeBlobCandidate(location, remote?.volumeBindings, (root, relative) =>
        openLocalBlob(root, relative, root));
    }
  }
}

/** Lazily open only local sources; a source limits selection to one configured phase. */
export function* localBlobCandidates(
  config: WpkgConfig,
  query: BlobQuery,
  cwd: string,
  env: Env,
  source?: Exclude<BlobSource, "shared" | "managed">,
): Generator<BlobCandidate> {
  for (const phase of source === undefined ? (config.blobRemote?.order ?? BLOB_SOURCE_ORDER) : [source]) {
    switch (phase) {
      case "cache": yield* cacheBlobCandidates(config, query, cwd); break;
      case "locations": yield* registeredBlobCandidates(config, query, cwd); break;
      case "mirrors": yield* mirrorBlobCandidates(config, query, cwd, env); break;
    }
  }
}
