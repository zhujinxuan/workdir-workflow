import { AwsClient } from "aws4fetch";
import { RustFsEndpointSchema, StoreBlobLocationSchema, type BlobRemoteConfig, type StoreBlobLocation } from "../schemas/blob-remote.ts";
import { EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { BlobSourceError, type BlobCandidate, type BlobQuery } from "./blob-read.ts";
import { WpkgError } from "./exit.ts";

type Env = Readonly<Record<string, string | undefined>>;

export function requireBlobRemote(config: BlobRemoteConfig | undefined): BlobRemoteConfig {
  if (config === undefined) {
    throw new WpkgError(EXIT_PRECONDITION, "BLOB_REMOTE_NOT_CONFIGURED", "Configure blobRemote to access the managed RustFS blob store.");
  }
  return config;
}

export function managedBlobLocation(config: BlobRemoteConfig, query: BlobQuery): StoreBlobLocation {
  const hex = query.sha256.slice("sha256:".length);
  return { kind: "store", store: config.managedStore, path: `sha256/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}` };
}

export function resolveRustFsObject(config: BlobRemoteConfig, location: StoreBlobLocation) {
  if (!StoreBlobLocationSchema.safeParse(location).success || !Object.hasOwn(config.stores, location.store)) {
    throw new BlobSourceError("invalid_location", "Expected an exact relative path in a configured RustFS store");
  }
  const store = config.stores[location.store]!;
  return { bucket: store.bucket, key: store.prefix === undefined ? location.path : `${store.prefix}/${location.path}` };
}

export function resolveRustFsCredentials(config: BlobRemoteConfig, env: Env) {
  const names = config.credentials;
  const accessKeyId = env[names.accessKeyIdEnv];
  const secretAccessKey = env[names.secretAccessKeyEnv];
  const sessionToken = names.sessionTokenEnv === undefined ? undefined : env[names.sessionTokenEnv];
  if (!accessKeyId || !secretAccessKey || (names.sessionTokenEnv !== undefined && !sessionToken)) {
    throw new BlobSourceError("forbidden", "Required RustFS credential environment variables are not set");
  }
  return { accessKeyId, secretAccessKey, ...(sessionToken === undefined ? {} : { sessionToken }) };
}

export function resolveRustFsEndpoint(config: BlobRemoteConfig, env: Env): string {
  if (config.endpoint !== undefined) return config.endpoint;
  const endpoint = config.endpointEnv === undefined ? undefined : env[config.endpointEnv];
  if (endpoint === undefined || endpoint === "") {
    throw new BlobSourceError("unavailable", "Required RustFS endpoint environment variable is not set");
  }
  if (!RustFsEndpointSchema.safeParse(endpoint).success) {
    throw new BlobSourceError("unavailable", "RustFS endpoint environment variable must contain an HTTP(S) origin");
  }
  return endpoint;
}

/** Sign an exact path-style S3 request using only the configured credentials. */
export async function signRustFsObject(config: BlobRemoteConfig, env: Env, location: StoreBlobLocation, init: RequestInit, versionId?: string): Promise<Request> {
  const { key, bucket } = resolveRustFsObject(config, location);
  const credentials = resolveRustFsCredentials(config, env);
  const encodedKey = encodeURIComponent(key).replace(/%2F/g, "/")
    .replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const url = new URL(`/${bucket}/${encodedKey}`, resolveRustFsEndpoint(config, env));
  if (versionId !== undefined) url.searchParams.set("versionId", versionId);
  const signer = new AwsClient({ ...credentials, region: config.region, service: "s3", retries: 0 });
  return signer.sign(url, { ...init, redirect: "error" });
}

/** Request exactly one configured object, without following redirects or exposing response bodies in errors. */
export async function requestRustFsObject(config: BlobRemoteConfig, env: Env, location: StoreBlobLocation, method: "GET" | "HEAD", versionId?: string): Promise<Response> {
  let response: Response;
  try {
    const request = await signRustFsObject(config, env, location, { method }, versionId);
    response = await fetch(request, { decompress: false });
  } catch (error) {
    if (error instanceof BlobSourceError) throw error;
    throw new BlobSourceError("unavailable", "Could not reach RustFS");
  }
  if (response.status === 200 && (versionId === undefined || response.headers.get("x-amz-version-id") === versionId)) return response;
  await response.body?.cancel().catch(() => {});
  const status = response.status;
  if (status === 404) throw new BlobSourceError("missing", "Object not found (HTTP 404)");
  if (status === 401 || status === 403) throw new BlobSourceError("forbidden", `RustFS refused read access (HTTP ${status})`);
  throw new BlobSourceError("unavailable", `RustFS did not return the object (HTTP ${status})`);
}

export async function openRustFsBlob(config: BlobRemoteConfig, env: Env, location: StoreBlobLocation): Promise<ReadableStream<Uint8Array>> {
  const response = await requestRustFsObject(config, env, location, "GET");
  if (response.body === null) throw new BlobSourceError("read_error", "RustFS did not return a byte stream");
  return response.body;
}

export function rustFsCandidate(config: BlobRemoteConfig, env: Env, location: StoreBlobLocation): BlobCandidate {
  return { location, async open() { return (await openRustFsBlob(config, env, location)).getReader(); } };
}
