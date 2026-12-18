import type { BlobRemoteConfig, StoreBlobLocation } from "../schemas/blob-remote.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import { EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { BlobSourceError } from "./blob-read.ts";
import { requireBlobRemote, requestRustFsObject, resolveRustFsCredentials, signRustFsObject } from "./blob-remote.ts";
import { rustFsBlobWorkTarget } from "./blob-work.ts";
import type { BlobWorkTarget } from "./blob-work-queue.ts";
import { WpkgError } from "./exit.ts";

export type PublicationEnv = Readonly<Record<string, string | undefined>>;
const packageStore = "wpkg-packages";

/** Keep the existing managed namespace and signing path. A cold reader needs no writer secret. */
export function publicationRemote(config: WpkgConfig, env: PublicationEnv, push = false): PublicationRemote {
  const remote = requireBlobRemote(config.blobRemote);
  const options = config.packageRemote;
  if (!options || (push && (!options.receiverCredentials || !config.hostId))) {
    throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_REMOTE_REQUIRED",
      "Configure packageRemote.sources; Push also requires hostId and explicit packageRemote.receiverCredentials.");
  }
  const target = rustFsBlobWorkTarget(remote, env, remote.managedStore);
  if (!/(^|\/)wpkg-blobs$/.test(target.prefix)) {
    throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_PREFIX_REQUIRED", "The managed store prefix must end in wpkg-blobs.");
  }
  const prefix = target.prefix.replace(/wpkg-blobs$/, packageStore);
  const existing = remote.stores[packageStore];
  if ((existing && (existing.bucket !== target.bucket || existing.prefix !== prefix)) ||
      Object.values(remote.fspBackends ?? {}).some(id => {
        const store = remote.stores[id]!;
        return store.bucket === target.bucket && (!store.prefix || store.prefix === prefix ||
          prefix.startsWith(`${store.prefix}/`) || store.prefix.startsWith(`${prefix}/`));
      })) {
    throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_STORE_CONFLICT", "wpkg-packages must be a distinct sibling of wpkg-blobs, outside archive stores.");
  }
  const stores = { ...remote.stores, [packageStore]: { bucket: target.bucket, prefix } };
  const reader = { ...remote, stores, credentials: options.receiverCredentials ?? remote.credentials };
  const writer = push ? { ...remote, stores } : undefined;
  if (writer) {
    try {
      resolveRustFsCredentials(reader, env);
      resolveRustFsCredentials(writer, env);
    } catch (error) {
      if (!(error instanceof BlobSourceError)) throw error;
      throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_CREDENTIALS_REQUIRED", "Both writer and receiver credentials must be available to Push.");
    }
  }
  return { config, env, reader, writer, sources: options.sources, target };
}
export interface PublicationRemote {
  config: WpkgConfig;
  env: PublicationEnv;
  reader: BlobRemoteConfig;
  writer: BlobRemoteConfig | undefined;
  sources: readonly string[];
  target: BlobWorkTarget;
}

export function recordLocations(hostId: string, recordId: string) {
  const hex = recordId.slice(7);
  const shard = `${hex.slice(0, 2)}/${hex}`;
  const location = (path: string): StoreBlobLocation => ({ kind: "store", store: packageStore, path: `${hostId}/${path}` });
  return { archive: location(`records/${shard}.tar.zst`), commit: location(`publications/${shard}.json`) };
}

export function objectVersion(response: Response) {
  const id = response.headers.get("x-amz-version-id");
  return id && id !== "null" ? { versionId: id } : {};
}

/** Only for small metadata. Outputs go through the streaming Blob verifier. */
export async function readMetadata(remote: PublicationRemote, location: StoreBlobLocation, versionId?: string) {
  const response = await requestRustFsObject(remote.reader, remote.env, location, "GET", versionId);
  try {
    const bytes = await response.bytes();
    return { bytes, ...objectVersion(response), checkedAt: new Date().toISOString() };
  } catch {
    throw new BlobSourceError("read_error", "Incomplete metadata response");
  }
}

/** No retry here: even a lost response requires reconciliation at the original key. */
export async function createObject(writer: BlobRemoteConfig, env: PublicationEnv, location: StoreBlobLocation,
  body: BodyInit, sha256: string) {
  return putObject(writer, env, location, body, sha256, undefined);
}

export async function putObject(writer: BlobRemoteConfig, env: PublicationEnv, location: StoreBlobLocation,
  body: BodyInit, sha256: string, etag: string | undefined) {
  try {
    const condition = etag === undefined ? { "If-None-Match": "*" } : { "If-Match": etag };
    const request = await signRustFsObject(writer, env, location, {
      method: "PUT", body, headers: { ...condition, "X-Amz-Content-Sha256": sha256.slice(7) },
    });
    const response = await fetch(request);
    await response.body?.cancel().catch(() => {});
    if (response.status === 200) return "created";
    if (response.status === 409 || response.status === 412) return "conflict";
    if (response.status === 401 || response.status === 403) return "forbidden";
    if (response.status === 400 || response.status === 405 || response.status === 501) return "unsupported";
  } catch {
    // Transport exceptions and response bodies can contain signed request data.
  }
  return "unknown";
}
