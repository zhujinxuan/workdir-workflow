import fs from "node:fs";
import path from "node:path";
import type { WpkgConfig } from "../schemas/config.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import type { TreeEntry } from "../schemas/package.ts";
import { isLocalBlobPath } from "./blob-local.ts";
import { discoverHddMirrorCandidates, getMirrorBlobPath, inspectMirrorBlob, isOnlineHddMirror, unlinkReadOnlySafe, type OnlineHddMirror } from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { hashFileBytes, sha256Prefixed } from "./hash.ts";
import { pathContains } from "./path-containment.ts";
import type { PublicationEnv } from "./publication-remote.ts";

function unavailable(): never {
  throw new WpkgError(EXIT_PRECONDITION, "BACKUP_DISK_UNAVAILABLE", "Requested independent disk absent, changed or not eligible.");
}

export function diskConflict(file: string): never {
  throw new WpkgError(EXIT_IO_OR_CORRUPT, "BACKUP_CONFLICT", `Missing, unsafe or conflicting disk object: ${file}.`, { file });
}

/** Pin one OS mount and marker. A removed mount must never be recreated by a recursive mkdir. */
export class BackupDisk {
  private readonly mount: OnlineHddMirror;
  private readonly marker: string;
  private readonly identity: string;
  readonly root: string;
  copied = 0;

  constructor(private readonly config: WpkgConfig, private readonly env: PublicationEnv,
    private readonly workdirs: string, private readonly uuid: string) {
    this.mount = this.discover();
    this.root = this.mount.mountRoot;
    this.marker = path.join(this.root, ".wpkg-mirror.json");
    this.identity = this.stamp();
    const canonical = fs.realpathSync(this.root);
    const local = fs.existsSync(workdirs) ? fs.realpathSync(workdirs) : workdirs;
    if (pathContains(local, canonical) || pathContains(canonical, local)) unavailable();
    assertNotFrozenLegacy([this.root], workdirs);
  }

  private discover() {
    const removableHdds = this.config.mirrors?.removableHdds?.filter(item => item.mirror_uuid.trim().toLowerCase() === this.uuid);
    if (removableHdds?.length !== 1) unavailable();
    const config = { ...this.config, mirrors: { ...this.config.mirrors, removableHdds } };
    for (const candidate of discoverHddMirrorCandidates(config, this.env, this.workdirs)) {
      if (isOnlineHddMirror(candidate)) return candidate;
    }
    unavailable();
  }

  private stamp() {
    const dir = fs.statSync(this.root, { bigint: true, throwIfNoEntry: false });
    const marker = fs.lstatSync(this.marker, { bigint: true, throwIfNoEntry: false });
    if (!dir?.isDirectory() || !marker?.isFile() || marker.dev !== dir.dev || marker.nlink !== 1n) unavailable();
    return `${dir.dev}:${dir.ino}:${marker.ino}:${marker.ctimeNs}:${marker.mtimeNs}:${marker.size}`;
  }

  recheck() {
    const again = this.discover();
    if (again.mountRoot !== this.root || again.mirrorRoot !== this.mount.mirrorRoot || this.identity !== this.stamp()) unavailable();
  }

  private guard(file: string, create = false) {
    if (this.identity !== this.stamp()) unavailable();
    const relative = path.relative(this.root, file).split(path.sep).join("/");
    if (!isLocalBlobPath(relative)) diskConflict(file);
    const device = fs.statSync(this.root, { bigint: true }).dev;
    let current = this.root;
    for (const part of relative.split("/")) {
      current = path.join(current, part);
      let stat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
      if (!stat && create && current !== file) {
        assertNotFrozenLegacy([current], this.root);
        if (this.identity !== this.stamp()) unavailable();
        fs.mkdirSync(current);
        stat = fs.lstatSync(current, { bigint: true });
      }
      if (!stat) break;
      if (stat.dev !== device || (current === file ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory())) diskConflict(current);
    }
    assertNotFrozenLegacy([file], this.root);
    return fs.existsSync(file);
  }

  private install(file: string, source: Uint8Array | string, expected: Pick<TreeEntry, "size" | "sha256">) {
    if (this.guard(file, true)) return;
    const temp = path.join(path.dirname(file), `.backup-${crypto.randomUUID()}`);
    if (typeof source === "string") fs.copyFileSync(source, temp, fs.constants.COPYFILE_EXCL);
    else fs.writeFileSync(temp, source, { flag: "wx" });
    // Leave interrupted staging on the original disk. Never clean up through a replacement mount.
    if (!this.guard(temp)) unavailable();
    const staged = hashFileBytes(temp);
    if (staged.size !== expected.size || staged.sha256 !== expected.sha256) diskConflict(temp);
    if (this.guard(file)) diskConflict(file);
    try {
      fs.linkSync(temp, file);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(String(error.code)))) throw error;
      // FAT-family disks cannot link. Exclusive creation still preserves an occupied key.
      if (this.guard(file)) diskConflict(file);
      fs.copyFileSync(temp, file, fs.constants.COPYFILE_EXCL);
    }
    if (this.identity !== this.stamp()) unavailable();
    unlinkReadOnlySafe(temp);
    this.copied++;
  }

  read(key: string, expected?: Pick<TreeEntry, "size" | "sha256">) {
    if (!isLocalBlobPath(key)) diskConflict(key);
    const file = path.join(this.root, "wpkg-packages", key);
    if (!this.guard(file)) return;
    const bytes = fs.readFileSync(file);
    if (expected && (bytes.length !== expected.size || sha256Prefixed(bytes) !== expected.sha256)) diskConflict(file);
    return bytes;
  }

  put(key: string, bytes: Uint8Array): TreeEntry {
    if (!isLocalBlobPath(key)) diskConflict(key);
    const proof = { path: key, sha256: sha256Prefixed(bytes), size: bytes.length };
    this.install(path.join(this.root, "wpkg-packages", key), bytes, proof);
    if (!this.read(key, proof)) diskConflict(key);
    return proof;
  }

  hasBlob(entry: TreeEntry) {
    return this.guard(getMirrorBlobPath(this.mount.mirrorRoot, entry.sha256));
  }

  putBlob(entry: TreeEntry, source: string) {
    this.install(getMirrorBlobPath(this.mount.mirrorRoot, entry.sha256), source, entry);
  }

  verifyBlob(entry: TreeEntry) {
    if (!this.hasBlob(entry) || inspectMirrorBlob(this.workdirs, this.mount, entry.sha256, entry.size) !== "verified") {
      diskConflict(getMirrorBlobPath(this.mount.mirrorRoot, entry.sha256));
    }
  }
}
