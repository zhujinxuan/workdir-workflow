import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { WpkgConfig } from "../schemas/config.ts";
import { BlobSourceError, type BlobCandidate, type BlobQuery } from "./blob-read.ts";
import { volumeBlobCandidate } from "./blob-volume.ts";
import { pathContains } from "./path-containment.ts";

export function isLocalBlobPath(value: string): boolean {
  return !/[\\:\x00-\x1f\x7f]/.test(value) && value.split("/").every(part =>
    part !== "" && part !== "." && part !== ".." &&
    (process.platform !== "win32" || (!/[ .]$/.test(part) &&
      !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))),
  );
}

export async function openLocalBlob(root: string, relativePath: string): Promise<ReadableStream<Uint8Array>> {
  if (!isLocalBlobPath(relativePath)) {
    throw new BlobSourceError("invalid_location", `Expected an exact relative path: ${relativePath}`);
  }
  try {
    const realRoot = await fs.realpath(root);
    const filePath = await fs.realpath(path.join(realRoot, relativePath));
    if (!pathContains(realRoot, filePath)) {
      throw new BlobSourceError("invalid_location", `Path escapes its configured root: ${relativePath}`);
    }
    const file = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) {
        throw new BlobSourceError("invalid_location", `Not a regular file: ${relativePath}`);
      }
      return Readable.toWeb(file.createReadStream());
    } catch (error) {
      await file.close();
      throw error;
    }
  } catch (error) {
    if (error instanceof BlobSourceError) throw error;
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const status = code === "ENOENT" || code === "ENOTDIR" ? "missing"
      : code === "EACCES" || code === "EPERM" ? "forbidden" : "read_error";
    throw new BlobSourceError(status, `Could not open local blob ${relativePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function* localBlobCandidates(config: WpkgConfig, query: BlobQuery): Iterable<BlobCandidate> {
  const remote = config.blobRemote;
  const locations = remote?.locations?.[query.sha256.slice("sha256:".length)];
  if (locations === undefined) return;
  for (const location of locations) yield volumeBlobCandidate(location, remote?.volumeBindings, openLocalBlob);
}
