import { DOMParser, type Element } from "@xmldom/xmldom";
import { AwsClient } from "aws4fetch";
import type { StoreBlobLocation } from "../schemas/blob-remote.ts";
import { BlobSourceError } from "./blob-read.ts";
import { requestRustFsObject, resolveRustFsCredentials, resolveRustFsEndpoint, resolveRustFsObject } from "./blob-remote.ts";
import { sha256Prefixed } from "./hash.ts";
import { objectVersion, putObject, type PublicationRemote } from "./publication-remote.ts";

/** A missing object is the only valid basis for If-None-Match. Weak ETags cannot guard replacements. */
export async function readVersioned(remote: PublicationRemote, location: StoreBlobLocation, versionId?: string) {
  try {
    const response = await requestRustFsObject(remote.reader, remote.env, location, "GET", versionId);
    const etag = response.headers.get("etag");
    const version = objectVersion(response);
    if (!etag || !/^"[!#-~]+"$/.test(etag) || (versionId && versionId !== version.versionId)) {
      await response.body?.cancel().catch(() => {});
      throw new BlobSourceError("corrupt", "Missing strong ETag or mismatched object version");
    }
    return { bytes: await response.bytes(), etag, ...version };
  } catch (error) {
    if (!(error instanceof BlobSourceError)) throw new BlobSourceError("read_error", "Incomplete versioned metadata");
    if (error.status !== "missing") throw error;
    return undefined;
  }
}

export async function putConditional(remote: PublicationRemote, location: StoreBlobLocation,
  body: string, etag: string | undefined) {
  if (!remote.writer) return "forbidden";
  if (etag !== undefined && !/^"[!#-~]+"$/.test(etag)) return "unsupported";
  return putObject(remote.writer, remote.env, location, body, sha256Prefixed(body), etag);
}

function malformed(): never {
  throw new BlobSourceError("corrupt", "Invalid or incomplete S3 listing");
}

function field(parent: Element, tag: string) {
  const items = parent.getElementsByTagName(tag);
  const node = items.item(0);
  if (items.length !== 1 || node?.parentNode !== parent || !node.textContent) malformed();
  return node.textContent;
}

async function bucketXml(remote: PublicationRemote, bucket: string, params: Record<string, string>, tag: string) {
  const { reader, env } = remote;
  const url = new URL(`/${bucket}`, resolveRustFsEndpoint(reader, env));
  url.search = new URLSearchParams(params).toString();
  const client = new AwsClient({ ...resolveRustFsCredentials(reader, env), region: reader.region, service: "s3", retries: 0 });
  let text: string;
  try {
    const response = await fetch(await client.sign(url, { redirect: "error" }), { decompress: false });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new BlobSourceError([401, 403].includes(response.status) ? "forbidden" : "unavailable",
        `S3 refused ${tag} (HTTP ${response.status})`);
    }
    text = new TextDecoder("utf-8", { fatal: true }).decode(await response.bytes());
  } catch (error) {
    if (error instanceof BlobSourceError) throw error;
    throw new BlobSourceError("unavailable", `Could not read ${tag}`);
  }
  try {
    if (text.includes("<!DOCTYPE")) malformed();
    const root = new DOMParser({ onError: malformed }).parseFromString(text, "application/xml").documentElement;
    if (!root || root.tagName !== tag) malformed();
    if (params.prefix && (field(root, "Name") !== bucket || field(root, "Prefix") !== params.prefix)) malformed();
    return root;
  } catch { malformed(); }
}

/** Receiver-scoped ListObjectsV2. Never return a partial page set or accept a key from another namespace. */
export async function listObjects(remote: PublicationRemote, prefix: StoreBlobLocation): Promise<StoreBlobLocation[]> {
  const path = prefix.path.replace(/\/$/, "");
  const { bucket, key } = resolveRustFsObject(remote.reader, { ...prefix, path });
  const params: Record<string, string> = { "list-type": "2", prefix: `${key}/` };
  const results: StoreBlobLocation[] = [];
  const tokens = new Set<string>();
  const seen = new Set<string>();
  for (;;) {
    const root = await bucketXml(remote, bucket, params, "ListBucketResult");
    const entries = root.getElementsByTagName("Contents");
    if (field(root, "KeyCount") !== String(entries.length) || root.getElementsByTagName("CommonPrefixes").length) malformed();
    for (const entry of Array.from(entries)) {
      const name = field(entry, "Key");
      if (!name.startsWith(`${key}/`) || seen.has(name)) malformed();
      seen.add(name);
      const location = { ...prefix, path: path + name.slice(key.length) };
      resolveRustFsObject(remote.reader, location);
      results.push(location);
    }
    const more = field(root, "IsTruncated");
    if (more === "false") return results;
    if (more !== "true" || !entries.length) malformed();
    const next = field(root, "NextContinuationToken");
    if (tokens.has(next)) malformed();
    tokens.add(next);
    params["continuation-token"] = next;
  }
}

/** Exact-key history, newest first. Unexpected delete markers or truncated history make rotation unsafe. */
export async function objectVersions(remote: PublicationRemote, location: StoreBlobLocation, requireEnabled = false) {
  const { bucket, key } = resolveRustFsObject(remote.reader, location);
  if (requireEnabled) {
    const config = await bucketXml(remote, bucket, { versioning: "" }, "VersioningConfiguration");
    if (config.getElementsByTagName("Status").item(0)?.textContent !== "Enabled") {
      throw new BlobSourceError("unavailable", "Catalog retention requires enabled S3 versioning");
    }
  }
  const root = await bucketXml(remote, bucket, { versions: "", prefix: key }, "ListVersionsResult");
  if (field(root, "IsTruncated") !== "false" || root.getElementsByTagName("DeleteMarker").length) malformed();
  const ids: string[] = [];
  for (const item of Array.from(root.getElementsByTagName("Version"))) {
    if (field(item, "Key") !== key) continue;
    const id = field(item, "VersionId");
    if (id === "null" || ids.includes(id) || field(item, "IsLatest") !== String(!ids.length)) malformed();
    ids.push(id);
  }
  return ids;
}
