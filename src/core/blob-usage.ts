import type { Sha256Prefixed } from "../schemas/package.ts";
import { openBlobPolicyDb } from "./blob-policy.ts";

const USE_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;

interface BlobUse {
  readonly uses: number;
  readonly lastUsedAt: number;
}

export function readBlobUse(workdirsRoot: string, now: number): {
  readonly history: "none" | "available" | "unavailable";
  readonly byDigest: ReadonlyMap<Sha256Prefixed, BlobUse>;
} {
  try {
    using db = openBlobPolicyDb(workdirsRoot, "read");
    if (db === null || db.query(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'blob_usage_last'",
    ).get() === null) {
      return { history: "none", byDigest: new Map() };
    }
    const byDigest = new Map<Sha256Prefixed, BlobUse>();
    const query = db.query<BlobUse & { sha256: Sha256Prefixed }, [number, number]>(`
      SELECT last.sha256, last.used_at AS lastUsedAt, coalesce(recent.uses, 0) AS uses
      FROM blob_usage_last AS last
      LEFT JOIN (
        SELECT sha256, sum(uses) AS uses FROM blob_usage_recent
        WHERE used_at BETWEEN ?1 AND ?2 GROUP BY sha256
      ) AS recent ON recent.sha256 = last.sha256
    `);
    for (const row of query.iterate(now - USE_WINDOW_MS, now)) {
      if (!Number.isSafeInteger(row.lastUsedAt) || Math.abs(row.lastUsedAt) > 8_640_000_000_000_000 ||
          !Number.isSafeInteger(row.uses) || row.uses < 0) {
        return { history: "unavailable", byDigest: new Map() };
      }
      byDigest.set(row.sha256, row);
    }
    return { history: "available", byDigest };
  } catch {
    // Broken usage metadata may change order only, never eligibility.
    return { history: "unavailable", byDigest: new Map() };
  }
}

function assignAverageRanks<T>(rows: T[], value: (row: T) => number, setRank: (row: T, rank: number) => void): void {
  rows.sort((a, b) => value(a) - value(b));
  for (let start = 0; start < rows.length;) {
    const tiedValue = value(rows[start]!);
    let end = start + 1;
    while (end < rows.length && value(rows[end]!) === tiedValue) end++;
    const rank = (start + 1 + end) / 2;
    for (let i = start; i < end; i++) setRank(rows[i]!, rank);
    start = end;
  }
}

export function rankBlobsByUse<T extends { readonly sha256: Sha256Prefixed; readonly mtimeMs: number }>(
  workdirsRoot: string,
  eligibleBlobs: readonly T[],
  now: number,
) {
  const { history, byDigest } = readBlobUse(workdirsRoot, now);
  const ranked = eligibleBlobs.map(blob => {
    const use = byDigest.get(blob.sha256);
    return {
      blob,
      usesInLast30Days: use?.uses ?? 0,
      lastUsedAtMs: use?.lastUsedAt ?? blob.mtimeMs,
      lastUsedSource: use === undefined ? "mtime" as const : "usage" as const,
      frequencyRank: 0,
      recencyRank: 0,
      score: 0,
    };
  });
  assignAverageRanks(ranked, row => row.usesInLast30Days, (row, rank) => { row.frequencyRank = rank; });
  assignAverageRanks(ranked, row => row.lastUsedAtMs, (row, rank) => {
    row.recencyRank = rank;
    row.score = row.frequencyRank + rank;
  });
  ranked.sort((a, b) => a.score - b.score || a.lastUsedAtMs - b.lastUsedAtMs ||
    (a.blob.sha256 < b.blob.sha256 ? -1 : a.blob.sha256 > b.blob.sha256 ? 1 : 0));
  return { history, ranked };
}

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
