import { dlopen } from "bun:ffi";
import fs from "node:fs";
import { EXIT_PRECONDITION } from "../schemas/cli.ts";
import { WpkgError } from "./exit.ts";
import { tryAcquireWindowsFileLock } from "./native-filesystem.ts";

const libc = process.platform === "win32" ? undefined : dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
  flock: { args: ["i32", "i32"], returns: "i32" },
});

/** The entry stays put. Closing the handle (including process termination) releases ownership. */
export function tryAcquireFileLock(lockPath: string): (() => void) | undefined {
  const previous = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (previous !== undefined && (!previous.isFile() || previous.nlink !== 1)) {
    throw new WpkgError(EXIT_PRECONDITION, "REAL_PATH_CONFLICT", `Lock path '${lockPath}' is not an ordinary file.`, { lockPath });
  }
  if (libc === undefined) return tryAcquireWindowsFileLock(lockPath);
  const { O_CREAT, O_NOFOLLOW, O_RDWR } = fs.constants;
  const fd = fs.openSync(lockPath, O_CREAT | O_NOFOLLOW | O_RDWR, 0o600);
  const LOCK_EX_NONBLOCKING = 2 | 4;
  if (libc.symbols.flock(fd, LOCK_EX_NONBLOCKING) === 0) return () => fs.closeSync(fd);
  fs.closeSync(fd);
}

/** Serialize adjacent synchronous read/modify/publish operations across CLI processes. */
export function withFileLock<T>(lockPath: string, scoped: () => T): T {
  const deadline = performance.now() + 2_000;
  do {
    const release = tryAcquireFileLock(lockPath);
    if (release !== undefined) {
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
