import { dlopen, ptr } from "bun:ffi";
import { renameSync } from "node:fs";
import path from "node:path";

const INVALID_HANDLE = 0xffffffffffffffffn;
const OPEN_EXISTING = 3;
const OPEN_ALWAYS = 4;
const OPEN_REPARSE_POINT = 0x00200000;
const BACKUP_SEMANTICS = 0x02000000;
const GENERIC_WRITE = 0x40000000;
const SHARE_ALL = 7;
const FSCTL_SET_REPARSE_POINT = 0x000900a4;
const FSCTL_GET_REPARSE_POINT = 0x000900a8;

const native = process.platform === "win32" ? dlopen("kernel32.dll", {
  CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
  DeviceIoControl: { args: ["u64", "u32", "ptr", "u32", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
  CloseHandle: { args: ["u64"], returns: "i32" },
  GetLastError: { args: [], returns: "u32" },
}).symbols : undefined;

function widePath(filePath: string): Buffer {
  return Buffer.from(`${path.toNamespacedPath(filePath)}\0`, "utf16le");
}

/** The NTFS reparse record is replaced in one filesystem operation, not deleted then recreated. */
export function publishDirectoryPointer(staged: string, active: string): void {
  if (native === undefined) {
    renameSync(staged, active);
    return;
  }
  const flags = OPEN_REPARSE_POINT | BACKUP_SEMANTICS;
  const next = native.CreateFileW(ptr(widePath(staged)), 0, SHARE_ALL, null, OPEN_EXISTING, flags, null);
  if (next === INVALID_HANDLE) throw new Error(`Cannot open staged link '${staged}' (Win32 ${native.GetLastError()})`);
  try {
    const data = Buffer.alloc(16 * 1024);
    const count = new Uint32Array(1);
    if (native.DeviceIoControl(next, FSCTL_GET_REPARSE_POINT, null, 0, ptr(data), data.length, ptr(count), null) === 0) {
      throw new Error(`Cannot read staged link '${staged}' (Win32 ${native.GetLastError()})`);
    }
    const actual = native.CreateFileW(ptr(widePath(active)), GENERIC_WRITE, SHARE_ALL, null, OPEN_EXISTING, flags, null);
    if (actual === INVALID_HANDLE) throw new Error(`Cannot open active link '${active}' (Win32 ${native.GetLastError()})`);
    try {
      const original = Buffer.alloc(16 * 1024);
      const originalCount = new Uint32Array(1);
      // Refuse an unexpected real directory or a different reparse tag even if
      // the entry was changed by a non-cooperating process after preflight.
      if (native.DeviceIoControl(actual, FSCTL_GET_REPARSE_POINT, null, 0, ptr(original), original.length, ptr(originalCount), null) === 0 ||
          original.readUInt32LE(0) !== data.readUInt32LE(0)) {
        throw new Error(`Active path '${active}' is not a directory pointer of the expected kind`);
      }
      if (native.DeviceIoControl(actual, FSCTL_SET_REPARSE_POINT, ptr(data), count[0] ?? 0, null, 0, ptr(count), null) === 0) {
        throw new Error(`Cannot publish directory pointer '${active}' (Win32 ${native.GetLastError()})`);
      }
    } finally {
      native.CloseHandle(actual);
    }
  } finally {
    native.CloseHandle(next);
  }
}

/** An exclusive lock is released by the OS on process exit, including interruption. */
export function tryAcquireWindowsFileLock(filePath: string, create: boolean): (() => void) | undefined | null {
  if (native === undefined) throw new Error("Windows file locking requires Win32");
  const genericRead = 0x80000000;
  const file = native.CreateFileW(ptr(widePath(filePath)), create ? GENERIC_WRITE : genericRead, 0,
    null, create ? OPEN_ALWAYS : OPEN_EXISTING, OPEN_REPARSE_POINT, null);
  if (file === INVALID_HANDLE) {
    const status = native.GetLastError();
    if (status === 32) return undefined; // ERROR_SHARING_VIOLATION
    if (!create && (status === 2 || status === 3)) return null; // FILE_NOT_FOUND / PATH_NOT_FOUND
    throw new Error(`Cannot open lock '${filePath}' (Win32 ${status})`);
  }
  return () => { native.CloseHandle(file); };
}
