import { dlopen } from "bun:ffi";
import fs from "node:fs";
import { EXIT_PRECONDITION } from "../schemas/cli.ts";
import { WpkgError } from "./exit.ts";
import { tryAcquireWindowsFileLock } from "./native-filesystem.ts";

const libc = process.platform === "win32" ? undefined : dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
  flock: { args: ["i32", "i32"], returns: "i32" },
});

/** Undefined is contended; null is absent for a non-creating probe. */
export function tryAcquireFileLock(lockPath: string): (() => void) | undefined;
export function tryAcquireFileLock(lockPath: string, create: true): (() => void) | undefined;
export function tryAcquireFileLock(lockPath: string, create: false): (() => void) | undefined | null;
export function tryAcquireFileLock(lockPath: string, create = true): (() => void) | undefined | null {
  const previous = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (previous === undefined && !create) return null;
  if (previous !== undefined && (!previous.isFile() || previous.nlink !== 1)) {
    throw new WpkgError(EXIT_PRECONDITION, "REAL_PATH_CONFLICT", `Lock path '${lockPath}' is not an ordinary file.`, { lockPath });
  }
  if (libc === undefined) return tryAcquireWindowsFileLock(lockPath, create);
  const { O_CREAT, O_NOFOLLOW, O_RDONLY, O_RDWR } = fs.constants;
  let fd: number;
  try {
    fd = fs.openSync(lockPath, (create ? O_CREAT | O_RDWR : O_RDONLY) | O_NOFOLLOW, 0o600);
  } catch (error) {
    if (!create && error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  const LOCK_EX_NONBLOCKING = 2 | 4;
  if (libc.symbols.flock(fd, LOCK_EX_NONBLOCKING) === 0) return () => fs.closeSync(fd);
  fs.closeSync(fd);
  return undefined;
}

/** Serialize adjacent read/modify/publish operations across CLI processes. The entry stays put;
 * closing the handle (including process termination) releases the lock. */
export function withFileLock<T>(lockPath: string, scoped: () => T): T {
  const deadline = performance.now() + 2_000;
  do {
    const release = tryAcquireFileLock(lockPath, true);
    if (release) {
      try {
        return scoped();
      } finally {
        release();
      }
    }
    Bun.sleepSync(10);
  } while (performance.now() < deadline);
  throw new WpkgError(EXIT_PRECONDITION, "WRITE_LOCK_BUSY", `Another command is updating '${lockPath}'. Try again when it finishes.`, { lockPath });
}
