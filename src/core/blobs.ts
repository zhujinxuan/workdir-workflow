import fs from "node:fs";
import path from "node:path";
import { EXIT_IO_OR_CORRUPT } from "../schemas/cli.ts";
import type { Sha256Prefixed } from "../schemas/package.ts";
import { WpkgError } from "./exit.ts";
import { hashFileBytes, stripSha256Prefix } from "./hash.ts";

export const BLOBS_DIR_NAME = ".wpkg-blobs";

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function ensureReadOnly(filePath: string): void {
  const stat = fs.statSync(filePath);
  if ((stat.mode & 0o222) !== 0) {
    fs.chmodSync(filePath, 0o444);
  }
}

export function getBlobStoreRoot(workdirsRoot: string): string {
  return path.join(path.resolve(workdirsRoot), BLOBS_DIR_NAME);
}

export function getBlobPath(workdirsRoot: string, sha256OrHex: string): string {
  const hex = stripSha256Prefix(sha256OrHex);
  return path.join(getBlobStoreRoot(workdirsRoot), "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
}

export interface StoreBlobResult {
  readonly blobPath: string;
  readonly sha256: Sha256Prefixed;
  readonly hex: string;
  readonly size: number;
  readonly alreadyExisted: boolean;
}

export function storeBlobFromFile(workdirsRoot: string, srcFilePath: string): StoreBlobResult {
  const { size, sha256, hex } = hashFileBytes(srcFilePath);
  const blobPath = getBlobPath(workdirsRoot, hex);

  if (fs.existsSync(blobPath)) {
    const existing = hashFileBytes(blobPath);
    if (existing.size !== size || existing.sha256 !== sha256) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_BLOB",
        `Existing cached blob at ${blobPath} failed integrity check (expected ${sha256}, found ${existing.sha256}).`,
        { blobPath, expected: sha256, actual: existing.sha256 },
      );
    }
    ensureReadOnly(blobPath);
    return {
      blobPath,
      sha256,
      hex,
      size,
      alreadyExisted: true,
    };
  }

  fs.mkdirSync(path.dirname(blobPath), { recursive: true });
  const tmpPath = `${blobPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    fs.copyFileSync(srcFilePath, tmpPath);
    fs.chmodSync(tmpPath, 0o444);
    try {
      fs.renameSync(tmpPath, blobPath);
    } catch (renameErr) {
      if (fs.existsSync(blobPath)) {
        const existing = hashFileBytes(blobPath);
        if (existing.size === size && existing.sha256 === sha256) {
          ensureReadOnly(blobPath);
          return {
            blobPath,
            sha256,
            hex,
            size,
            alreadyExisted: true,
          };
        }
      }
      throw renameErr;
    }
    ensureReadOnly(blobPath);
    return {
      blobPath,
      sha256,
      hex,
      size,
      alreadyExisted: false,
    };
  } catch (err) {
    if (err instanceof WpkgError) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "BLOB_STORE_ERROR",
      `Failed to store blob at ${blobPath}: ${reason}`,
      { blobPath, srcFilePath },
    );
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.chmodSync(tmpPath, 0o666);
      } catch {
        // ignore cleanup chmod error
      }
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup unlink error
      }
    }
  }
}

export function materializeBlobHardlink(
  blobPath: string,
  destPath: string,
): { readonly method: "hardlink" | "copy-exdev" } {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  try {
    fs.linkSync(blobPath, destPath);
    ensureReadOnly(destPath);
    return { method: "hardlink" };
  } catch (err) {
    if (isErrnoException(err) && err.code === "EXDEV") {
      try {
        fs.copyFileSync(blobPath, destPath);
        fs.chmodSync(destPath, 0o444);
        return { method: "copy-exdev" };
      } catch (copyErr) {
        const reason = copyErr instanceof Error ? copyErr.message : String(copyErr);
        throw new WpkgError(
          EXIT_IO_OR_CORRUPT,
          "BLOB_MATERIALIZE_ERROR",
          `Failed to copy blob across volumes from ${blobPath} to ${destPath}: ${reason}`,
          { blobPath, destPath },
        );
      }
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "BLOB_MATERIALIZE_ERROR",
      `Failed to hardlink blob from ${blobPath} to ${destPath}: ${reason}`,
      { blobPath, destPath },
    );
  }
}
