import type { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { openLocalCacheDb } from "./blob-policy.ts";
import { BlobSourceError } from "./blob-read.ts";
import { requestRustFsObject } from "./blob-remote.ts";
import { expandHomePath, getBlobStoreRoot } from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { sha256Hex } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { catalogLocation, parseCatalog, previousCatalog, rebuildCatalog, type CatalogRow } from "./publication-catalog.ts";
import { readVersioned } from "./publication-objects.ts";
import { objectVersion, type PublicationRemote } from "./publication-remote.ts";

interface Basis {
  generation: number;
  versionId: string | null;
  etag: string | null;
  syncedAt: string | null;
  basis: "catalog" | "commits" | "previous";
}

export function openDiscoveryIndex(remote: PublicationRemote, cwd: string, offline: boolean) {
  const { config, reader } = remote;
  const root = path.resolve(cwd, expandHomePath(config.defaultRoot));
  const file = `catalog-${sha256Hex(jcsStringify(remote.target))}.sqlite`;
  const indexPath = path.join(getBlobStoreRoot(root), file);
  const mounts = [reader.mountBinding?.root, config.mirrors?.rustfsRoot, config.projectSync?.root];
  if (/^[/\\]{2}/.test(root) || mounts.some(dir => {
    if (!dir) return false;
    const rel = path.relative(path.resolve(cwd, expandHomePath(dir)), indexPath);
    return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`);
  })) throw new WpkgError(EXIT_PRECONDITION, "DISCOVERY_INDEX_NOT_LOCAL", "Use a local workdirs root outside shared mounts.");
  assertNotFrozenLegacy([indexPath], cwd);
  if (!offline) fs.mkdirSync(root, { recursive: true });
  const db = openLocalCacheDb(root, offline ? "read" : "write", file);
  try {
    if (db && !offline) db.exec(`
      CREATE TABLE IF NOT EXISTS sync (host TEXT PRIMARY KEY, generation INTEGER NOT NULL, versionId TEXT, etag TEXT,
        syncedAt TEXT, basis TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS records (host TEXT, record TEXT, pkg TEXT NOT NULL, project TEXT NOT NULL,
        caseName TEXT NOT NULL, role TEXT NOT NULL, location TEXT NOT NULL, sealed INTEGER NOT NULL,
        digest TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(host, record)) STRICT;
      CREATE INDEX IF NOT EXISTS by_pkg ON records(host, pkg);
      CREATE INDEX IF NOT EXISTS by_project ON records(host, project, caseName);
      CREATE TABLE IF NOT EXISTS titles (project TEXT, pkg TEXT, title TEXT, checkedAt TEXT NOT NULL,
        PRIMARY KEY(project, pkg)) STRICT;`);
    return { db, indexPath };
  } catch (error) { db?.close(); throw error; }
}

function basis(db: Database, host: string) {
  return db.query<Basis, [string]>("SELECT generation, versionId, etag, syncedAt, basis FROM sync WHERE host=?").get(host);
}

async function observe(remote: PublicationRemote, host: string, prior: Basis | null) {
  const location = catalogLocation(host);
  let head: Response;
  try {
    head = await requestRustFsObject(remote.reader, remote.env, location, "HEAD");
  } catch (error) {
    if (!(error instanceof BlobSourceError) || error.status !== "missing") throw error;
    return { basis: "commits" as const, rows: await rebuildCatalog(remote, host), versionId: null, etag: null };
  }
  const etag = head.headers.get("etag");
  const versionId = objectVersion(head).versionId ?? null;
  if (prior?.basis === "catalog" && prior.versionId === versionId && prior.etag === etag && etag) {
    return { basis: "catalog" as const, rows: undefined, versionId, etag };
  }
  const current = await readVersioned(remote, location);
  if (!current || current.etag !== etag || (current.versionId ?? null) !== versionId) {
    throw new BlobSourceError("read_error", "Catalog changed while downloading");
  }
  return { basis: "catalog" as const, rows: parseCatalog(host, current.bytes), versionId, etag };
}

interface Candidate extends Pick<Basis, "basis" | "versionId" | "etag"> { rows: CatalogRow[] | undefined }

/** No network under SQLite locks. A late refresh cannot install data on top of someone else's observation. */
function publish(db: Database, host: string, prior: Basis | null, candidate: Candidate) {
  const { rows, versionId, etag } = candidate;
  db.transaction(() => {
    if (basis(db, host)?.generation !== prior?.generation) throw new BlobSourceError("read_error", "Concurrent refresh");
    if (rows) {
      const previous = db.query<{ record: string; digest: string }, [string]>("SELECT record, digest FROM records WHERE host=?").all(host);
      const known = new Map(previous.map(entry => [entry.record, entry.digest]));
      const insert = db.query("INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const row of rows) {
        if (known.get(row.recordId) === row.commitSha256) {
          known.delete(row.recordId);
          continue;
        }
        if (known.has(row.recordId)) throw new BlobSourceError("corrupt", "Catalog changed an immutable publication");
        insert.run(host, row.recordId, row.pkgId, row.project, row.case, row.role, row.location,
          Date.parse(row.sealedAt), row.commitSha256, JSON.stringify(row));
      }
      if (known.size) throw new BlobSourceError("corrupt", "Catalog omits prior publications");
    }
    db.query("INSERT OR REPLACE INTO sync VALUES (?, ?, ?, ?, ?, ?)").run(host, (prior?.generation ?? 0) + 1,
      versionId, etag, candidate.basis === "previous" ? null : new Date().toISOString(), candidate.basis);
  }).immediate();
}

export interface Refresh {
  status: "refreshed" | "unchanged" | "rebuilt" | "stale";
  reason: string | null;
}

export async function refreshSource(remote: PublicationRemote, db: Database, host: string): Promise<Refresh> {
  const prior = basis(db, host);
  try {
    const candidate = await observe(remote, host, prior);
    publish(db, host, prior, candidate);
    return { status: candidate.basis === "commits" ? "rebuilt" : candidate.rows ? "refreshed" : "unchanged", reason: null };
  } catch (error) {
    if (error instanceof WpkgError) return { status: "stale", reason: error.code };
    if (!(error instanceof BlobSourceError)) throw error;
    const reason = `${error.status}: ${error.message}`;
    if (!prior && (error.status === "read_error" || error.status === "corrupt")) {
      try {
        const backup = await previousCatalog(remote, host);
        if (backup) publish(db, host, prior, { ...backup, etag: null, basis: "previous" });
      } catch (fallbackError) {
        if (!(fallbackError instanceof BlobSourceError)) throw fallbackError;
      }
    }
    return { status: "stale", reason };
  }
}

export function indexedSource(db: Database | null, hostId: string, refresh?: Refresh) {
  const info = db && basis(db, hostId);
  return { hostId, status: refresh?.status ?? "offline", stale: !refresh || !!refresh.reason,
    reason: refresh ? refresh.reason : "offline requested", basis: info?.basis ?? null,
    versionId: info?.versionId ?? null, etag: info?.etag ?? null, syncedAt: info?.syncedAt ?? null };
}
