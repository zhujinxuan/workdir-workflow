import fs from "node:fs";
import { z } from "zod";
import { ConfirmedPruneIntent } from "../schemas/blob-work.ts";
import type { BlobRemoteConfig } from "../schemas/blob-remote.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import { EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { backfillManagedBlob } from "./blob-backfill.ts";
import { BlobNotVerifiedError, BlobSourceError, readBlobCandidates, verifyBlobCandidates, type BlobQuery } from "./blob-read.ts";
import { managedBlobLocation, requireBlobRemote, resolveRustFsEndpoint, rustFsCandidate } from "./blob-remote.ts";
import { PruneRoundProgress, pruneFileIdentity } from "./blob-prune-round.ts";
import { sharedBlobCandidates } from "./blob-shared.ts";
import { enqueueBlobWork, latestPruneWork, PRUNE_WORK_KIND, type BlobWorkHandler, type BlobWorkTarget } from "./blob-work-queue.ts";
import { bindRustFsPruneTarget, blobCacheWatermarks, pruneBlobs, resolveWorkdirsRoot, scanLocalBlobs, storeVerifiedBlobSnapshot } from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";

type Env = Readonly<Record<string, string | undefined>>;
const UploadCheckpoint = z.object({ status: z.literal("uploaded_unverified"), size: z.number().int().nonnegative().safe(), checkedAt: z.string() });

function sameTarget(left: BlobWorkTarget | null, right: BlobWorkTarget | null): boolean {
  return left !== null && right !== null &&
    left.origin === right.origin && left.bucket === right.bucket && left.prefix === right.prefix;
}

/** Only local configuration is used to identify the exact RustFS namespace. */
export function rustFsBlobWorkTarget(remote: BlobRemoteConfig, env: Env, store: string): BlobWorkTarget {
  const address = Object.hasOwn(remote.stores, store) ? remote.stores[store] : undefined;
  if (address === undefined) {
    throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_TARGET_NOT_CONFIGURED", "The selected RustFS store is not configured.");
  }
  try {
    return { origin: new URL(resolveRustFsEndpoint(remote, env)).origin, bucket: address.bucket, prefix: address.prefix ?? "" };
  } catch (error) {
    if (!(error instanceof BlobSourceError)) throw error;
    throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_TARGET_NOT_CONFIGURED", error.message);
  }
}

export function enqueueBlobBackfill(root: string, config: WpkgConfig, env: Env, query: BlobQuery) {
  const remote = requireBlobRemote(config.blobRemote);
  return enqueueBlobWork(root, {
    kind: "backfill", key: query.sha256, sha256: query.sha256, size: query.size ?? null,
    target: rustFsBlobWorkTarget(remote, env, remote.managedStore),
  });
}

export function enqueueBlobPrefetch(root: string, config: WpkgConfig, env: Env, query: BlobQuery, store?: string) {
  const remote = requireBlobRemote(config.blobRemote);
  if (fs.lstatSync(root, { throwIfNoEntry: false }) === undefined) {
    assertNotFrozenLegacy([], root);
    throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_ROOT_MISSING",
      `Workdirs root does not exist: ${root}. Use an existing Workdirs root or start a v5 Case with wpkg case new.`);
  }
  return enqueueBlobWork(root, {
    kind: "prefetch", key: query.sha256, sha256: query.sha256, size: query.size ?? null,
    target: rustFsBlobWorkTarget(remote, env, store ?? remote.managedStore),
  });
}

function pruneReadbackTarget(config: WpkgConfig, env: Env, root: string): BlobWorkTarget | null {
  const direct = bindRustFsPruneTarget(config, root);
  if ("reason" in direct) return null;
  try {
    return rustFsBlobWorkTarget(direct.remote, env, direct.remote.managedStore);
  } catch (error) {
    if (error instanceof WpkgError && error.code === "BLOB_WORK_TARGET_NOT_CONFIGURED") return null;
    throw error;
  }
}

export function confirmBlobPrune(root: string, config: WpkgConfig, env: Env, cwd: string) {
  assertNotFrozenLegacy([root], cwd);
  const latest = latestPruneWork(root);
  if (latest !== null && (latest.state === "pending" || latest.state === "running")) {
    return { ...latest, workdirsRoot: root, received: true as const, reused: true };
  }
  const watermarks = blobCacheWatermarks(config);
  const blobs = scanLocalBlobs(root);
  const localBytes = blobs.reduce((sum, blob) => sum + blob.size, 0);
  if (localBytes < watermarks.highWaterBytes) {
    return { state: "below-high-water" as const, workdirsRoot: root, localBytes, ...watermarks };
  }
  const rootStat = fs.lstatSync(root, { bigint: true });
  const intent = ConfirmedPruneIntent.parse({
    ...watermarks, rootIdentity: pruneFileIdentity(rootStat), readbackTarget: pruneReadbackTarget(config, env, root),
    hddIds: (config.mirrors?.removableHdds ?? []).map(hdd => hdd.mirror_uuid.trim().toLowerCase()),
    // The worker may shrink this set, but bytes appearing after confirmation
    // are not in the user's authorization even if the worker starts later.
    candidates: blobs.flatMap(blob => {
      const stat = fs.lstatSync(blob.blobPath, { bigint: true, throwIfNoEntry: false });
      return stat?.isFile() && stat.size === BigInt(blob.size)
        ? [{ sha256: blob.sha256, size: blob.size, identity: pruneFileIdentity(stat) }] : [];
    }),
  });
  const receipt = enqueueBlobWork(root, {
    kind: PRUNE_WORK_KIND, key: latest?.taskId ?? "first", target: null, sha256: null, size: null, payload: intent,
  });
  return { ...receipt, workdirsRoot: root };
}

export function blobWorkHandlers(
  config: WpkgConfig, env: Env, cwd: string, workdirsRoot = resolveWorkdirsRoot(config, cwd),
): Readonly<Record<string, BlobWorkHandler>> {
  const backfill: BlobWorkHandler = async (task, noteUpload) => {
    const remote = requireBlobRemote(config.blobRemote);
    const current = rustFsBlobWorkTarget(remote, env, remote.managedStore);
    if (!sameTarget(task.target, current)) {
      throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_TARGET_CHANGED",
        "The configured managed RustFS target no longer matches this task. Restore the originally authorized endpoint, bucket and prefix before retrying.");
    }
    if (task.sha256 === null) throw new Error("Backfill requires a digest");
    const previousUpload = task.result === null ? null : UploadCheckpoint.parse(task.result);
    const size = previousUpload?.size ?? task.size;
    const query: BlobQuery = { sha256: task.sha256, ...(size === null ? {} : { size }) };
    const location = managedBlobLocation(remote, query);
    if (previousUpload !== null) {
      // A checkpointed upload is only claimed on explicit retry. Recreate
      // only after the exact GET says missing AND normal backfill rechecks
      // the shared record and HEAD (both before and under the write lock).
      try {
        const result = await readBlobCandidates(query, [rustFsCandidate(remote, env, location)]);
        return { state: "verified", result };
      } catch (error) {
        if (!(error instanceof BlobNotVerifiedError)) throw error;
        const status = error.attempts[0]?.status;
        if (status !== "missing") {
          throw new WpkgError(error.exitCode, status === "corrupt" ? "BLOB_BACKFILL_CONFLICT" : "BLOB_BACKFILL_READBACK_FAILED", error.message);
        }
      }
    }
    const result = await backfillManagedBlob(config, env, cwd, query, (size, checkedAt) =>
      noteUpload({ status: "uploaded_unverified", sha256: query.sha256, location, size, checkedAt }));
    if (result.status === "registered") return { state: "registered", result };
    if (result.status === "already_verified") return { state: "verified", result: { ...result, status: "verified" } };
    return { state: "uploaded_unverified", result };
  };
  const prefetch: BlobWorkHandler = async task => {
    const remote = requireBlobRemote(config.blobRemote);
    const target = task.target;
    if (target === null || task.sha256 === null) throw new Error("Prefetch requires a digest and RustFS target");
    // Match the physical namespace, not an alias that may have been rebound.
    const stores = Object.keys(remote.stores).filter(id => {
      const address = remote.stores[id]!;
      return address.bucket === target.bucket && (address.prefix ?? "") === target.prefix;
    });
    const [store] = stores;
    if (store === undefined || rustFsBlobWorkTarget(remote, env, store).origin !== target.origin) {
      throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_TARGET_CHANGED",
        "The captured RustFS endpoint, bucket and prefix are no longer configured. Restore the original target before retrying.");
    }
    const query: BlobQuery = { sha256: task.sha256, ...(task.size === null ? {} : { size: task.size }) };
    const candidates = async function* () {
      // Preserve the direct content-addressed path as the no-lookup fast path.
      yield rustFsCandidate(remote, env, { ...managedBlobLocation(remote, query), store });
      yield* sharedBlobCandidates(remote, env, query, location => stores.includes(location.store));
    };
    const { verified, alreadyExisted } = await storeVerifiedBlobSnapshot(
      workdirsRoot, snapshot => verifyBlobCandidates(query, candidates(), snapshot), query.sha256,
    );
    return { state: "verified", result: { ...verified, alreadyExisted } };
  };
  const prune: BlobWorkHandler = async (task, _noteUpload, checkpoint) => {
    const intent = ConfirmedPruneIntent.parse(task.payload);
    const progress = task.result === null ? null : PruneRoundProgress.parse(task.result);
    const stat = fs.lstatSync(workdirsRoot, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isDirectory() || pruneFileIdentity(stat) !== intent.rootIdentity) {
      throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_ROOT_CHANGED", "The original Workdirs root no longer matches this confirmed prune round.");
    }
    const target = pruneReadbackTarget(config, env, workdirsRoot);
    const expected = intent.readbackTarget;
    const result = await pruneBlobs({
      config, cwd, env, budget: `${intent.lowWaterBytes}B`,
      round: {
        taskId: task.taskId, intent, progress,
        checkpoint: (next, candidates) => checkpoint(next, candidates === undefined ? undefined : { ...intent, candidates }),
        readbackStillMatches: sameTarget(target, expected),
      },
    });
    return { state: "completed", result: { ...result, checkedAt: new Date().toISOString() } };
  };
  return { backfill, prefetch, [PRUNE_WORK_KIND]: prune };
}
