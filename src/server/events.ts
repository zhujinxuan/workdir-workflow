import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface EventRecord {
  id: number;
  ts: string;
  workdir: string;
  step: string | null;
  kind: string;
  detail: string | null;
}

const PRUNE_DAYS = 90;

/**
 * Open (creating if needed) the events store and prune events older than 90 days.
 * Table: events(id INTEGER PRIMARY KEY, ts TEXT, workdir TEXT, step TEXT, kind TEXT, detail TEXT)
 */
export function openEvents(dbPath: string, now: Date = new Date()): Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath, { create: true });
  db.run(`CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    ts TEXT NOT NULL,
    workdir TEXT NOT NULL,
    step TEXT,
    kind TEXT NOT NULL,
    detail TEXT
  )`);
  const cutoff = new Date(now.getTime() - PRUNE_DAYS * 86_400_000).toISOString();
  db.run('DELETE FROM events WHERE ts < ?', [cutoff]);
  return db;
}

/** Append an event; returns the stored record (used by touch/meta + SSE broadcast). */
export function appendEvent(
  db: Database,
  e: { workdir: string; step?: string | null; kind: string; detail?: string | null; ts?: string },
): EventRecord {
  const ts = e.ts ?? new Date().toISOString();
  db.run('INSERT INTO events (ts, workdir, step, kind, detail) VALUES (?, ?, ?, ?, ?)', [
    ts,
    e.workdir,
    e.step ?? null,
    e.kind,
    e.detail ?? null,
  ]);
  const row: unknown = db.query('SELECT last_insert_rowid() AS id').get();
  if (row === null || typeof row !== 'object' || !('id' in row) || typeof row.id !== 'number') {
    throw new Error('failed to read inserted event id');
  }
  return { id: row.id, ts, workdir: e.workdir, step: e.step ?? null, kind: e.kind, detail: e.detail ?? null };
}

/** Newest-first event feed with optional since cutoff (ISO) and limit. */
export function recentEvents(db: Database, opts: { since?: string; limit?: number } = {}): EventRecord[] {
  const limit = opts.limit ?? 100;
  if (opts.since) {
    return db
      .query('SELECT id, ts, workdir, step, kind, detail FROM events WHERE ts >= ? ORDER BY ts DESC LIMIT ?')
      .all(opts.since, limit) as EventRecord[];
  }
  return db
    .query('SELECT id, ts, workdir, step, kind, detail FROM events ORDER BY ts DESC LIMIT ?')
    .all(limit) as EventRecord[];
}

/** Latest real-activity timestamp per workdir. `rescanned` is bookkeeping (migration,
 *  manual refresh) and never counts as activity — otherwise a migrate --all would
 *  make every dormant workdir look alive for a week. */
export function latestTsByWorkdir(db: Database): Map<string, string> {
  const map = new Map<string, string>();
  const rows = db
    .query("SELECT workdir, MAX(ts) AS ts FROM events WHERE kind != 'rescanned' GROUP BY workdir")
    .all() as Array<{ workdir: string; ts: string | null }>;
  for (const r of rows) {
    if (r.ts !== null) map.set(r.workdir, r.ts);
  }
  return map;
}

export function eventsFor(db: Database, workdir: string): EventRecord[] {
  return db
    .query('SELECT id, ts, workdir, step, kind, detail FROM events WHERE workdir = ? ORDER BY ts DESC')
    .all(workdir) as EventRecord[];
}
