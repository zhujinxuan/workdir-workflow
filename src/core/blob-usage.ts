import type { Sha256Prefixed } from "../schemas/package.ts";
import { openBlobPolicyDb } from "./blob-policy.ts";

const USE_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;

/** One record per digest for this successful operation, independent of its read location. */
export function recordBlobUse(workdirsRoot: string, digests: ReadonlySet<Sha256Prefixed>): void {
  if (digests.size === 0) return;
  const usedAt = Date.now();
  try {
    using db = openBlobPolicyDb(workdirsRoot, "write");
    db.exec(`
      CREATE TABLE IF NOT EXISTS blob_usage_last (
        sha256 TEXT PRIMARY KEY,
        used_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS blob_usage_recent (
        used_at INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        uses INTEGER NOT NULL,
        PRIMARY KEY (used_at, sha256)
      ) WITHOUT ROWID;
    `);
    const last = db.query(`
      INSERT INTO blob_usage_last (sha256, used_at) VALUES (?1, ?2)
      ON CONFLICT (sha256) DO UPDATE SET used_at = max(used_at, excluded.used_at)
    `);
    const recent = db.query(`
      INSERT INTO blob_usage_recent (sha256, used_at, uses) VALUES (?1, ?2, 1)
      ON CONFLICT (used_at, sha256) DO UPDATE SET uses = uses + 1
    `);
    db.transaction(() => {
      for (const digest of digests) {
        last.run(digest, usedAt);
        recent.run(digest, usedAt);
      }
      db.query("DELETE FROM blob_usage_recent WHERE used_at < ?1").run(usedAt - USE_WINDOW_MS);
    }).immediate();
  } catch {
    // Usage only changes rank. A failed write cannot invalidate bytes already delivered.
  }
}
