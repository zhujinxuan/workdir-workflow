import type { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { Sha256Prefixed } from "../schemas/package.ts";
import { openBlobPolicyDb } from "./blob-policy.ts";

interface CacheChange {
  readonly filename: string;
  readonly grew: boolean;
  readonly initializedDirectory: boolean;
}

// A command may publish/evict many digests. Reconcile only those paths in one
// short transaction, and never make an advisory a condition of publication.
const changes = new Map<string, Map<Sha256Prefixed, CacheChange>>();

export function collectBlobCacheChange(root: string, sha256: Sha256Prefixed, filename: string, grew: boolean, initializedDirectory = false): void {
  const key = path.resolve(root);
  let byDigest = changes.get(key);
  if (byDigest === undefined) changes.set(key, byDigest = new Map());
  byDigest.set(sha256, { filename, grew, initializedDirectory });
}

function hasCacheIndex(db: Database): boolean {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'blob_cache_bytes'").get() !== null;
}

export function omitRetiredBlobFromUsage(db: Database, sha256: Sha256Prefixed): void {
  try {
    if (hasCacheIndex(db)) db.query("DELETE FROM blob_cache_bytes WHERE sha256 = ?").run(sha256);
  } catch {
    // Cache accounting is advisory, never a condition of a safe unlink.
  }
}

export function trackedBlobCacheBytes(root: string): number | undefined {
  try {
    const db = openBlobPolicyDb(root, "read");
    if (db === null) return;
    try {
      if (hasCacheIndex(db)) return db.query<{ bytes: number }, []>("SELECT bytes FROM blob_cache_total").get()?.bytes;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export function flushBlobCacheChanges(scan: (root: string) => readonly { sha256: Sha256Prefixed; size: number }[]) {
  const growth: { root: string; bytes: number }[] = [];
  for (const [root, byDigest] of changes) {
    changes.delete(root);
    try {
      const db = openBlobPolicyDb(root, "write");
      try {
        let grew = false;
        let initializedDirectory = false;
        for (const change of byDigest.values()) {
          grew ||= change.grew;
          initializedDirectory ||= change.initializedDirectory;
        }
        // An older cache has no index. Bootstrap its digest paths only (no
        // package traversal or file reads), outside the short writer lock.
        const baseline = initializedDirectory || hasCacheIndex(db) ? undefined : scan(root);
        const bytes = db.transaction(() => {
          if (!hasCacheIndex(db)) {
            db.exec(`
              CREATE TABLE blob_cache_bytes (sha256 TEXT PRIMARY KEY, bytes INTEGER NOT NULL) STRICT;
              CREATE TABLE blob_cache_total (bytes INTEGER NOT NULL) STRICT;
              INSERT INTO blob_cache_total VALUES (0);
              CREATE TRIGGER blob_cache_add AFTER INSERT ON blob_cache_bytes BEGIN
                UPDATE blob_cache_total SET bytes = bytes + NEW.bytes;
              END;
              CREATE TRIGGER blob_cache_remove AFTER DELETE ON blob_cache_bytes BEGIN
                UPDATE blob_cache_total SET bytes = bytes - OLD.bytes;
              END;
              CREATE TRIGGER blob_cache_resize AFTER UPDATE ON blob_cache_bytes BEGIN
                UPDATE blob_cache_total SET bytes = bytes + NEW.bytes - OLD.bytes;
              END;
            `);
            const seed = db.query("INSERT INTO blob_cache_bytes VALUES (?, ?)");
            for (const entry of baseline ?? []) seed.run(entry.sha256, entry.size);
          }
          const upsert = db.query("INSERT INTO blob_cache_bytes VALUES (?, ?) ON CONFLICT(sha256) DO UPDATE SET bytes = excluded.bytes WHERE bytes != excluded.bytes");
          const remove = db.query("DELETE FROM blob_cache_bytes WHERE sha256 = ?");
          for (const [sha256, { filename }] of byDigest) {
            const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
            if (stat?.isFile()) upsert.run(sha256, stat.size);
            else remove.run(sha256);
          }
          return db.query<{ bytes: number }, []>("SELECT bytes FROM blob_cache_total").get()!.bytes;
        }).immediate();
        if (grew) growth.push({ root, bytes });
      } finally {
        db.close();
      }
    } catch {
      // A corrupt or inaccessible advisory index does not stop cache growth;
      // status and confirmation always measure actual digest files instead.
    }
  }
  return growth;
}
