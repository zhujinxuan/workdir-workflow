import { z } from "zod";
import type { StoreBlobLocation } from "../schemas/blob-remote.ts";
import { PackageRoleSchema, Sha256PrefixedSchema, TreeEntrySchema } from "../schemas/package.ts";
import { BlobSourceError } from "./blob-read.ts";
import { signRustFsObject } from "./blob-remote.ts";
import { sha256Prefixed } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { readListedRecord } from "./publication.ts";
import { ExactRecordSchema } from "./publication-archive.ts";
import { listObjects, objectVersions, putConditional, readVersioned } from "./publication-objects.ts";
import { recordLocations, type PublicationRemote } from "./publication-remote.ts";
import { RecoveryManifestSchema } from "./record-evidence.ts";

export const CatalogRowSchema = ExactRecordSchema.merge(RecoveryManifestSchema.shape.origin).extend({
  role: PackageRoleSchema, location: TreeEntrySchema.shape.path, sealedAt: z.string().datetime({ offset: true }),
  inputs: RecoveryManifestSchema.shape.inputs, outputs: z.array(TreeEntrySchema).nonempty(), commitSha256: Sha256PrefixedSchema,
}).strict();
export type CatalogRow = z.infer<typeof CatalogRowSchema>;
export interface CatalogResult {
  host: string;
  status: "updated" | "unchanged" | "stale";
  checkedAt: string;
  records?: number;
  reason?: string;
  fallback?: { stale: true; versionId: string; records: number };
}

export function catalogLocation(hostId: string): StoreBlobLocation {
  return { kind: "store", store: "wpkg-packages", path: `${hostId}/index/catalog.jsonl` };
}

function originalPath(origin: { project: string; case: string; dirName: string }) {
  return `${origin.project}/${origin.case}/store/${origin.dirName}`;
}

/** One record per line. A checksum on the first row detects even a clean truncation at a newline. */
function encodeCatalog(rows: CatalogRow[]) {
  const lines = rows.map(jcsStringify);
  const snapshotSha256 = sha256Prefixed(lines.join("\n"));
  lines[0] = jcsStringify({ ...rows[0], snapshotSha256 });
  return lines.join("\n") + "\n";
}

export function parseCatalog(hostId: string, bytes: Uint8Array): CatalogRow[] {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const lines = text.slice(0, -1).split("\n");
    const rows: CatalogRow[] = [];
    let expected: string | undefined;
    for (const line of lines) {
      const raw = JSON.parse(line);
      if (!rows.length) {
        expected = raw.snapshotSha256;
        delete raw.snapshotSha256;
      }
      const row = CatalogRowSchema.parse(raw);
      if (row.hostId !== hostId || row.location !== originalPath(row) || row.recordId <= (rows.at(-1)?.recordId ?? "")) {
        throw new Error("Catalog row out of scope");
      }
      rows.push(row);
    }
    if (text.endsWith("\n") && expected === sha256Prefixed(rows.map(jcsStringify).join("\n"))) return rows;
  } catch { /* Do not include remote JSON or parser diagnostics in CLI errors. */ }
  throw new BlobSourceError("corrupt", "Invalid or incomplete host catalog");
}

/** Also usable by a cold, read-only receiver. Never enumerate archives or read output blobs. */
export async function rebuildCatalog(remote: PublicationRemote, hostId: string): Promise<CatalogRow[]> {
  if (!remote.sources.includes(hostId)) throw new BlobSourceError("invalid_location", "Unconfigured catalog source");
  const commits = await listObjects(remote, { kind: "store", store: "wpkg-packages", path: `${hostId}/publications/` });
  const rows: CatalogRow[] = [];
  for (const location of commits) {
    const hex = /\/([0-9a-f]{64})\.json$/.exec(location.path)?.[1];
    const recordId = `sha256:${hex}`;
    if (!hex || location.path !== recordLocations(hostId, recordId).commit.path) {
      throw new BlobSourceError("corrupt", "Unexpected publication key in host listing");
    }
    const { recovery, manifest, report } = await readListedRecord(remote, hostId, recordId);
    const { origin, inputs, pkgId } = recovery;
    rows.push(CatalogRowSchema.parse({ ...origin, pkgId, recordId, role: manifest.identity.role, location: originalPath(origin),
      sealedAt: manifest.meta.created_at, outputs: manifest.outputs, inputs, commitSha256: report.commit!.sha256 }));
  }
  return rows.sort((a, b) => a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0);
}

export async function previousCatalog(remote: PublicationRemote, hostId: string) {
  if (!remote.sources.includes(hostId)) throw new BlobSourceError("invalid_location", "Unconfigured catalog source");
  const location = catalogLocation(hostId);
  const previous = (await objectVersions(remote, location))[1];
  if (!previous) return undefined;
  const snapshot = await readVersioned(remote, location, previous);
  if (!snapshot) throw new BlobSourceError("missing", "Previous catalog no longer available");
  return { stale: true as const, rows: parseCatalog(hostId, snapshot.bytes), versionId: previous };
}

/** Delete only explicitly superseded versions of this exact catalog. A concurrent CAS can only make them older. */
async function trimCatalog(remote: PublicationRemote, host: string, versions: string[]) {
  for (const id of versions.slice(2)) {
    try {
      const request = await signRustFsObject(remote.writer!, remote.env, catalogLocation(host), { method: "DELETE" }, id);
      const response = await fetch(request);
      await response.body?.cancel().catch(() => {});
      if (response.status === 204) continue;
    } catch { /* Never expose signed transport errors. */ }
    throw new BlobSourceError("unavailable", "Cannot rotate superseded catalog versions");
  }
}

async function syncHost(remote: PublicationRemote, host: string) {
  if (!remote.writer || !remote.sources.includes(host)) throw new BlobSourceError("forbidden", "Catalog source not writable");
  const location = catalogLocation(host);
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await readVersioned(remote, location);
    let previous: CatalogRow[];
    try {
      previous = current ? parseCatalog(host, current.bytes) : [];
    } catch (error) {
      if (!(error instanceof BlobSourceError)) throw error;
      const backup = await previousCatalog(remote, host);
      if (!backup) throw error;
      return { status: "stale" as const, reason: `${error.status}: ${error.message}`,
        fallback: { stale: backup.stale, versionId: backup.versionId, records: backup.rows.length } };
    }
    const rows = await rebuildCatalog(remote, host);
    const records = rows.length;
    const commits = new Map(rows.map(row => [row.recordId, row.commitSha256]));
    if (previous.some(row => commits.get(row.recordId) !== row.commitSha256)) {
      throw new BlobSourceError("corrupt", "Previously indexed publication missing or changed");
    }
    if (!records) return { status: "unchanged" as const, records };
    const candidate = encodeCatalog(rows);
    const unchanged = current && new TextDecoder().decode(current.bytes) === candidate;
    // Native S3 versioning preserves the exact predecessor atomically with the conditional PUT.
    // A second mutable key would lose that predecessor on an interrupted or competing update.
    const versions = await objectVersions(remote, location, !unchanged);
    if (current && !current.versionId) throw new BlobSourceError("unavailable", "Catalog version unavailable for retention");
    if (versions[0] !== current?.versionId) continue;
    await trimCatalog(remote, host, versions);
    if (unchanged) return { status: "unchanged" as const, records };
    const outcome = await putConditional(remote, location, candidate, current?.etag);
    if (outcome === "conflict") continue;
    if (outcome === "forbidden" || outcome === "unsupported") {
      throw new BlobSourceError(outcome === "forbidden" ? "forbidden" : "unavailable", `Conditional catalog update ${outcome}`);
    }
    // Even when the response disappeared, reconcile this exact key before doing anything else.
    const observed = await readVersioned(remote, location);
    if (!observed?.versionId || observed.versionId === current?.versionId) {
      throw new BlobSourceError("unavailable", "Catalog update unconfirmed");
    }
    if (new TextDecoder().decode(observed.bytes) !== candidate) continue;
    const retained = await objectVersions(remote, location);
    if (retained[0] !== observed.versionId) continue;
    if (retained[1] !== current?.versionId) throw new BlobSourceError("corrupt", "Previous catalog not retained");
    await trimCatalog(remote, host, retained);
    return { status: "updated" as const, records };
  }
  throw new BlobSourceError("unavailable", "Concurrent catalog changes; retry on the next Push");
}

export async function syncCatalogs(remote: PublicationRemote, hosts: Iterable<string>): Promise<CatalogResult[]> {
  const results: CatalogResult[] = [];
  for (const host of new Set(hosts)) {
    try {
      const result = await syncHost(remote, host);
      results.push({ host, ...result, checkedAt: new Date().toISOString() });
    } catch (error) {
      const reason = error instanceof BlobSourceError ? `${error.status}: ${error.message}` : "Could not verify all host publications";
      results.push({ host, status: "stale", reason, checkedAt: new Date().toISOString() });
    }
  }
  return results;
}
