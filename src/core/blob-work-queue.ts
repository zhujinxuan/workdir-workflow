import type { Database } from "bun:sqlite";
import path from "node:path";
import { z } from "zod";
import { RustFsEndpointSchema } from "../schemas/blob-remote.ts";
import { EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import { Sha256PrefixedSchema, type Sha256Prefixed } from "../schemas/package.ts";
import { BLOBS_DIR_NAME, openBlobPolicyDb } from "./blob-policy.ts";
import { WpkgError } from "./exit.ts";
import { tryAcquireFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";

const TargetSchema = z.object({ origin: RustFsEndpointSchema, bucket: z.string().min(1), prefix: z.string() }).strict();
export type BlobWorkTarget = z.infer<typeof TargetSchema>;

const IntentSchema = z.object({
  kind: z.string().min(1),
  key: z.string().min(1),
  target: TargetSchema.nullable(),
  sha256: Sha256PrefixedSchema.nullable(),
  size: z.number().int().nonnegative().safe().nullable(),
  payload: z.unknown().optional(),
});
export type BlobWorkIntent = z.infer<typeof IntentSchema>;

const StateSchema = z.enum(["pending", "running", "failed", "conflict", "uploaded_unverified", "verified", "registered", "completed"]);
const TaskSchema = IntentSchema.extend({
  taskId: z.string().uuid(),
  state: StateSchema,
  queuedAt: z.string(),
  updatedAt: z.string(),
  attempts: z.number().int().nonnegative(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string(), checkedAt: z.string() }).nullable(),
});
export type BlobWorkTask = z.infer<typeof TaskSchema>;

type BlobWorkFinish = { readonly state: "verified" | "registered" | "completed"; readonly result?: unknown };
export type BlobWorkHandler = (task: BlobWorkTask, noteUpload: (result: unknown) => void) => Promise<BlobWorkFinish>;

const INCOMPLETE = "state IN ('pending', 'running', 'failed', 'conflict', 'uploaded_unverified')";
const RUNNABLE = "(state = 'pending' OR (state = 'uploaded_unverified' AND error IS NULL))";
const PROTECTS_SOURCE = `kind = 'backfill' AND ${INCOMPLETE}`;
const COLUMNS = `id AS taskId, kind, work_key AS key, target, sha256, size, payload,
  state, queued_at AS queuedAt, updated_at AS updatedAt, attempts, result, error`;

function hasWorkTable(db: Database): boolean {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'blob_work'").get() !== null;
}

function decodeTask(row: unknown): BlobWorkTask {
  const encoded = z.object({ target: z.string(), payload: z.string(), result: z.string().nullable(), error: z.string().nullable() }).passthrough().parse(row);
  return TaskSchema.parse({ ...encoded,
    target: JSON.parse(encoded.target), payload: JSON.parse(encoded.payload),
    result: encoded.result === null ? null : JSON.parse(encoded.result),
    error: encoded.error === null ? null : JSON.parse(encoded.error),
  });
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
  const intent = IntentSchema.parse(input);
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
      WHERE kind = ? AND work_key = ? AND target = ? AND ${INCOMPLETE}`).get(intent.kind, intent.key, target);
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

export function listBlobWork(root: string): BlobWorkTask[] {
  const db = openBlobPolicyDb(root, "read");
  if (db === null) return [];
  try {
    return hasWorkTable(db) ? db.query(`SELECT ${COLUMNS} FROM blob_work ORDER BY queued_at, id`).all().map(decodeTask) : [];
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
export function withBlobWorkPruneGuard(root: string, sha256: Sha256Prefixed, unlink: () => void): boolean {
  return writeWorkDb(root, db => db.transaction(() => {
    if (hasWorkTable(db) && db.query(`SELECT 1 FROM blob_work WHERE sha256 = ? AND ${PROTECTS_SOURCE} LIMIT 1`).get(sha256) !== null) return false;
    unlink();
    return true;
  }).immediate());
}

function retryWork(db: Database, taskId: string, handlers: Readonly<Record<string, BlobWorkHandler>>): void {
  const row = db.query(`SELECT ${COLUMNS} FROM blob_work WHERE id = ?`).get(taskId);
  if (row === null) throw unknownTask(taskId);
  const task = decodeTask(row);
  if (!Object.hasOwn(handlers, task.kind) || task.state === "verified" || task.state === "registered" || task.state === "completed") {
    throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_NOT_RETRYABLE", `Work ${taskId} cannot be retried (${task.state}).`, { taskId });
  }
  db.query("UPDATE blob_work SET state = 'pending', updated_at = ? WHERE id = ?").run(new Date().toISOString(), taskId);
}

function unknownTask(taskId: string) {
  return new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_NOT_FOUND", `No local blob work with task ID ${taskId}.`, { taskId });
}

/** A kernel-owned lock lets only one worker run per root, without keeping a SQLite transaction
 * open across network operations. On interruption the OS releases it and checkpoints survive. */
export async function drainBlobWork(root: string, handlers: Readonly<Record<string, BlobWorkHandler>>, retry?: string) {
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
  try {
    const hasTasks = writeWorkDb(root, db => db.transaction(() => {
      if (!hasWorkTable(db)) {
        if (retry !== undefined) throw unknownTask(retry);
        stopWorker();
        return false;
      }
      db.query("UPDATE blob_work SET state = 'pending', updated_at = ? WHERE state = 'running'").run(new Date().toISOString());
      if (retry !== undefined) retryWork(db, retry, handlers);
      return true;
    }).immediate());
    const kinds = Object.keys(handlers);
    if (!hasTasks || kinds.length === 0) return { state: "drained" as const, tasks };
    const claimSql = `SELECT ${COLUMNS} FROM blob_work WHERE ${RUNNABLE} AND kind IN (${kinds.map(() => "?").join(", ")})
      ORDER BY queued_at, id LIMIT 1`;
    let firstTask = retry;
    for (;;) {
      const task = writeWorkDb(root, db => db.transaction(() => {
        // A retry authorizes only the named failed task to run again. Other
        // already-pending work is still drained by this worker afterwards.
        const row = firstTask === undefined ? db.query(claimSql).get(...kinds)
          : db.query(`SELECT ${COLUMNS} FROM blob_work WHERE id = ?`).get(firstTask);
        firstTask = undefined;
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
      let uploaded = task.result !== null;
      let finish: BlobWorkFinish;
      try {
        finish = await handlers[task.kind]!(task, result => {
          writeWorkDb(root, db => db.query(`UPDATE blob_work SET state = 'uploaded_unverified', result = ?, error = NULL,
            updated_at = ? WHERE id = ?`).run(JSON.stringify(result), new Date().toISOString(), task.taskId));
          uploaded = true;
        });
      } catch (error) {
        const checkedAt = new Date().toISOString();
        const failure = error instanceof WpkgError ? { code: error.code, message: error.message, checkedAt }
          : { code: "BLOB_WORK_FAILED", message: "Blob work stopped before completion.", checkedAt };
        const state = failure.code === "BLOB_BACKFILL_CONFLICT" ? "conflict" : uploaded ? "uploaded_unverified" : "failed";
        tasks.push(writeWorkDb(root, db => decodeTask(db.query(`UPDATE blob_work SET state = ?, error = ?, updated_at = ?
          WHERE id = ? RETURNING ${COLUMNS}`).get(state, JSON.stringify(failure), checkedAt, task.taskId))));
        continue;
      }
      tasks.push(writeWorkDb(root, db => decodeTask(db.query(`UPDATE blob_work SET state = ?, result = ?, error = NULL,
        updated_at = ? WHERE id = ? RETURNING ${COLUMNS}`).get(finish.state, finish.result === undefined ? null : JSON.stringify(finish.result),
        new Date().toISOString(), task.taskId))));
    }
  } finally {
    stopWorker();
  }
}
