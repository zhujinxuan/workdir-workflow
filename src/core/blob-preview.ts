import type { BlobRemoteConfig, StoreBlobLocation } from "../schemas/blob-remote.ts";
import { BlobSourceError, type BlobQuery } from "./blob-read.ts";
import { managedBlobLocation, requestRustFsObject } from "./blob-remote.ts";
import { lookupSharedBlobRecord } from "./blob-shared.ts";

type Env = Readonly<Record<string, string | undefined>>;

function failure(error: BlobSourceError) {
  return { status: error.status, reason: error.message };
}

async function inspectTarget(config: BlobRemoteConfig, env: Env, location: StoreBlobLocation) {
  try {
    const response = await requestRustFsObject(config, env, location, "HEAD");
    const length = response.headers.get("content-length");
    const size = Number(length);
    return {
      location, status: "present" as const,
      ...(length !== null && /^\d+$/.test(length) && Number.isSafeInteger(size) ? { size } : {}),
    };
  } catch (error) {
    if (!(error instanceof BlobSourceError)) throw error;
    if (error.status === "missing") return { location, status: "absent" as const };
    return { location, status: "inaccessible" as const, failure: failure(error) };
  }
}

/** Consult RustFS anew. This is a metadata observation, not a write permission or a content check. */
export async function inspectManagedBlob(config: BlobRemoteConfig, env: Env, query: BlobQuery) {
  const lookup = await lookupSharedBlobRecord(config, env, query);
  const location = managedBlobLocation(config, query);
  const sharedRecord = "error" in lookup
    ? { status: lookup.status, location: lookup.location, failure: failure(lookup.error) }
    : lookup;
  const target = lookup.status === "absent"
    ? await inspectTarget(config, env, location)
    : { status: "not_checked" as const, location };
  const action = target.status === "absent" ? "backfill" as const : "skip" as const;
  const reason = lookup.status === "found" ? "A shared location is registered; no managed copy is planned."
    : "error" in lookup ? `Shared location record ${lookup.status}: ${lookup.error.message}.`
    : target.status === "present" ? "A managed object exists; its contents have not been verified."
    : target.status === "inaccessible" ? `Managed target status is unknown: ${target.failure.reason}.`
    : "The shared record and managed object are absent.";
  return { ...query, checkedAt: new Date().toISOString(), sharedRecord, target, action, reason };
}
