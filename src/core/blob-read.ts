import fs, { lstat, open, realpath, rm, type FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import type { HostBlobLocation } from "../schemas/blob-host.ts";
import type { StoreBlobLocation } from "../schemas/blob-remote.ts";
import type { VolumeBlobLocation } from "../schemas/blob-volume.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import { Sha256PrefixedSchema, type Sha256Prefixed } from "../schemas/package.ts";
import { publishArchiveNoReplace } from "./archive-publication.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { isCaseDirectory, readStoreManifest } from "./store-ref.ts";

export interface BlobQuery {
  readonly sha256: Sha256Prefixed;
  readonly size?: number;
}

export function parseBlobQuery(digest: string, sizeFlag?: string): BlobQuery {
  const parsed = Sha256PrefixedSchema.safeParse(digest.startsWith("sha256:") ? digest : `sha256:${digest}`);
  if (!parsed.success) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_BLOB_DIGEST", "Expected a full, 64-character lowercase SHA-256 digest (optionally prefixed by sha256:).");
  }
  if (sizeFlag === undefined) return { sha256: parsed.data };
  const size = Number(sizeFlag);
  if (!/^\d+$/.test(sizeFlag) || !Number.isSafeInteger(size)) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_BLOB_SIZE", "Expected --size to be a nonnegative integer byte count within JavaScript's safe integer range.");
  }
  return { sha256: parsed.data, size };
}

export type BlobLocation = StoreBlobLocation | HostBlobLocation | VolumeBlobLocation |
  { readonly kind: "cache"; readonly path: string } |
  { readonly kind: "mirror"; readonly mirror: string; readonly path: string };
/** The default byte reader is shared by fetch bodies and Node's file stream adapter. */
export type BlobByteReader = Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel" | "releaseLock">;

export interface BlobCandidate {
  readonly location: BlobLocation;
  readonly size?: number;
  readonly open: () => Promise<BlobByteReader>;
}

export class BlobSourceError extends Error {
  constructor(readonly status: "missing" | "forbidden" | "unavailable" | "invalid_location" | "corrupt" | "read_error", reason: string) {
    super(reason);
  }
}

export class BlobNotVerifiedError extends WpkgError {
  constructor(query: BlobQuery, readonly attempts: readonly BlobReadFailure[]) {
    const checkedAt = new Date().toISOString();
    const exitCode = attempts.some(attempt => attempt.status === "corrupt" || attempt.status === "read_error")
      ? EXIT_IO_OR_CORRUPT : EXIT_PRECONDITION;
    const reasons = attempts.map(attempt => `${describeBlobLocation(attempt.location)}: ${attempt.reason}`).join("; ");
    super(exitCode, "BLOB_NOT_VERIFIED",
      `${query.sha256} was not verified at ${checkedAt}: ${reasons || "no eligible candidates"}.`,
      { sha256: query.sha256, status: "not_verified", checkedAt, attempts });
  }
}

interface BlobReadFailure {
  readonly location: BlobLocation;
  readonly status: BlobSourceError["status"];
  readonly reason: string;
}

export function describeBlobLocation(location: BlobLocation): string {
  switch (location.kind) {
    case "store": return `${location.store}:${location.path}`;
    case "cache": return `cache:${location.path}`;
    case "mirror": return `mirror:${location.mirror}:${location.path}`;
    case "host": return `host:${location.host}:${location.root}:${location.path}`;
    case "volume": return `${location.host}:${location.volume.kind}:${location.volume.id}:${location.path}`;
  }
}

async function exists(filename: string): Promise<boolean> {
  try {
    await lstat(filename);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function destinationExists(destination: string): WpkgError {
  return new WpkgError(EXIT_PRECONDITION, "BLOB_DESTINATION_EXISTS", `Blob destination already exists: "${destination}". Choose a new --to path.`, { destination });
}

async function isSealedPackageDir(dir: string): Promise<boolean> {
  if (!await exists(path.join(dir, "manifest.json")) || !await exists(path.join(dir, "spec.yaml"))) return false;
  const store = path.dirname(dir);
  if (path.basename(store) === "store" && isCaseDirectory(path.dirname(store))) return true;

  try {
    readStoreManifest(dir);
    return true;
  } catch (error) {
    if (error instanceof WpkgError && (error.code === "MANIFEST_CORRUPT_JSON" || error.code === "INVALID_MANIFEST_SCHEMA")) {
      return false;
    }
    throw error;
  }
}

async function prepareDestination(requested: string, cwd: string): Promise<string> {
  const absolute = path.resolve(cwd, requested);
  if (requested.trim() === "" || requested.includes("\0") ||
      (process.platform === "win32" && absolute.slice(path.parse(absolute).root.length).split(path.sep)
        .some(part => /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(part)))) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_BLOB_DESTINATION", `Expected --to to name a valid new file: "${requested}".`);
  }
  assertNotFrozenLegacy([absolute], cwd);
  if (await exists(absolute)) throw destinationExists(absolute);
  const parent = await realpath(path.dirname(absolute));
  for (let dir = parent;; dir = path.dirname(dir)) {
    if (path.basename(dir) === ".wpkg-blobs" || await isSealedPackageDir(dir)) {
      throw new WpkgError(EXIT_PRECONDITION, "BLOB_DESTINATION_PROTECTED", `Cannot write into a sealed Package or Source Blob Cache: "${absolute}".`, { destination: absolute });
    }
    if (path.dirname(dir) === dir) break;
  }
  return path.join(parent, path.basename(absolute));
}

async function readChunk(reader: BlobByteReader) {
  try {
    return await reader.read();
  } catch {
    throw new BlobSourceError("read_error", "Could not read the complete byte stream");
  }
}

/** Append a whole chunk to a staged blob, including when the filesystem short-writes. */
export async function writeBlobChunk(file: FileHandle, bytes: Uint8Array): Promise<void> {
  for (let offset = 0; offset < bytes.byteLength;) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.byteLength - offset);
    if (bytesWritten === 0) throw new Error("Could not write staged blob bytes");
    offset += bytesWritten;
  }
}

async function consumeCandidate(query: BlobQuery, candidate: BlobCandidate, stagedFile?: FileHandle): Promise<number> {
  const reader = await candidate.open();
  const hasher = new Bun.CryptoHasher("sha256");
  let size = 0;
  let finished = false;
  try {
    while (true) {
      const chunk = await readChunk(reader);
      if (chunk.done) {
        finished = true;
        break;
      }
      const bytes = chunk.value;
      size += bytes.byteLength;
      hasher.update(bytes);
      if (stagedFile !== undefined) await writeBlobChunk(stagedFile, bytes);
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const actual = `sha256:${hasher.digest("hex")}`;
  if (query.size !== undefined && size !== query.size) {
    throw new BlobSourceError("corrupt", `Size mismatch: expected ${query.size} bytes, read ${size}`);
  }
  if (actual !== query.sha256) {
    throw new BlobSourceError("corrupt", `SHA-256 mismatch: expected ${query.sha256}, read ${actual}`);
  }
  if (candidate.size !== undefined && size !== candidate.size) {
    throw new BlobSourceError("corrupt", `Shared location record size mismatch: expected ${candidate.size} bytes, read ${size}`);
  }
  return size;
}

interface VerifiedBlobCandidate {
  readonly sha256: BlobQuery["sha256"];
  readonly status: "verified";
  readonly location: BlobLocation;
  readonly checkedAt: string;
  readonly size: number;
  readonly attempts: readonly BlobReadFailure[];
}

/** Verify candidates in order, optionally filling a private staging path owned by the caller. */
export async function verifyBlobCandidates(
  query: BlobQuery,
  candidates: Iterable<BlobCandidate> | AsyncIterable<BlobCandidate>,
  staged?: string,
): Promise<VerifiedBlobCandidate> {
  const attempts: BlobReadFailure[] = [];
  for await (const candidate of candidates) {
    const file = staged === undefined ? undefined : await open(
      staged, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o600,
    );
    try {
      const size = await consumeCandidate(query, candidate, file);
      return {
        sha256: query.sha256, status: "verified", location: candidate.location,
        checkedAt: new Date().toISOString(), size, attempts,
      };
    } catch (error) {
      if (!(error instanceof BlobSourceError)) throw error;
      attempts.push({ location: candidate.location, status: error.status, reason: error.message });
    } finally {
      await file?.close();
    }
  }
  throw new BlobNotVerifiedError(query, attempts);
}

/** Stage and verify the same bytes before use, then discard the private snapshot on any outcome. */
export async function withVerifiedBlobSnapshot<T>(
  query: BlobQuery,
  candidates: Iterable<BlobCandidate>,
  use: (staged: string, result: VerifiedBlobCandidate) => Promise<T>,
): Promise<T> {
  const scratchRoot = await realpath(tmpdir());
  assertNotFrozenLegacy([], scratchRoot);
  const stageDir = await fs.mkdtemp(path.join(scratchRoot, "wpkg-blob-backfill-"));
  const staged = path.join(stageDir, "blob");
  try {
    const result = await verifyBlobCandidates(query, candidates, staged);
    return await use(staged, result);
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

/** Lazily attempt ordered candidates; only matching bytes may be published. Omit output to verify without writing. */
export async function readBlobCandidates(
  query: BlobQuery,
  candidates: Iterable<BlobCandidate> | AsyncIterable<BlobCandidate>,
  output?: { readonly destination: string; readonly cwd: string },
) {
  const destination = output === undefined ? undefined : await prepareDestination(output.destination, output.cwd);
  const stageDir = destination === undefined ? undefined : await fs.mkdtemp(path.join(path.dirname(destination), ".wpkg-blob-read-"));
  const staged = stageDir === undefined ? undefined : path.join(stageDir, "blob");
  try {
    const result = await verifyBlobCandidates(query, candidates, staged);
    if (staged !== undefined && destination !== undefined && !publishArchiveNoReplace(staged, destination)) {
      throw destinationExists(destination);
    }
    return { ...result, ...(destination === undefined ? {} : { destination }) };
  } finally {
    if (stageDir !== undefined) await rm(stageDir, { recursive: true, force: true });
  }
}
