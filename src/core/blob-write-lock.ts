import type { BlobRemoteConfig, StoreBlobLocation } from "../schemas/blob-remote.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { describeBlobLocation, type BlobQuery } from "./blob-read.ts";
import { signRustFsObject } from "./blob-remote.ts";
import { WpkgError } from "./exit.ts";

type Env = Readonly<Record<string, string | undefined>>;

async function requestLock(config: BlobRemoteConfig, env: Env, location: StoreBlobLocation, init: RequestInit) {
  const response = await fetch(await signRustFsObject(config, env, location, init));
  await response.body?.cancel().catch(() => {});
  return response;
}

/** The lock covers both immutable object keys. Never expire or take over another owner's lock. */
export async function withBlobWriteLock<T extends { readonly status: string }>(
  config: BlobRemoteConfig, env: Env, query: BlobQuery, write: () => Promise<T>,
): Promise<T> {
  const lockLocation: StoreBlobLocation = { kind: "store", store: config.managedStore, path: `locks/sha256/${query.sha256.slice("sha256:".length)}` };
  const address = describeBlobLocation(lockLocation);
  const details = { sha256: query.sha256, lockLocation };
  const manualCheck = "If the lock remains, inspect it manually and clear it only after confirming no write is in progress.";
  const owner = crypto.randomUUID();
  let created: Response;
  try {
    created = await requestLock(config, env, lockLocation, {
      method: "PUT",
      headers: {
        "Content-Type": "text/plain",
        "If-None-Match": "*",
        "X-Amz-Content-Sha256": new Bun.CryptoHasher("sha256").update(owner).digest("hex"),
      },
      body: owner,
    });
  } catch {
    throw new WpkgError(EXIT_PRECONDITION, "BLOB_WRITE_LOCK_UNAVAILABLE",
      `Could not confirm the RustFS write lock at ${address}. No blob or location write was attempted. ${manualCheck}`, details);
  }
  if (created.status === 409 || created.status === 412) {
    throw new WpkgError(EXIT_PRECONDITION, "BLOB_WRITE_LOCK_BUSY",
      `RustFS refused exclusive ownership of the write lock at ${address} (HTTP ${created.status}). Retry after the active write finishes. ${manualCheck}`, details);
  }
  const etag = created.headers.get("etag");
  if (created.status !== 200 || etag === null || !/^"[\x21\x23-\x7e]+"$/.test(etag)) {
    const reason = created.status === 200 ? "missing a usable owner ETag" : `HTTP ${created.status}`;
    throw new WpkgError(EXIT_PRECONDITION, "BLOB_WRITE_LOCK_UNAVAILABLE",
      `Could not safely acquire the RustFS write lock at ${address} (${reason}). No blob or location write was attempted. ${manualCheck}`, details);
  }

  let result: T | undefined;
  let writeError: unknown;
  try {
    result = await write();
    return result;
  } catch (error) {
    writeError = error;
    throw error;
  } finally {
    // The server must compare the exact creation ETag; never issue an unconditional DELETE.
    let released: Response | undefined;
    try {
      released = await requestLock(config, env, lockLocation, { method: "DELETE", headers: { "If-Match": etag } });
    } catch {
      // The request outcome is unknown; do not retry or try to reclaim the lock.
    }
    if (released?.status !== 204) {
      const reason = released === undefined ? "outcome unknown" : `HTTP ${released.status}`;
      const message = `Could not confirm release of the RustFS write lock at ${address} (${reason}). ${manualCheck}`;
      if (writeError instanceof WpkgError) {
        throw new WpkgError(writeError.exitCode, writeError.code, `${writeError.message} ${message}`, writeError.details);
      }
      const outcome = result === undefined ? "No write outcome was reported." : `The write operation reported ${result.status}.`;
      throw new WpkgError(EXIT_IO_OR_CORRUPT, "BLOB_WRITE_LOCK_RELEASE_FAILED", `${outcome} ${message}`,
        { ...details, ...(result === undefined ? {} : { writeResult: result }) });
    }
  }
}
