import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/cli.ts";
import type { PackFormat } from "../schemas/delivery.ts";
import { WpkgError } from "./exit.ts";
import { hashFileBytes } from "./hash.ts";

interface ArchiveTree {
  readonly sourceDir: string;
  readonly archivePath: string;
}

export function assertArchiveSignature(file: string): void {
  const header = Buffer.alloc(6);
  const fd = fs.openSync(file, "r");
  let read: number;
  try {
    read = fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const signature = header.readUInt32LE(0);
  const zip = read >= 4 && (signature === 0x04034b50 || signature === 0x06054b50);
  const sevenZip = read === 6 && header.toString("hex") === "377abcaf271c";
  if (!zip && !sevenZip) {
    throw new WpkgError(
      EXIT_PRECONDITION, "BUNDLE_NOT_ARCHIVE",
      `Dispatch bundle "${file}" is not a ZIP or 7z archive.`, { file },
    );
  }
}

export function publishOutboundArchive(dest: string, format: PackFormat, trees: readonly ArchiveTree[]) {
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-pack-"));
  const parent = path.dirname(dest);
  let archiveDir: string | undefined;
  try {
    let fileCount = 0;
    for (const tree of trees) {
      fileCount += copyDereferencedTree(tree.sourceDir, path.join(stagingDir, tree.archivePath));
    }
    fs.mkdirSync(parent, { recursive: true });
    archiveDir = fs.mkdtempSync(path.join(parent, ".wpkg-pack-"));
    const archivePath = path.join(archiveDir, `bundle.${format}`);
    createArchiveFromStaging(stagingDir, archivePath, format);
    const { sha256 } = hashFileBytes(archivePath);
    try {
      // A same-volume hard link publishes finished bytes without replacing any existing entry.
      fs.linkSync(archivePath, dest);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") {
        throw new WpkgError(EXIT_PRECONDITION, "PACK_DESTINATION_EXISTS", `Archive destination already exists: "${dest}". Choose a new --dest.`, { dest });
      }
      throw error;
    }
    return { fileCount, sha256 };
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    if (archiveDir !== undefined) fs.rmSync(archiveDir, { recursive: true, force: true });
  }
}

function copyDereferencedTree(
  srcDir: string,
  destDir: string,
  visitedRealDirs: Set<string> = new Set(),
): number {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(srcDir);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PACK_SOURCE_MISSING",
      `Cannot read delivery source directory "${srcDir}": ${reason}`,
      { srcDir },
    );
  }
  if (!stat.isDirectory()) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "PACK_SOURCE_NOT_DIR",
      `Delivery source "${srcDir}" is not a directory.`,
      { srcDir },
    );
  }

  const realSrc = fs.realpathSync(srcDir);
  if (visitedRealDirs.has(realSrc)) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "SYMLINK_CYCLE",
      `Detected directory symlink cycle at "${srcDir}".`,
      { srcDir },
    );
  }
  visitedRealDirs.add(realSrc);
  fs.mkdirSync(destDir, { recursive: true });

  let fileCount = 0;
  const entries = fs.readdirSync(srcDir);
  entries.sort();
  for (const name of entries) {
    const fullSrc = path.join(srcDir, name);
    const fullDest = path.join(destDir, name);
    const entryStat = fs.statSync(fullSrc);
    if (entryStat.isDirectory()) {
      fileCount += copyDereferencedTree(fullSrc, fullDest, visitedRealDirs);
    } else if (entryStat.isFile()) {
      fs.copyFileSync(fullSrc, fullDest);
      try {
        fs.chmodSync(fullDest, 0o644);
      } catch {
        // ignore chmod errors on Windows
      }
      fileCount += 1;
    }
  }
  visitedRealDirs.delete(realSrc);
  return fileCount;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    const tableVal = CRC32_TABLE[(c ^ b) & 0xff] ?? 0;
    c = tableVal ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectFilesPosix(rootDir: string): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        out.push(path.relative(rootDir, full).split(path.sep).join("/"));
      }
    }
  }
  walk(rootDir);
  return out;
}

function writeZipFromStagingDir(stagingDir: string, outZipPath: string): void {
  const relFiles = collectFilesPosix(stagingDir);
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const relPath of relFiles) {
    const raw = fs.readFileSync(path.join(stagingDir, relPath));
    const compressed = zlib.deflateRawSync(raw);
    const useDeflate = compressed.length < raw.length;
    const payload = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const fileCrc = crc32(raw);
    const nameBytes = Buffer.from(relPath, "utf8");

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x5421, 12);
    localHeader.writeUInt32LE(fileCrc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(fileCrc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDirSize = centralChunks.reduce((acc, chunk) => acc + chunk.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(relFiles.length, 8);
  eocd.writeUInt16LE(relFiles.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(outZipPath, Buffer.concat([...localChunks, ...centralChunks, eocd]));
}

function createArchiveFromStaging(stagingDir: string, archivePath: string, format: PackFormat): void {
  const typeFlag = format === "7z" ? "-t7z" : "-tzip";
  let ranSevenZip = false;
  try {
    const proc = Bun.spawnSync(["7z", "a", typeFlag, archivePath, "."], {
      cwd: stagingDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    ranSevenZip = true;
    if (proc.exitCode === 0 && fs.existsSync(archivePath)) {
      return;
    }
    if (format === "7z") {
      const stderr = proc.stderr.toString("utf8").trim();
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "PACK_ARCHIVE_FAILED",
        `7z failed to create "${archivePath}" (exit ${proc.exitCode}): ${stderr}`,
        { archivePath, exitCode: proc.exitCode },
      );
    }
  } catch (err) {
    if (err instanceof WpkgError) {
      throw err;
    }
    if (format === "7z" || ranSevenZip) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "PACK_ARCHIVE_FAILED",
        `Failed to invoke 7z for "${archivePath}": ${reason}`,
        { archivePath },
      );
    }
  }

  // Fallback pure-TS ZIP writer when 7z is unavailable
  writeZipFromStagingDir(stagingDir, archivePath);
}

