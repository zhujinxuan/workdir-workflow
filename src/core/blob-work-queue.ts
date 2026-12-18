import type { Database } from "bun:sqlite";
import path from "node:path";
import { z } from "zod";
import { BlobWorkIntentSchema, BlobWorkObservationSchema, BlobWorkTargetSchema, BlobWorkTaskSchema } from "../schemas/blob-work.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import { Sha256PrefixedSchema, type Sha256Prefixed } from "../schemas/package.ts";
import { omitRetiredBlobFromUsage } from "./blob-cache-usage.ts";
import { BLOBS_DIR_NAME, openBlobPolicyDb } from "./blob-policy.ts";
import { WpkgError } from "./exit.ts";
import { tryAcquireFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";

export type BlobWorkTarget = z.infer<typeof BlobWorkTargetSchema>;
export type BlobWorkIntent = z.infer<typeof BlobWorkIntentSchema>;
export type BlobWorkTask = z.infer<typeof BlobWorkTaskSchema>;

type BlobWorkFinish = { readonly state: "uploaded_unverified" | "verified" | "registered" | "completed"; readonly result?: unknown };
type WorkCheckpoint = (result: unknown, payload?: unknown) => void;
export type BlobWorkHandler = (task: BlobWorkTask, noteUpload: (result: unknown) => void, checkpoint: WorkCheckpoint) => Promise<BlobWorkFinish>;

const INCOMPLETE = "state IN ('pending', 'running', 'failed', 'conflict', 'uploaded_unverified')";
const RUNNABLE = "state = 'pending'";
export const PRUNE_WORK_KIND = "prune";
// Ordinary work without a receipt and an explicit in-progress retry may
// still need local bytes. A settled upload receipt cannot authorize prune.
const PROTECTS_SOURCE = `kind = 'backfill' AND ${INCOMPLETE} AND (result IS NULL OR state = 'running')`;
const OBSERVATION_COLUMNS = `id AS taskId, kind, target, sha256, size,
  state, queued_at AS queuedAt, updated_at AS updatedAt, attempts, result, error`;
const COLUMNS = `${OBSERVATION_COLUMNS}, work_key AS key, payload`;

function hasWorkTable(db: Database): boolean {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'blob_work'").get() !== null;
}

const EncodedWork = z.object({
  target: z.string(), payload: z.string().optional(), result: z.string().nullable(), error: z.string().nullable(),
}).passthrough();

function parseWork<T>(row: unknown, parse: (value: z.infer<typeof EncodedWork>) => T): T {
  try {
    return parse(EncodedWork.parse(row));
  } catch (error) {
    if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
    const field = error instanceof z.ZodError ? error.issues[0]?.path.join(".") : undefined;
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "INVALID_BLOB_WORK",
      `Refused malformed durable blob work${field ? ` at ${field}` : ""}.`);
  }
}

function decodeTask(row: unknown): BlobWorkTask {
  return parseWork(row, ({ target, payload, result, error, ...fields }) => BlobWorkTaskSchema.parse({
    ...fields, target: JSON.parse(target), payload: JSON.parse(payload!),
    result: result === null ? null : JSON.parse(result), error: error === null ? null : JSON.parse(error),
  }));
}

function decodeObservation(row: unknown) {
  return parseWork(row, ({ target, result, error, ...fields }) => BlobWorkObservationSchema.parse({
    ...fields, target: JSON.parse(target), result: result === null ? null : JSON.parse(result),
    error: error === null ? null : JSON.parse(error),
    retryable: fields.kind !== PRUNE_WORK_KIND && (fields.state === "failed" || fields.state === "conflict" ||
      fields.state === "uploaded_unverified"),
  }));
}

function writeWorkDb<T>(root: string, run: (db: Database) => T): T {
  const db = openBlobPolicyDb(root, "write");
  try {
    return run(db);
  } finally {
    db.close();
  }
}

/** Accept local intent; target identity excludes aliases and all credentials. */
export function enqueueBlobWork(root: string, input: BlobWorkIntent) {
  const intent = BlobWorkIntentSchema.parse(input);
  return writeWorkDb(root, db => db.transaction(() => {
    if (!hasWorkTable(db)) db.exec(`
      CREATE TABLE blob_work (
        id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL, work_key TEXT NOT NULL, target TEXT NOT NULL,
        sha256 TEXT, size INTEGER, payload TEXT NOT NULL, state TEXT NOT NULL, queued_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, result TEXT, error TEXT
      ) STRICT;
      CREATE UNIQUE INDEX blob_work_incomplete ON blob_work (kind, work_key, target) WHERE ${INCOMPLETE};
      CREATE INDEX blob_work_upload_sources ON blob_work (sha256) WHERE ${PROTECTS_SOURCE};
      CREATE INDEX blob_work_runnable ON blob_work (kind, queued_at, id) WHERE ${RUNNABLE};
    `);
    const target = JSON.stringify(intent.target);
    const existing = db.query(`SELECT ${COLUMNS} FROM blob_work
      WHERE kind = ? AND work_key = ? AND target = ? AND ${intent.kind === PRUNE_WORK_KIND ? "1" : INCOMPLETE}`).get(intent.kind, intent.key, target);
    if (existing !== null) {
      const task = decodeTask(existing);
      if (intent.size !== null && task.size !== null && intent.size !== task.size) {
        throw new WpkgError(EXIT_USAGE_OR_FREEZE, "BLOB_WORK_SIZE_CONFLICT",
          `Work ${task.taskId} already requires a different byte count.`, { taskId: task.taskId });
      }
      // Never change constraints after a worker could have already claimed the task.
      if (intent.size !== null && task.size === null) {
        if (task.attempts !== 0) {
          throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_SIZE_UNBOUND",
            `Work ${task.taskId} already started without a size constraint. Omit --size to reuse it.`, { taskId: task.taskId });
        }
        db.query("UPDATE blob_work SET size = ?, updated_at = ? WHERE id = ?").run(intent.size, new Date().toISOString(), task.taskId);
      }
      return { taskId: task.taskId, received: true as const, state: task.state, reused: true };
    }
    const taskId = crypto.randomUUID();
    const now = new Date().toISOString();
    db.query(`INSERT INTO blob_work (id, kind, work_key, target, sha256, size, payload, state, queued_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(taskId, intent.kind, intent.key, target, intent.sha256, intent.size, JSON.stringify(intent.payload ?? null), now, now);
    return { taskId, received: true as const, state: "pending" as const, reused: false };
  }).immediate());
}

export function listBlobWork(root: string) {
  const db = openBlobPolicyDb(root, "read");
  if (db === null) return [];
  try {
    // Status observes progress, not the potentially large authorized candidate snapshot.
    return hasWorkTable(db) ? db.query(`SELECT ${OBSERVATION_COLUMNS} FROM blob_work ORDER BY queued_at, id`).all().map(decodeObservation) : [];
  } finally {
    db.close();
  }
}

/** Unlike status, retirement recovery needs the exact authorized candidate and checkpoint together. */
export function readUnfinishedPrune(root: string) {
  const db = openBlobPolicyDb(root, "read");
  if (!db) return;
  try {
    if (!hasWorkTable(db)) return;
    const row = db.query(`SELECT ${COLUMNS} FROM blob_work WHERE kind = ? AND ${INCOMPLETE} ORDER BY rowid DESC LIMIT 1`).get(PRUNE_WORK_KIND);
    if (row) {
      const task = decodeTask(row);
      if (task.kind === "prune") return task;
    }
  } finally {
    db.close();
  }
}

export function latestPruneWork(root: string) {
  const db = openBlobPolicyDb(root, "read");
  if (db === null) return null;
  try {
    return hasWorkTable(db)
      ? db.query<Pick<BlobWorkTask, "taskId" | "state">, [string]>(
        "SELECT id AS taskId, state FROM blob_work WHERE kind = ? ORDER BY rowid DESC LIMIT 1",
      ).get(PRUNE_WORK_KIND)
      : null;
  } finally {
    db.close();
  }
}

export function readBlobWorkProtectedDigests(root: string): ReadonlySet<Sha256Prefixed> {
  const db = openBlobPolicyDb(root, "read");
  const digests = new Set<Sha256Prefixed>();
  if (db === null) return digests;
  try {
    if (hasWorkTable(db)) {
      for (const row of db.query<{ sha256: string }, []>(`SELECT DISTINCT sha256 FROM blob_work WHERE ${PROTECTS_SOURCE}`).all()) {
        digests.add(Sha256PrefixedSchema.parse(row.sha256));
      }
    }
    return digests;
  } finally {
    db.close();
  }
}

/** Linearize local unlinks with accepting new work, even if the queue did not exist before verification. */
export function withBlobWorkPruneGuard(root: string, sha256: Sha256Prefixed, unlink: () => true | undefined): boolean {
  return writeWorkDb(root, db => db.transaction(() => {
    if (hasWorkTable(db) && db.query(`SELECT 1 FROM blob_work WHERE sha256 = ? AND ${PROTECTS_SOURCE} LIMIT 1`).get(sha256) !== null) return false;
    if (unlink()) omitRetiredBlobFromUsage(db, sha256);
    return true;
  }).immediate());
}

function assertRetryableWork(db: Database, taskId: string, handlers: Readonly<Record<string, BlobWorkHandler>>): void {
  const row = db.query(`SELECT ${COLUMNS} FROM blob_work WHERE id = ?`).get(taskId);
  if (row === null) throw unknownTask(taskId);
  const task = decodeTask(row);
  if (task.kind === PRUNE_WORK_KIND || !Object.hasOwn(handlers, task.kind) || task.state === "verified" || task.state === "registered" || task.state === "completed") {
    throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_NOT_RETRYABLE", `Work ${taskId} cannot be retried (${task.state}).`, { taskId });
  }
}

function unknownTask(taskId: string) {
  return new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_NOT_FOUND", `No local blob work with task ID ${taskId}.`, { taskId });
}

/** A kernel-owned lock lets only one worker run per root, without keeping a SQLite transaction
 * open across network operations. On interruption the OS releases it and checkpoints survive. */
export async function drainBlobWork(root: string, handlers: Readonly<Record<string, BlobWorkHandler>>, retry?: string, onlyTask?: string) {
  const tasks: BlobWorkTask[] = [];
  if (retry !== undefined && !z.string().uuid().safeParse(retry).success) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "BLOB_WORK_INVALID_ID", "Expected a task ID from a blob work receipt.");
  }
  const read = openBlobPolicyDb(root, "read");
  if (read === null) {
    if (retry !== undefined) throw unknownTask(retry);
    return { state: "drained" as const, tasks };
  }
  read.close();
  const lockPath = path.join(root, BLOBS_DIR_NAME, "work.lock");
  assertNotFrozenLegacy([lockPath], root);
  const release = tryAcquireFileLock(lockPath);
  if (release === undefined) {
    if (retry !== undefined) throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_BUSY", "A worker is already active for this Workdirs root. Retry after it exits.");
    return { state: "busy" as const, tasks };
  }
  let ownsWorker = true;
  const stopWorker = () => {
    if (ownsWorker) {
      ownsWorker = false;
      release();
    }
  };
  const finishTask = (store: (db: Database) => BlobWorkTask) => writeWorkDb(root, db => {
    if (onlyTask === undefined) return store(db);
    return db.transaction(() => {
      const finished = store(db);
      // A later confirmation must not observe a terminal round while this
      // scoped worker still owns the root lock and can no longer claim work.
      stopWorker();
      return finished;
    }).immediate();
  });
  try {
    const hasTasks = writeWorkDb(root, db => db.transaction(() => {
      if (!hasWorkTable(db)) {
        if (retry !== undefined) throw unknownTask(retry);
        stopWorker();
        return false;
      }
      if (retry !== undefined) {
        assertRetryableWork(db, retry, handlers);
      } else if (onlyTask === undefined) {
        db.query(`UPDATE blob_work SET updated_at = ?, state = CASE
          WHEN kind = 'backfill' AND result IS NOT NULL THEN 'uploaded_unverified' ELSE 'pending' END
          WHERE state = 'running'`).run(new Date().toISOString());
      } else {
        db.query("UPDATE blob_work SET state = 'pending', updated_at = ? WHERE state = 'running' AND id = ? AND kind = ?")
          .run(new Date().toISOString(), onlyTask, PRUNE_WORK_KIND);
      }
      return true;
    }).immediate());
    if (!hasTasks) return { state: "drained" as const, tasks };
    const claimSql = `SELECT ${COLUMNS} FROM blob_work WHERE ${RUNNABLE} ORDER BY queued_at, id LIMIT 1`;
    for (;;) {
      const task = writeWorkDb(root, db => db.transaction(() => {
        const row = onlyTask !== undefined
          ? db.query(`SELECT ${COLUMNS} FROM blob_work WHERE id = ? AND kind = ? AND ${RUNNABLE}`).get(onlyTask, PRUNE_WORK_KIND)
          : retry === undefined ? db.query(claimSql).get()
            : db.query(`SELECT ${COLUMNS} FROM blob_work WHERE id = ?`).get(retry);
        if (row === null) {
          // Release ownership before committing the empty-queue observation.
          // An enqueue followed by a launch must either be seen here or find
          // this worker already gone; a rival worker never waits on network.
          stopWorker();
          return;
        }
        const task = decodeTask(row);
        db.query("UPDATE blob_work SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?")
          .run(new Date().toISOString(), task.taskId);
        return task;
      }).immediate());
      if (task === undefined) return { state: "drained" as const, tasks };
      let uploaded = task.kind === "backfill" && task.result !== null;
      let finish: BlobWorkFinish;
      try {
        finish = await handlers[task.kind]!(task, result => {
          writeWorkDb(root, db => db.query(`UPDATE blob_work SET state = 'uploaded_unverified', result = ?, error = NULL,
            updated_at = ? WHERE id = ?`).run(JSON.stringify(result), new Date().toISOString(), task.taskId));
          uploaded = true;
        }, (result, payload) => {
          writeWorkDb(root, db => db.query(`UPDATE blob_work SET result = ?, payload = coalesce(?, payload),
            updated_at = ? WHERE id = ?`).run(JSON.stringify(result), payload === undefined ? null : JSON.stringify(payload),
            new Date().toISOString(), task.taskId));
        });
      } catch (error) {
        const checkedAt = new Date().toISOString();
        const failure = error instanceof WpkgError ? { code: error.code, message: error.message, checkedAt }
          : { code: "BLOB_WORK_FAILED", message: "Blob work stopped before completion.", checkedAt };
        const state = failure.code === "BLOB_BACKFILL_CONFLICT" ? "conflict" : uploaded ? "uploaded_unverified" : "failed";
        tasks.push(finishTask(db => decodeTask(db.query(`UPDATE blob_work SET state = ?, error = ?, updated_at = ?
          WHERE id = ? RETURNING ${COLUMNS}`).get(state, JSON.stringify(failure), checkedAt, task.taskId))));
        if (onlyTask !== undefined || retry !== undefined) return { state: "drained" as const, tasks };
        continue;
      }
      tasks.push(finishTask(db => decodeTask(db.query(`UPDATE blob_work SET state = ?, result = ?, error = NULL,
        updated_at = ?, payload = CASE WHEN kind = 'prune' THEN 'null' ELSE payload END WHERE id = ? RETURNING ${COLUMNS}`)
        .get(finish.state, finish.result === undefined ? null : JSON.stringify(finish.result), new Date().toISOString(), task.taskId))));
      if (onlyTask !== undefined || retry !== undefined) return { state: "drained" as const, tasks };
    }
  } finally {
    stopWorker();
  }
}
