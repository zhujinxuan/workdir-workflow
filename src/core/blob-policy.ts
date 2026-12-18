import { constants, Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { assertNotFrozenLegacy } from "./freeze.ts";

export const BLOBS_DIR_NAME = ".wpkg-blobs";

function unsafePolicyPath(filename: string): Error {
  return new Error(`Unsafe local blob policy path: ${filename}`);
}

function plainDirectory(filename: string): boolean {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (!stat.isDirectory() || path.relative(filename, fs.realpathSync.native(filename)) !== "") {
    throw unsafePolicyPath(filename);
  }
  return true;
}

function plainFile(filename: string): fs.Stats | undefined {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (stat !== undefined && (!stat.isFile() || stat.nlink !== 1)) throw unsafePolicyPath(filename);
  return stat;
}

/** Resolve the ordinary local cache directory without following links. */
export function localBlobPolicyDir(workdirsRoot: string, mode: "read" | "write"): string | null {
  const configuredRoot = path.resolve(workdirsRoot);
  const rootStat = fs.lstatSync(configuredRoot, { throwIfNoEntry: false });
  if (rootStat === undefined) {
    if (mode === "read") return null;
    throw new Error(`Blob policy requires an existing Workdirs root: ${configuredRoot}`);
  }
  if (!rootStat.isDirectory()) throw unsafePolicyPath(configuredRoot);
  const root = fs.realpathSync.native(configuredRoot);
  const cache = path.join(root, BLOBS_DIR_NAME);
  if (!plainDirectory(cache)) {
    if (mode === "read") return null;
    assertNotFrozenLegacy([cache], root);
    try {
      fs.mkdirSync(cache);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    if (!plainDirectory(cache)) throw unsafePolicyPath(cache);
  }
  return cache;
}

export function openBlobPolicyDb(workdirsRoot: string, mode: "write"): Database;
export function openBlobPolicyDb(workdirsRoot: string, mode: "read"): Database | null;
export function openBlobPolicyDb(workdirsRoot: string, mode: "read" | "write"): Database | null;
/** Open only local policy state; never create the workdirs root or mutate on a read. */
export function openBlobPolicyDb(workdirsRoot: string, mode: "read" | "write"): Database | null {
  return openLocalCacheDb(workdirsRoot, mode, "policy.sqlite");
}

export function openLocalCacheDb(workdirsRoot: string, mode: "read" | "write", basename: string): Database | null {
  if (!/^[a-z][a-z0-9-]*\.sqlite$/.test(basename)) throw unsafePolicyPath(basename);
  const cache = localBlobPolicyDir(workdirsRoot, mode);
  if (cache === null) return null;
  const filename = path.join(cache, basename);
  const existing = plainFile(filename);
  if (existing === undefined && mode === "read") return null;
  const journal = `${filename}-journal`;
  plainFile(journal);
  // Reads of WAL databases can create -shm and -wal, even with OPEN_READONLY.
  // Wpkg policy uses rollback journaling and must never open WAL state.
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.lstatSync(filename + suffix, { throwIfNoEntry: false }) !== undefined) {
      throw unsafePolicyPath(filename + suffix);
    }
  }
  if (existing !== undefined && existing.size >= 20) {
    const file = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const headerModes = Buffer.allocUnsafe(2);
      if (fs.readSync(file, headerModes, 0, 2, 18) === 2 && (headerModes[0] === 2 || headerModes[1] === 2)) {
        throw unsafePolicyPath(filename);
      }
    } finally {
      fs.closeSync(file);
    }
  }
  if (mode === "write") assertNotFrozenLegacy([cache], cache);
  const db = new Database(filename, constants.SQLITE_OPEN_NOFOLLOW | (mode === "read"
    ? constants.SQLITE_OPEN_READONLY
    : constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE));
  try {
    db.exec("PRAGMA busy_timeout = 500; PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY;");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
