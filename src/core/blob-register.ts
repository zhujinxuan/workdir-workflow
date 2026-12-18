import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { open } from "node:fs/promises";
import { StoreBlobLocationSchema, type BlobRemoteConfig, type StoreBlobLocation } from "../schemas/blob-remote.ts";
import type { SharedBlobRecord } from "../schemas/blob-shared.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import type { Sha256Prefixed } from "../schemas/package.ts";
import { BlobSourceError, describeBlobLocation, parseBlobQuery, writeBlobChunk } from "./blob-read.ts";
import { managedBlobLocation, openRustFsBlob, requestRustFsObject, signRustFsObject } from "./blob-remote.ts";
import { lookupSharedBlobRecord, sharedBlobRecordLocation, type SharedBlobRecordLookup } from "./blob-shared.ts";
import { withBlobWriteLock } from "./blob-write-lock.ts";
import { WpkgError } from "./exit.ts";
import { ingestVerifiedSource, type IngestSourceResult } from "./store.ts";

type Env = Readonly<Record<string, string | undefined>>;

interface FspPhotoOptions {
  readonly backend: string;
  readonly relPath: string;
  readonly blake3?: string | undefined;
  readonly sha256?: string | undefined;
  readonly ingest?: { readonly slug: string; readonly cwd: string; readonly caseOption?: string; readonly config: WpkgConfig };
}

interface FspPhotoVerification {
  readonly sha256: Sha256Prefixed;
  readonly size: number;
  readonly checkedAt: string;
  readonly blake3?: string;
}

function resolveFspPhoto(config: BlobRemoteConfig, options: FspPhotoOptions): StoreBlobLocation {
  const backends = config.fspBackends;
  if (backends === undefined || !Object.hasOwn(backends, options.backend)) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "UNMAPPED_FSP_BACKEND",
      "Map the exact fsp backend to a configured RustFS archive store in blobRemote.fspBackends.", { backend: options.backend });
  }
  const result = StoreBlobLocationSchema.safeParse({ kind: "store", store: backends[options.backend], path: options.relPath });
  if (!result.success) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_FSP_PATH", "Expected the exact fsp rel_path under its configured archive root.");
  }
  return result.data;
}

async function readFspPhoto(
  config: BlobRemoteConfig,
  env: Env,
  location: StoreBlobLocation,
  options: { readonly sha256: Sha256Prefixed | undefined; readonly blake3: string | undefined },
  snapshot?: string,
): Promise<FspPhotoVerification> {
  const expectedSha256 = options.sha256;
  const file = snapshot === undefined ? undefined : await open(snapshot, "wx");
  const sha = new Bun.CryptoHasher("sha256");
  const b3 = options.blake3 === undefined ? undefined : blake3.create();
  let size = 0;
  try {
    for await (const bytes of await openRustFsBlob(config, env, location)) {
      sha.update(bytes);
      b3?.update(bytes);
      size += bytes.byteLength;
      if (file !== undefined) {
        try {
          await writeBlobChunk(file, bytes);
        } catch {
          throw new WpkgError(EXIT_IO_OR_CORRUPT, "FSP_PHOTO_STAGE_FAILED", "Could not stage the archive photo in the local Source Blob Cache.");
        }
      }
    }
  } catch (error) {
    b3?.destroy();
    if (error instanceof WpkgError) throw error;
    const reason = error instanceof BlobSourceError ? error.message : "Could not read the complete archive byte stream";
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "FSP_PHOTO_UNREADABLE", `Could not read ${describeBlobLocation(location)}: ${reason}`, { location });
  } finally {
    if (file !== undefined) await file.close();
  }
  const sha256 = parseBlobQuery(sha.digest("hex")).sha256;
  const blake3Hex = b3 === undefined ? undefined : bytesToHex(b3.digest());
  const sha256Mismatch = expectedSha256 !== undefined && expectedSha256 !== sha256;
  const blake3Mismatch = options.blake3 !== undefined && options.blake3 !== blake3Hex;
  if (sha256Mismatch || blake3Mismatch) {
    const algorithm = sha256Mismatch ? (blake3Mismatch ? "SHA-256 and BLAKE3" : "SHA-256") : "BLAKE3";
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "FSP_PHOTO_DIGEST_MISMATCH", `Archive photo did not match the supplied ${algorithm}.`, {
      location, sha256,
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      ...(options.blake3 === undefined ? {} : { expectedBlake3: options.blake3 }),
      ...(blake3Hex === undefined ? {} : { blake3: blake3Hex }),
    });
  }
  return { sha256, size, checkedAt: new Date().toISOString(), ...(blake3Hex === undefined ? {} : { blake3: blake3Hex }) };
}

function registrationConflict(recordLocation: StoreBlobLocation): never {
  throw new WpkgError(EXIT_PRECONDITION, "FSP_REGISTRATION_CONFLICT",
    "The shared location record already exists or was created concurrently; no existing record was overwritten.", { recordLocation });
}

/** A matching location is already registered; no registration may replace or append to an existing record. */
function checkPriorRegistration(lookup: SharedBlobRecordLookup, record: SharedBlobRecord, location: StoreBlobLocation): boolean {
  switch (lookup.status) {
    case "absent": return false;
    case "found":
      if (lookup.record.size === record.size && lookup.record.locations.some(entry => entry.store === location.store && entry.path === location.path)) {
        return true;
      }
      return registrationConflict(lookup.location);
    case "malformed":
    case "inaccessible":
      throw new WpkgError(EXIT_IO_OR_CORRUPT, "FSP_REGISTRATION_LOOKUP_FAILED", lookup.error.message, { recordLocation: lookup.location });
  }
}

async function assertNoManagedBlob(config: BlobRemoteConfig, env: Env, verified: FspPhotoVerification): Promise<void> {
  const location = managedBlobLocation(config, verified);
  try {
    await requestRustFsObject(config, env, location, "HEAD");
  } catch (error) {
    if (error instanceof BlobSourceError && error.status === "missing") return;
    const reason = error instanceof BlobSourceError ? error.message : "Could not reach RustFS";
    throw new WpkgError(EXIT_PRECONDITION, "FSP_MANAGED_BLOB_LOOKUP_FAILED",
      `Cannot determine whether a managed blob already exists at ${describeBlobLocation(location)}: ${reason}.`, { sha256: verified.sha256, location });
  }
  throw new WpkgError(EXIT_PRECONDITION, "FSP_MANAGED_BLOB_CONFLICT",
    `A managed blob already exists at ${describeBlobLocation(location)}; no shared location was written.`, { sha256: verified.sha256, location });
}

async function publishVerifiedLocation(
  config: BlobRemoteConfig,
  env: Env,
  location: StoreBlobLocation,
  verified: FspPhotoVerification,
) {
  const record: SharedBlobRecord = { size: verified.size, locations: [location] };
  const recordLocation = sharedBlobRecordLocation(config, verified);
  const receipt = { ...verified, location, recordLocation };
  const alreadyRegistered = checkPriorRegistration(await lookupSharedBlobRecord(config, env, verified), record, location);
  await assertNoManagedBlob(config, env, verified);
  if (alreadyRegistered) return { status: "already_registered" as const, ...receipt };
  const body = JSON.stringify(record);
  let response: Response;
  try {
    const request = await signRustFsObject(config, env, recordLocation, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "If-None-Match": "*",
        "X-Amz-Content-Sha256": new Bun.CryptoHasher("sha256").update(body).digest("hex"),
      },
      body,
    });
    response = await fetch(request);
  } catch {
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "FSP_REGISTRATION_WRITE_FAILED", "Could not confirm the conditional RustFS record write.", { recordLocation });
  }
  await response.body?.cancel().catch(() => {});
  if (response.status === 200) return { status: "registered" as const, ...receipt };
  if (response.status === 409 || response.status === 412) {
    if (checkPriorRegistration(await lookupSharedBlobRecord(config, env, verified), record, location)) {
      return { status: "already_registered" as const, ...receipt };
    }
    return registrationConflict(recordLocation);
  }
  throw new WpkgError(EXIT_IO_OR_CORRUPT, "FSP_REGISTRATION_WRITE_FAILED",
    `RustFS refused the conditional location write (HTTP ${response.status}).`, { recordLocation });
}

export async function registerFspPhoto(config: BlobRemoteConfig, env: Env, options: FspPhotoOptions) {
  const location = resolveFspPhoto(config, options);
  const expectedSha256 = options.sha256 === undefined ? undefined : parseBlobQuery(options.sha256).sha256;
  if (options.blake3 !== undefined && !/^[0-9a-f]{64}$/.test(options.blake3)) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_FSP_BLAKE3", "Expected a full, 64-character lowercase fsp BLAKE3 digest.");
  }
  const expected = { sha256: expectedSha256, blake3: options.blake3 };
  let verified: FspPhotoVerification;
  let ingest: IngestSourceResult | undefined;
  if (options.ingest === undefined) {
    verified = await readFspPhoto(config, env, location, expected);
  } else {
    const outputName = location.path.slice(location.path.lastIndexOf("/") + 1);
    ({ verified, ingest } = await ingestVerifiedSource(
      options.ingest, outputName, `rustfs:${describeBlobLocation(location)}`,
      snapshot => readFspPhoto(config, env, location, expected, snapshot), expectedSha256,
    ));
  }
  try {
    const receipt = await withBlobWriteLock(config, env, verified, () => publishVerifiedLocation(config, env, location, verified));
    return { ...receipt, ...(ingest === undefined ? {} : { ingest }) };
  } catch (error) {
    if (ingest === undefined || !(error instanceof WpkgError)) throw error;
    const { pkgId, storeDir, status } = ingest;
    throw new WpkgError(error.exitCode, error.code, `${error.message} Local Source ${pkgId} remains at ${storeDir}.`, {
      ...(error.details === undefined ? {} : { registration: error.details }), ingest: { pkgId, storeDir, status },
    });
  }
}
