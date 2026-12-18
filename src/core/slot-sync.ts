import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { HostIdSchema, type WpkgConfig } from "../schemas/config.ts";
import { SlotSyncReceiptSchema, SlotSyncResultSchema, SlotYamlSchema, type SlotYaml } from "../schemas/delivery.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { Sha256PrefixedSchema } from "../schemas/package.ts";
import { discoverHddMirrorCandidates, inspectMirrorBlob, isOnlineHddMirror, verifiedPruneRetirement, type OnlineHddMirror } from "./blobs.ts";
import { readPushReceipt } from "./publication-receipts.ts";
import { publicationRemote, type PublicationEnv } from "./publication-remote.ts";
import { assertProjectAuthority } from "./config.ts";
import { listSlotNames, readSlotSnapshot } from "./current-slot.ts";
import { withFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { sha256Hex, sha256Prefixed } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { guardEvidencePath, installEvidence, RecoveryManifestSchema } from "./record-evidence.ts";
import { bindingTarget } from "./record-project.ts";
import { RecordInspection, type VerifiedRecord } from "./records.ts";
import { WpkgError } from "./wpkg-error.ts";

const Binding = RecoveryManifestSchema.pick({ origin: true, inputs: true, pkgId: true }).extend({
  recordId: Sha256PrefixedSchema, resultId: Sha256PrefixedSchema,
});
const Selection = z.object({
  project: z.string().min(1), authority: HostIdSchema,
  slots: z.array(Binding.extend({ generation: z.string().min(1), slotData: SlotYamlSchema })).min(1),
  records: z.array(Binding).min(1),
}).strict();
const Snapshot = Selection.extend({ version: z.literal(1), syncedAt: z.string().datetime(), revision: Sha256PrefixedSchema });
export type SlotSelection = z.infer<typeof Selection>;
type Snapshot = z.infer<typeof Snapshot>;
type Receipt = z.infer<typeof SlotSyncReceiptSchema>;
type SyncResult = z.infer<typeof SlotSyncResultSchema>;
type SyncConfig = NonNullable<WpkgConfig["projectSync"]>;
type Choice = { generation: string; slotData: SlotYaml };

function exact({ recordId, resultId, manifest: { pkgId, origin, inputs } }: VerifiedRecord) {
  return { recordId, resultId, pkgId, origin, inputs };
}

export function inspectSlot(project: string, { generation, slotData }: Choice, inspection: RecordInspection) {
  const { slot: name, pkg_id: pkgId, pkg_relpath: relpath } = slotData;
  const base = path.join(project, "registry", "current", name);
  return bindingTarget(project, { kind: "current", name, generation, pkgId, relpath, base, group: `current:${name}` }, inspection);
}

/** A Current Slot is a reference, not a materialization request. Only already
 * pinned, indirect Sources can rely on independent recovery evidence. */
export function assertSlotRecovery(
  inspection: RecordInspection, direct: ReadonlySet<VerifiedRecord>, config: WpkgConfig, env: PublicationEnv,
) {
  let disks: OnlineHddMirror[] | undefined;
  const verified = new Set<string>();
  let retirement: { digest: string; recheck: () => void } | undefined;
  for (const { record, chain, pinned, missingSource, manifest } of inspection.packages) {
    if (!missingSource) continue;
    const root = path.dirname(path.dirname(record.caseDir));
    if (!pinned || direct.has(record)) {
      // Partial eviction has removed the Store aliases, but a confirmed
      // retirement can still hold the actual local bytes. Do not hydrate or
      // settle it: the worker must see the new protection on resume.
      for (const entry of manifest.outputs) {
        if (fs.existsSync(path.join(record.caseDir, "store", record.dirName, "out", entry.path))) continue;
        if (retirement?.digest === entry.sha256) continue;
        const recheck = verifiedPruneRetirement(root, entry);
        if (!recheck) {
          throw new WpkgError(EXIT_PRECONDITION, "RECORD_FILES_MISSING", `Missing local Source files for ${record.pkgId}. Restore the exact Source before selection.`, { chain });
        }
        retirement = { digest: entry.sha256, recheck };
      }
      continue;
    }
    // A receipt establishes a verified independent copy at publication time;
    // it says nothing about current availability and cannot authorize pruning.
    if (config.packageRemote) {
      const receipt = readPushReceipt(publicationRemote(config, env), record.recordId);
      if (receipt?.hostId === record.manifest.origin.hostId && receipt.pkgId === record.pkgId) continue;
    }
    disks ??= [...discoverHddMirrorCandidates(config, env, root)].filter(isOnlineHddMirror);
    for (const entry of manifest.outputs) {
      if (verified.has(entry.sha256) || fs.existsSync(path.join(record.caseDir, "store", record.dirName, "out", entry.path))) continue;
      if (!disks.some(disk => inspectMirrorBlob(root, disk, entry.sha256, entry.size) === "verified")) {
        throw new WpkgError(EXIT_PRECONDITION, "RECORD_FILES_MISSING", `No independent recovery evidence for ${record.pkgId} / ${entry.path}.`, {
          chain, recordId: record.recordId, path: entry.path, sha256: entry.sha256,
        });
      }
      verified.add(entry.sha256);
    }
  }
  return retirement?.recheck;
}

/** Read only committed generations. The optional candidate is still private; pin it before publishing its pointer. */
export function exactSelection(projectDir: string, config: WpkgConfig, env: PublicationEnv, candidate?: Choice) {
  const authority = config.hostId;
  if (!authority) throw new WpkgError(EXIT_PRECONDITION, "RECORD_HOST_REQUIRED", "Set a stable hostId before synchronizing Current Slots.");
  const current = path.join(projectDir, "registry", "current");
  assertNotFrozenLegacy([current], projectDir);
  const inspection = RecordInspection.forUse(authority);
  const direct = new Set<VerifiedRecord>();
  // --latest is a non-writing observation, not a writer lock. Reject a
  // concurrent publication rather than combining two different selections.
  inspection.watch(current);
  const names = new Set(listSlotNames(current, true));
  if (candidate) names.add(candidate.slotData.slot);
  if (!names.size) throw new WpkgError(EXIT_PRECONDITION, "SLOT_NOT_FOUND", "No confirmed Current Slot to synchronize.");
  const pending = [];
  const slots = [];
  for (const name of [...names].sort()) {
    const slotDir = path.join(current, name);
    let choice = candidate?.slotData.slot === name ? candidate : undefined;
    if (!choice) {
      inspection.watch(slotDir);
      inspection.watch(path.join(current, `.wpkg-slot-${name}.active`));
      const snapshot = readSlotSnapshot(slotDir);
      if (!snapshot) throw new WpkgError(EXIT_PRECONDITION, "SLOT_RECOVERY_UNPROVEN", `Cannot establish the active generation of ${slotDir}.`, { slotDir });
      const { storage, slotData } = snapshot;
      assertNotFrozenLegacy([storage.dir], projectDir);
      inspection.watch(path.join(storage.dir, "slot.yaml"));
      choice = { generation: storage.kind === "managed" ? path.basename(storage.dir) : slotData.updated_at, slotData };
    }
    const target = inspectSlot(projectDir, choice, inspection);
    direct.add(target.record);
    if (!target.pinned) {
      if (choice !== candidate) throw new WpkgError(EXIT_PRECONDITION, "SLOT_BINDING_UNPROVEN", `Verify the existing current:${name} binding before synchronizing it.`, { slotDir });
      pending.push(target);
    }
    slots.push({ ...choice, ...exact(target.record) });
  }
  const recheck = assertSlotRecovery(inspection, direct, config, env);
  const records = new Map(inspection.records.map(record => [record.recordId, exact(record)]));
  const selection = Selection.parse({ project: path.basename(projectDir), authority, slots, records: [...records.values()] });
  if (candidate) {
    inspection.commit();
    for (const target of pending) installEvidence(target.reference.evidencePath, target.value);
  } else inspection.assertStable();
  return { selection, recheck };
}

function snapshotFile(config: SyncConfig, project: string) {
  // Never create a missing mount point or traverse a link supplied by the share.
  if (!fs.lstatSync(config.root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new WpkgError(EXIT_PRECONDITION, "SLOT_NAS_UNAVAILABLE", `Project sync root unavailable: ${config.root}. No cached selection was used.`);
  }
  assertNotFrozenLegacy([config.root], config.root);
  return path.join(config.root, `slots-${sha256Hex(project)}.json`);
}

function ordinaryFile(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new WpkgError(EXIT_PRECONDITION, "REAL_PATH_CONFLICT", `Expected an ordinary file at ${file}.`);
  return !!stat;
}

function readSnapshot(file: string, project: string): Snapshot | undefined {
  if (!ordinaryFile(file)) return undefined;
  const invalid = () => new WpkgError(EXIT_IO_OR_CORRUPT, "SLOT_SNAPSHOT_INVALID", `Incomplete or corrupt Current Slot snapshot for ${project}. Do not select a fallback.`);
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) {
    if (error instanceof SyntaxError) throw invalid();
    throw error;
  }
  const parsed = Snapshot.safeParse(raw);
  if (!parsed.success) throw invalid();
  const { revision, ...value } = parsed.data;
  if (project !== value.project || revision !== sha256Prefixed(jcsStringify(value))) throw invalid();
  const records = new Map(value.records.map(record => [record.recordId, record]));
  const visited = new Set<string>();
  const names = new Set<string>();
  for (const { slotData, generation: _, ...binding } of value.slots) {
    const root = records.get(binding.recordId);
    if (names.has(slotData.slot) || !root || slotData.pkg_id !== binding.pkgId || jcsStringify(root) !== jcsStringify(binding)) throw invalid();
    names.add(slotData.slot);
    const pending = [root];
    while (pending.length) {
      const record = pending.pop()!;
      if (visited.has(record.recordId)) continue;
      visited.add(record.recordId);
      for (const input of record.inputs) {
        const parent = records.get(input.recordId);
        if (!parent || parent.pkgId !== input.pkgId || parent.origin.hostId !== input.hostId) throw invalid();
        pending.push(parent);
      }
    }
  }
  if (visited.size !== value.records.length) throw invalid();
  return parsed.data;
}

export function syncedSelection(config: WpkgConfig, project: string) {
  if (!config.projectSync) throw new WpkgError(EXIT_PRECONDITION, "SLOT_SYNC_REQUIRED", "Configure projectSync before reading the NAS.");
  const snapshot = readSnapshot(snapshotFile(config.projectSync, project), project);
  if (!snapshot) throw new WpkgError(EXIT_PRECONDITION, "SLOT_NOT_SYNCED", `No complete NAS selection for ${project}. Wait for synchronization.`);
  return { ...snapshot, scope: "last-complete-sync", mayBeStale: true };
}

function atomicJson(file: string, value: unknown) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx");
  try {
    try {
      fs.writeFileSync(fd, jcsStringify(value));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    ordinaryFile(file);
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function receipt({ authority, revision, syncedAt, slots }: Snapshot): Receipt {
  return { authority, revision, syncedAt, slots: slots.map(({ slotData: { slot }, pkgId, recordId }) => ({ slot, pkgId, recordId })) };
}

/** The local Project lock spans selection and publication, never queue a captured value. A retry is not a takeover. */
export function publishSelection(projectDir: string, config: SyncConfig, selection: SlotSelection, chosenSlot?: string): SyncResult {
  const { project, authority } = selection;
  let lastComplete: Receipt | null = null;
  let observed: SyncResult["observed"] = "unknown";
  try {
    const memo = path.join(projectDir, ".wpkg", "sync", `slots-${sha256Hex(config.root)}.json`);
    guardEvidencePath(memo);
    if (ordinaryFile(memo)) {
      lastComplete = SlotSyncReceiptSchema.parse(JSON.parse(fs.readFileSync(memo, "utf8")));
      observed = "last-known";
    }
    const file = snapshotFile(config, project);
    return withFileLock(`${file}.lock`, () => {
      const previous = readSnapshot(file, project);
      const expected = lastComplete?.revision;
      observed = "nas";
      lastComplete = previous ? receipt(previous) : null;
      const { revision: _, syncedAt: __, version: ___, ...prior } = previous ?? {};
      if (!previous || jcsStringify(prior) !== jcsStringify(selection)) {
        // An old writer paused between activation and NAS publication may
        // resume here *after* a takeover. Its earlier receipt fences that write.
        const handover = chosenSlot && previous && previous.authority !== authority &&
          (expected === undefined || expected === previous.revision);
        const byName = new Map(selection.slots.map(item => [item.slotData.slot, item]));
        // A new interactive host can make an explicit choice, but must neither
        // erase nor silently change other choices from an incomplete Registry.
        if (previous && ((!handover && (previous.authority !== authority || previous.revision !== expected)) ||
          previous.slots.some(item => {
            const next = byName.get(item.slotData.slot);
            return !next || (handover && chosenSlot !== item.slotData.slot && jcsStringify(item) !== jcsStringify(next));
          }))) {
          return { status: "conflict", observed, lastComplete, reason: "NAS has a different Registry. Preserve both choices; a retry cannot take authority or replace unconfirmed Slots." };
        }
        const payload = { ...selection, version: 1 as const, syncedAt: new Date().toISOString() };
        const snapshot = { ...payload, revision: sha256Prefixed(jcsStringify(payload)) };
        atomicJson(file, snapshot);
        lastComplete = receipt(snapshot);
      }
      if (expected !== lastComplete?.revision) {
        fs.mkdirSync(path.dirname(memo), { recursive: true });
        atomicJson(memo, lastComplete);
      }
      return { status: "synced", lastComplete, observed };
    });
  } catch (error) {
    return { status: "pending", lastComplete, observed, reason: error instanceof Error ? error.message : String(error) };
  }
}

export function syncCurrentSlots(projectDir: string, config: WpkgConfig, env: PublicationEnv) {
  assertProjectAuthority(config);
  const sync = config.projectSync;
  if (!sync) throw new WpkgError(EXIT_PRECONDITION, "SLOT_SYNC_REQUIRED", "Configure projectSync before synchronizing Current Slots.");
  const lock = path.join(projectDir, ".wpkg-current-slots.lock");
  assertNotFrozenLegacy([lock], projectDir);
  return withFileLock(lock, () => {
    const { selection } = exactSelection(projectDir, config, env);
    const result = publishSelection(projectDir, sync, selection);
    if (result.status !== "synced") throw new WpkgError(EXIT_PRECONDITION, "SLOT_SYNC_BLOCKED", result.reason!, { localEffective: true, sync: result });
    return { ...selection, localEffective: true, sync: result };
  });
}
