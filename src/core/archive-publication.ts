import { dlopen, ptr, read } from "bun:ffi";
import fs from "node:fs";
import { constants } from "node:os";
import path from "node:path";

function openPosixRename() {
  try {
    if (process.platform === "linux") {
      return dlopen("libc.so.6", {
        renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
        __errno_location: { args: [], returns: "ptr" },
      });
    }
    if (process.platform === "darwin") {
      return dlopen("libSystem.B.dylib", {
        renamex_np: { args: ["ptr", "ptr", "u32"], returns: "i32" },
        __error: { args: [], returns: "ptr" },
      });
    }
  } catch {
    // Older libraries may not export an exclusive rename function.
  }
  return undefined;
}

/** Publish a finished file on the same volume. Returns false only for an existing destination. */
export function publishArchiveNoReplace(staged: string, dest: string): boolean {
  if (process.platform === "win32") {
    const library = dlopen("kernel32.dll", {
      MoveFileExW: { args: ["ptr", "ptr", "u32"], returns: "i32" },
      GetLastError: { args: [], returns: "u32" },
    });
    try {
      const from = Buffer.from(`${path.toNamespacedPath(staged)}\0`, "utf16le");
      const to = Buffer.from(`${path.toNamespacedPath(dest)}\0`, "utf16le");
      // No MOVEFILE_REPLACE_EXISTING or MOVEFILE_COPY_ALLOWED.
      if (library.symbols.MoveFileExW(ptr(from), ptr(to), 0) !== 0) return true;
      const status = library.symbols.GetLastError();
      if (status === 80 || status === 183) return false; // ERROR_FILE_EXISTS or ERROR_ALREADY_EXISTS
      throw new Error(`Cannot publish archive "${dest}" (Win32 ${status})`);
    } finally {
      library.close();
    }
  }

  const library = openPosixRename();
  if (library !== undefined) {
    try {
      const from = Buffer.from(`${staged}\0`, "utf8");
      const to = Buffer.from(`${dest}\0`, "utf8");
      const native = library.symbols;
      const errno = "renameat2" in native ? native.__errno_location() : native.__error();
      const AT_FDCWD = -100; // Linux
      const RENAME_NOREPLACE = 1; // Linux
      const RENAME_EXCL = 4; // macOS
      const result = "renameat2" in native
        ? native.renameat2(AT_FDCWD, ptr(from), AT_FDCWD, ptr(to), RENAME_NOREPLACE)
        : native.renamex_np(ptr(from), ptr(to), RENAME_EXCL);
      if (result === 0) return true;
      if (errno === null) throw new Error(`Cannot read native archive publication error for "${dest}"`);
      const status = read.i32(errno);
      const { EEXIST, ENOSYS, EINVAL, ENOTSUP, EOPNOTSUPP } = constants.errno;
      if (status === EEXIST) return false;
      if (status !== ENOSYS && status !== EINVAL && status !== ENOTSUP && status !== EOPNOTSUPP) {
        throw new Error(`Cannot publish archive "${dest}" (errno ${status})`);
      }
    } finally {
      library.close();
    }
  }

  // If exclusive rename is unavailable, a hard link still publishes atomically.
  // Never copy into the final path: readers could observe an unfinished archive.
  try {
    fs.linkSync(staged, dest);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
    throw error;
  }
}
