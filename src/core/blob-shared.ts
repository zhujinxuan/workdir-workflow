import { BLOB_SOURCE_ORDER, type BlobRemoteConfig, type BlobSource, type StoreBlobLocation } from "../schemas/blob-remote.ts";
import { SharedBlobRecordSchema, type SharedBlobRecord } from "../schemas/blob-shared.ts";
import { BlobSourceError, type BlobCandidate, type BlobQuery } from "./blob-read.ts";
import { managedBlobLocation, requestRustFsObject, rustFsCandidate } from "./blob-remote.ts";

type Env = Readonly<Record<string, string | undefined>>;

export function sharedBlobRecordLocation(config: BlobRemoteConfig, query: BlobQuery): StoreBlobLocation {
  return { kind: "store", store: config.managedStore, path: `locations/sha256/${query.sha256.slice("sha256:".length)}.json` };
}

export type SharedBlobRecordLookup = { readonly location: StoreBlobLocation } & (
  | { readonly status: "found"; readonly record: SharedBlobRecord }
  | { readonly status: "absent" }
  | { readonly status: "inaccessible"; readonly error: BlobSourceError }
  | { readonly status: "malformed"; readonly error: BlobSourceError }
);

/** Only an explicit 404 counts as absent. Unknown or invalid records do not authorize writes. */
export async function lookupSharedBlobRecord(config: BlobRemoteConfig, env: Env, query: BlobQuery): Promise<SharedBlobRecordLookup> {
  const location = sharedBlobRecordLocation(config, query);
  let bytes: ArrayBuffer;
  try {
    const response = await requestRustFsObject(config, env, location, "GET");
    bytes = await response.arrayBuffer();
  } catch (error) {
    if (error instanceof BlobSourceError && error.status === "missing") return { status: "absent", location };
    return { status: "inaccessible", location, error: error instanceof BlobSourceError
      ? error : new BlobSourceError("read_error", "Could not read the shared location record") };
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { status: "malformed", location, error: new BlobSourceError("corrupt", "Shared location record is not valid UTF-8 JSON") };
  }
  const record = SharedBlobRecordSchema.safeParse(value);
  if (!record.success) {
    return { status: "malformed", location, error: new BlobSourceError("corrupt", "Expected size and an ordered list of exact relative RustFS store locations") };
  }
  return { status: "found", location, record: record.data };
}

/** Do not look up the record until this source is reached in the caller's order. */
export async function* sharedBlobCandidates(
  config: BlobRemoteConfig, env: Env, query: BlobQuery, accepts?: (location: StoreBlobLocation) => boolean,
): AsyncGenerator<BlobCandidate> {
  const lookup = await lookupSharedBlobRecord(config, env, query);
  switch (lookup.status) {
    case "found":
      for (const location of lookup.record.locations) {
        if (accepts !== undefined && !accepts(location)) continue;
        yield { ...rustFsCandidate(config, env, location), size: lookup.record.size };
      }
      break;
    case "inaccessible":
    case "malformed":
      yield { location: lookup.location, async open() { throw lookup.error; } };
      break;
  }
}

export async function* rustFsBlobCandidates(
  config: BlobRemoteConfig,
  env: Env,
  query: BlobQuery,
  source?: Extract<BlobSource, "shared" | "managed">,
): AsyncGenerator<BlobCandidate> {
  for (const phase of source === undefined ? (config.order ?? BLOB_SOURCE_ORDER) : [source]) {
    switch (phase) {
      case "shared": yield* sharedBlobCandidates(config, env, query); break;
      case "managed": yield rustFsCandidate(config, env, managedBlobLocation(config, query)); break;
    }
  }
}
