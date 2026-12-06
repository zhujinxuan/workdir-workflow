import { dlopen } from "bun:ffi";
import fs from "node:fs";
import { EXIT_PRECONDITION } from "../schemas/cli.ts";
import { WpkgError } from "./exit.ts";
import { tryWithWindowsFileLock } from "./native-filesystem.ts";

const libc = process.platform === "win32" ? undefined : dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
  flock: { args: ["i32", "i32"], returns: "i32" },
});

/** Serialize adjacent read/modify/publish operations across CLI processes. The entry stays put;
 * closing the handle (including process termination) releases the lock. */
export function withFileLock<T>(lockPath: string, scoped: () => T): T {
  const previous = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (previous !== undefined && !previous.isFile()) {
    throw new WpkgError(EXIT_PRECONDITION, "REAL_PATH_CONFLICT", `Lock path '${lockPath}' is not an ordinary file.`, { lockPath });
  }
  const deadline = performance.now() + 2_000;
  if (libc === undefined) {
    do {
      const locked = tryWithWindowsFileLock(lockPath, scoped);
      if (locked !== undefined) return locked.value;
      Bun.sleepSync(10);
    } while (performance.now() < deadline);
  } else {
    const { O_CREAT, O_NOFOLLOW, O_RDWR } = fs.constants;
    const fd = fs.openSync(lockPath, O_CREAT | O_NOFOLLOW | O_RDWR, 0o600);
    try {
      do {
        const LOCK_EX_NONBLOCKING = 2 | 4;
        if (libc.symbols.flock(fd, LOCK_EX_NONBLOCKING) === 0) return scoped();
        Bun.sleepSync(10);
      } while (performance.now() < deadline);
    } finally {
      fs.closeSync(fd);
    }
  }
  throw new WpkgError(EXIT_PRECONDITION, "WRITE_LOCK_BUSY", `Another command is updating '${lockPath}'. Try again when it finishes.`, { lockPath });
}
