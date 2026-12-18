import path from "node:path";
import { z } from "zod";
import { BlobWorkTargetSchema } from "../schemas/blob-work.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import { Sha256PrefixedSchema, type TreeEntry } from "../schemas/package.ts";
import { BackupDisk, diskConflict } from "./backup-disk.ts";
import { BackupRecordSchema, collectBackup, exact } from "./backup-evidence.ts";
import { BlobSourceError } from "./blob-read.ts";
import { expandHomePath } from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { sha256Prefixed } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { PublicationSchema, unpackRecovery, type ExactRecord } from "./publication-archive.ts";
import { publicationRemote, type PublicationEnv } from "./publication-remote.ts";
import { historicalResultId, readRecordEvidence } from "./record-evidence.ts";
import { RecordInspection } from "./records.ts";

const Snapshot = z.object({ version: z.literal(1), source: BlobWorkTargetSchema.optional(), records: z.array(BackupRecordSchema).min(1) }).strict();
type Snapshot = z.infer<typeof Snapshot>;
const snapshotKey = (id: string) => `backups/${id.slice(7)}.json`;

/** Rebuild the exact graph exclusively from the pinned inventory and disk bytes, even on the initial write. */
async function verify(disk: BackupDisk, snapshot: Snapshot) {
  const checked = new Map<string, ExactRecord & { resultId: string; role: string; outputs: TreeEntry[]; commit?: TreeEntry }>();
  const blobs = new Map<string, number>();
  const read = (entry: TreeEntry) => disk.read(entry.path, entry) ?? diskConflict(entry.path);
  const records = [];
  for (const item of snapshot.records) {
    const { hostId, pkgId, recordId, archive, evidence, repairs } = item;
    const { manifest, recovery } = await unpackRecovery(item, read(archive));
    read(evidence);
    const pin = readRecordEvidence(path.join(disk.root, "wpkg-packages", evidence.path));
    const inputs = recovery.inputs.map(input => {
      const parent = checked.get(input.recordId);
      if (!parent || parent.hostId !== input.hostId || parent.pkgId !== input.pkgId || parent.role === "verify" ||
          (input.path && !parent.outputs.some(output => output.path === input.path || output.path.startsWith(`${input.path}/`)))) diskConflict(input.recordId);
      return { slot: input.slot, pkgId: input.pkgId, ...(input.path && { path: input.path }), resultId: parent.resultId };
    });
    const resultId = historicalResultId(pkgId, manifest.outputs, inputs);
    if (checked.has(recordId) || pin?.recordId !== recordId || pin.resultId !== resultId) diskConflict(evidence.path);
    if (item.commit) {
      const commit = PublicationSchema.parse(JSON.parse(read(item.commit).toString("utf8")));
      const parents = new Set(recovery.inputs.map(input => input.recordId));
      if (commit.recordId !== recordId || commit.pkgId !== pkgId || commit.hostId !== hostId ||
          commit.target.bucket !== snapshot.source?.bucket || commit.target.prefix !== snapshot.source.prefix ||
          commit.archive.sha256 !== archive.sha256 || commit.archive.size !== archive.size ||
          jcsStringify(commit.inputs) !== jcsStringify(recovery.inputs)) diskConflict(item.commit.path);
      for (const dependency of commit.dependencies ?? []) {
        const proof = checked.get(dependency.recordId)?.commit;
        if (!parents.delete(dependency.recordId) || proof?.sha256 !== dependency.commit.sha256 || proof.size !== dependency.commit.size) diskConflict(item.commit.path);
      }
      if (parents.size) diskConflict(item.commit.path);
    }
    if (item.receipt) read(item.receipt);
    for (const repair of repairs) read(repair);
    for (const entry of manifest.outputs) {
      if (!blobs.has(entry.sha256)) {
        disk.verifyBlob(entry);
        blobs.set(entry.sha256, entry.size);
      } else if (blobs.get(entry.sha256) !== entry.size) diskConflict(entry.sha256);
    }
    const record = { hostId, pkgId, recordId, role: manifest.identity.role, resultId, outputs: manifest.outputs, inputs: recovery.inputs };
    checked.set(recordId, { ...record, ...(item.commit && { commit: item.commit }) });
    records.push({ ...item, ...record });
  }
  disk.recheck();
  return { records, blobs: blobs.size };
}

export async function diskBackup(config: WpkgConfig, env: PublicationEnv, cwd: string, mirror: string, ref: string, caseDir?: string) {
  const root = path.resolve(expandHomePath(config.defaultRoot));
  const target = mirror.trim().toLowerCase();
  const verifyOnly = caseDir === undefined;
  if (!target || !ref || (verifyOnly && !Sha256PrefixedSchema.safeParse(ref).success)) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_BACKUP", "Specify one disk and a Package, or the full backup ID with --verify-only.");
  }
  assertNotFrozenLegacy(caseDir ? [root, caseDir] : [], cwd);
  let unfinished: (ExactRecord | string)[] = [ref];
  let disk: BackupDisk | undefined;
  try {
    let snapshot: Snapshot;
    if (caseDir) {
      if (!config.hostId || path.relative(root, path.dirname(path.dirname(caseDir))) !== "") {
        throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_ROOT_REQUIRED", "Set hostId and select a Case under the configured root.");
      }
      const inspection = RecordInspection.forUse(config.hostId);
      inspection.inspect(caseDir, ref);
      const records = inspection.records;
      unfinished = records.map(exact);
      for (const { pinned, record } of inspection.packages) {
        if (!pinned) throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_NOT_PINNED", `Establish the pkg verify baseline for ${record.pkgId} first.`);
      }
      inspection.assertStable();
      disk = new BackupDisk(config, env, root, target);
      const remote = config.packageRemote ? publicationRemote(config, env) : undefined;
      snapshot = { version: 1, ...(remote && { source: remote.target }), records: await collectBackup(disk, root, records, remote) };
      inspection.assertStable();
    } else {
      disk = new BackupDisk(config, env, root, target);
      const bytes = disk.read(snapshotKey(ref));
      if (!bytes || sha256Prefixed(bytes) !== ref) diskConflict(snapshotKey(ref));
      snapshot = Snapshot.parse(JSON.parse(bytes.toString("utf8")));
      unfinished = snapshot.records.map(({ hostId, pkgId, recordId }) => ({ hostId, pkgId, recordId }));
    }
    const verified = await verify(disk, snapshot);
    const backupId = verifyOnly ? ref : sha256Prefixed(jcsStringify(snapshot));
    if (!verifyOnly) {
      disk.put(snapshotKey(backupId), Buffer.from(jcsStringify(snapshot)));
      disk.recheck();
    }
    return { status: "verified", mirror: target, backupId, verifyOnly, copied: disk.copied, ...verified,
      ...(snapshot.source && { source: snapshot.source }), checkedAt: new Date().toISOString(), unfinished: [] };
  } catch (error) {
    if (error instanceof WpkgError && error.exitCode === EXIT_USAGE_OR_FREEZE) throw error;
    const failure = error instanceof WpkgError ? error : undefined;
    const reason = failure?.code ?? (error instanceof BlobSourceError ? error.status : "read_error");
    const code = failure?.exitCode ?? (error instanceof BlobSourceError && error.status !== "corrupt" ? EXIT_PRECONDITION : EXIT_IO_OR_CORRUPT);
    const message = error instanceof Error ? error.message : reason;
    throw new WpkgError(code, reason === "BACKUP_DISK_UNAVAILABLE" ? reason : "BACKUP_INCOMPLETE",
      `Not backed up on ${target}: ${message} Unverified: ${unfinished.map(item => typeof item === "string" ? item : item.recordId).join(", ")}.`,
      { status: "incomplete", mirror: target, ref, verifyOnly, checkedAt: new Date().toISOString(), unfinished,
        copied: disk?.copied ?? 0, reason, ...(failure?.details !== undefined && { cause: failure.details }) });
  }
}
