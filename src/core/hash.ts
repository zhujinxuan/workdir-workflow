import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EXIT_IO_OR_CORRUPT, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import {
  PackageSlugSchema,
  type PackageHashes,
  type PackageIdentity,
  type Sha256Prefixed,
  type TreeEntry,
} from "../schemas/package.ts";
import { WpkgError } from "./exit.ts";
import { jcsStringify } from "./jcs.ts";

const CHUNK_SIZE_BYTES = 1024 * 1024;
const PREFIX_LENGTHS = [8, 12, 16, 64] as const;

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256Prefixed(data: Uint8Array | string): Sha256Prefixed {
  return `sha256:${sha256Hex(data)}`;
}

export function stripSha256Prefix(sha256: string): string {
  if (/^sha256:[0-9a-f]{64}$/.test(sha256)) {
    return sha256.slice("sha256:".length);
  }
  if (/^[0-9a-f]{64}$/.test(sha256)) {
    return sha256;
  }
  throw new WpkgError(
    EXIT_USAGE_OR_FREEZE,
    "INVALID_SHA256",
    `Invalid SHA-256 digest "${sha256}": expected sha256:<64-lowercase-hex>.`,
  );
}

export function hashFileBytes(filePath: string): {
  readonly size: number;
  readonly sha256: Sha256Prefixed;
  readonly hex: string;
} {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(CHUNK_SIZE_BYTES);
  let totalSize = 0;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, CHUNK_SIZE_BYTES, null);
      if (bytesRead === 0) {
        break;
      }
      totalSize += bytesRead;
      hash.update(buf.subarray(0, bytesRead));
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "FILE_HASH_ERROR",
      `Failed to read/hash file "${filePath}": ${reason}`,
      { filePath },
    );
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
  const hex = hash.digest("hex");
  return {
    size: totalSize,
    sha256: `sha256:${hex}`,
    hex,
  };
}

function comparePosixPaths(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

export function shouldIgnoreScriptEntry(name: string, isDir: boolean): boolean {
  if (isDir) {
    return name === "__pycache__" || name === ".venv";
  }
  return name.endsWith(".pyc");
}

export function hashDirectoryTree(
  dirPath: string,
  options: { readonly ignoreScriptsJunk?: boolean; readonly regularFilesOnly?: boolean } = {},
): TreeEntry[] {
  const resolvedRoot = path.resolve(dirPath);
  if (!fs.existsSync(resolvedRoot)) {
    return [];
  }
  const entries: TreeEntry[] = [];
  const ignoreScripts = options.ignoreScriptsJunk === true;

  function walk(currentDir: string): void {
    const dirents = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const dirent of dirents) {
      const fullPath = path.join(currentDir, dirent.name);
      let isDir = dirent.isDirectory();
      let isFile = dirent.isFile();
      if (options.regularFilesOnly === true && !isDir && !isFile) {
        throw new WpkgError(
          EXIT_IO_OR_CORRUPT,
          "CORRUPT_STORE_ENTRY",
          `Expected a regular file or directory at ${fullPath}.`,
        );
      }
      if (dirent.isSymbolicLink()) {
        const stat = fs.statSync(fullPath);
        isDir = stat.isDirectory();
        isFile = stat.isFile();
      }
      if (ignoreScripts && shouldIgnoreScriptEntry(dirent.name, isDir)) {
        continue;
      }
      if (isDir) {
        walk(fullPath);
        continue;
      }
      if (isFile) {
        const relPosix = path.relative(resolvedRoot, fullPath).split(path.sep).join("/");
        const { size, sha256 } = hashFileBytes(fullPath);
        entries.push({
          path: relPosix,
          size,
          sha256,
        });
      }
    }
  }

  walk(resolvedRoot);
  entries.sort((a, b) => comparePosixPaths(a.path, b.path));
  return entries;
}

export function computePackageHashesAndId(identity: PackageIdentity): {
  readonly pkg_id: Sha256Prefixed;
  readonly hashes: PackageHashes;
} {
  const inputsPayload =
    identity.source_tree !== undefined
      ? { ...identity.inputs, source_tree: identity.source_tree }
      : identity.inputs;

  const inputsHash = sha256Prefixed(jcsStringify(inputsPayload));
  const specHash = sha256Prefixed(
    jcsStringify({
      params: identity.params,
      config_tree: identity.config_tree,
    }),
  );
  const implHash = sha256Prefixed(jcsStringify(identity.impl));

  const pkgIdPayload = {
    schema: identity.schema,
    role: identity.role,
    inputs: inputsHash,
    spec: specHash,
    impl: implHash,
    ...(identity.out_tree !== undefined ? { out_tree: identity.out_tree } : {}),
  };
  const pkg_id = sha256Prefixed(jcsStringify(pkgIdPayload));

  return {
    pkg_id,
    hashes: {
      inputs: inputsHash,
      spec: specHash,
      impl: implHash,
    },
  };
}

function readManifestPkgId(manifestPath: string): string | undefined {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (typeof raw === "object" && raw !== null && "pkg_id" in raw) {
      const candidate: unknown = raw.pkg_id;
      if (typeof candidate === "string" && /^sha256:[0-9a-f]{64}$/.test(candidate)) {
        return candidate;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

interface StoreDirAllocation {
  readonly dirName: string;
  readonly existingMatchPath?: string;
}

export function allocateShortStoreDirName(
  storeDir: string,
  slug: string,
  pkgId: Sha256Prefixed,
): StoreDirAllocation {
  return reserveStoreDirName(storeDir, readStoreDirIndex(storeDir, pkgId), slug, pkgId);
}

interface StoreDirIndex {
  readonly occupiedDirNames: Set<string>;
  readonly allocationsByHex: Map<string, StoreDirAllocation>;
}

/** Snapshot existing names and reserve each planned allocation without touching the Store. */
export function createStoreDirAllocator(storeDir: string) {
  const index = readStoreDirIndex(storeDir);
  return (slug: string, pkgId: Sha256Prefixed) => reserveStoreDirName(storeDir, index, slug, pkgId);
}

// A one-off allocation can stop scanning as soon as it finds an existing match.
function readStoreDirIndex(storeDir: string, stopAtPkgId?: Sha256Prefixed): StoreDirIndex {
  const occupiedDirNames = new Set<string>();
  const allocationsByHex = new Map<string, StoreDirAllocation>();

  if (fs.existsSync(storeDir)) {
    const entries = fs.readdirSync(storeDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".staging-")) {
        continue;
      }
      occupiedDirNames.add(entry.name);
      const entryDir = path.join(storeDir, entry.name);
      const manifestPath = path.join(entryDir, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;
      const existingPkgId = readManifestPkgId(manifestPath);
      if (existingPkgId === undefined) continue;
      const hex = stripSha256Prefix(existingPkgId);
      if (!allocationsByHex.has(hex)) {
        allocationsByHex.set(hex, { dirName: entry.name, existingMatchPath: entryDir });
      }
      if (existingPkgId === stopAtPkgId) break;
    }
  }

  return { occupiedDirNames, allocationsByHex };
}

function reserveStoreDirName(
  storeDir: string,
  { occupiedDirNames, allocationsByHex }: StoreDirIndex,
  slug: string,
  pkgId: Sha256Prefixed,
): StoreDirAllocation {
  const slugResult = PackageSlugSchema.safeParse(slug);
  if (!slugResult.success) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_SLUG",
      `Invalid package slug "${slug}": ${slugResult.error.issues.map((i) => i.message).join("; ")}`,
      { slug },
    );
  }

  const fullHex = stripSha256Prefix(pkgId);
  const prior = allocationsByHex.get(fullHex);
  if (prior !== undefined) return prior;

  for (const len of PREFIX_LENGTHS) {
    const prefix = fullHex.slice(0, len);
    const dirName = `${slug}-${prefix}`;
    if (occupiedDirNames.has(dirName)) continue;
    let collidesByPrefix = false;
    for (const hex of allocationsByHex.keys()) {
      if (hex.startsWith(prefix)) {
        collidesByPrefix = true;
        break;
      }
    }
    if (!collidesByPrefix) {
      const allocation = { dirName };
      occupiedDirNames.add(dirName);
      allocationsByHex.set(fullHex, allocation);
      return allocation;
    }
  }

  throw new WpkgError(
    EXIT_IO_OR_CORRUPT,
    "STORE_DIR_COLLISION",
    `Unable to allocate unique Store directory for ${slug} (${pkgId}).`,
    { storeDir, slug, pkgId },
  );
}
