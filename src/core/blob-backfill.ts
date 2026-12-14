import type { BlobRemoteConfig, StoreBlobLocation } from "../schemas/blob-remote.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { localBlobCandidates } from "./blob-local.ts";
import { inspectManagedBlob } from "./blob-preview.ts";
import { BlobNotVerifiedError, describeBlobLocation, readBlobCandidates, withVerifiedBlobSnapshot, type BlobQuery } from "./blob-read.ts";
import { requireBlobRemote, resolveRustFsCredentials, resolveRustFsEndpoint, resolveRustFsObject, rustFsCandidate } from "./blob-remote.ts";
import { withBlobWriteLock } from "./blob-write-lock.ts";
import { WpkgError } from "./exit.ts";

type Env = Readonly<Record<string, string | undefined>>;

const NO_RCLONE_CONFIG = process.platform === "win32" ? "NUL" : "/dev/null";

function findConditionalRclone(env: Env) {
  const executable = Bun.which("rclone");
  if (executable === null) return;
  try {
    const result = Bun.spawnSync([executable, "version", "--config", NO_RCLONE_CONFIG], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore",
      env: process.platform === "win32" && env.SystemRoot ? { SystemRoot: env.SystemRoot } : {},
    });
    const version = /^rclone v(\S+)/.exec(result.stdout.toString())?.[1];
    // Before v1.72, rclone could accept --header-upload but omit If-None-Match from S3 PUTs.
    if (result.exitCode === 0 && version !== undefined && Bun.semver.satisfies(version, ">=1.72.0")) return executable;
  } catch {
    // Treat an unreadable version as unsupported, without exposing subprocess output.
  }
}

async function uploadSnapshot(executable: string, remote: BlobRemoteConfig, env: Env, location: StoreBlobLocation, staged: string, size: number) {
  const { bucket, key } = resolveRustFsObject(remote, location);
  const { accessKeyId, secretAccessKey, sessionToken } = resolveRustFsCredentials(remote, env);
  // A single conditional PUT is required. Multipart completion would not carry the creation precondition.
  const args = [executable, "rcat", `:s3:${bucket}/${key}`, "--size", String(size),
    "--config", NO_RCLONE_CONFIG,
    "--s3-provider", "Other", "--s3-endpoint", resolveRustFsEndpoint(remote, env), "--s3-region", remote.region,
    "--s3-force-path-style", "--s3-encoding", "None", "--s3-no-check-bucket", "--s3-no-head", "--s3-no-head-object",
    "--s3-use-multipart-uploads=false", "--s3-use-presigned-request=false", "--header-upload", "If-None-Match: *",
    // rcat versions that check an upload can delete it on mismatch. Keep verification in wpkg.
    "--ignore-size", "--ignore-checksum",
    "--retries", "1", "--low-level-retries", "1"];
  // Supply only what this transfer needs. Never surface rclone's output, which may include server-provided text.
  try {
    const child = Bun.spawn(args, {
      stdin: Bun.file(staged), stdout: "ignore", stderr: "ignore",
      env: {
        ...(process.platform === "win32" && env.SystemRoot ? { SystemRoot: env.SystemRoot } : {}),
        RCLONE_S3_ACCESS_KEY_ID: accessKeyId,
        RCLONE_S3_SECRET_ACCESS_KEY: secretAccessKey,
        ...(sessionToken === undefined ? {} : { RCLONE_S3_SESSION_TOKEN: sessionToken }),
      },
    });
    const code = await child.exited;
    return code === 0 ? undefined : `rclone exited with status ${code}`;
  } catch {
    return "rclone could not run the conditional upload";
  }
}

async function checkDestination(remote: BlobRemoteConfig, env: Env, query: BlobQuery) {
  const { checkedAt, sharedRecord, target, action, reason } = await inspectManagedBlob(remote, env, query);
  const details = { sha256: query.sha256, location: target.location, checkedAt };
  if (action === "backfill") return { ...details, status: "absent" as const };
  if (sharedRecord.status === "found") {
    return { ...details, status: "registered" as const, recordLocation: sharedRecord.location, reason };
  }
  const targetName = describeBlobLocation(target.location);
  if (target.status !== "present") {
    throw new WpkgError(sharedRecord.status === "malformed" ? EXIT_IO_OR_CORRUPT : EXIT_PRECONDITION, "BLOB_BACKFILL_TARGET_UNKNOWN",
      `Cannot backfill ${query.sha256} at ${targetName} (${checkedAt}): ${reason}`,
      { ...details, status: "target_unknown", sharedRecord, target, reason });
  }
  try {
    const verified = await readBlobCandidates(query, [rustFsCandidate(remote, env, target.location)]);
    return { ...verified, status: "already_verified" as const };
  } catch (error) {
    if (!(error instanceof BlobNotVerifiedError)) throw error;
    const conflict = error.attempts.some(attempt => attempt.status === "corrupt");
    const message = conflict ? "Existing managed blob conflicts with the expected bytes" : "Existing managed blob could not be verified";
    throw new WpkgError(error.exitCode, conflict ? "BLOB_BACKFILL_CONFLICT" : "BLOB_BACKFILL_TARGET_UNKNOWN",
      `${message} at ${targetName}. ${error.message}`,
      { ...details, checkedAt: new Date().toISOString(), status: conflict ? "conflict" : "target_unknown", attempts: error.attempts });
  }
}

export async function backfillManagedBlob(
  config: WpkgConfig, env: Env, cwd: string, query: BlobQuery,
  noteUpload?: (size: number, checkedAt: string) => void,
) {
  const remote = requireBlobRemote(config.blobRemote);
  const initial = await checkDestination(remote, env, query);
  if (initial.status !== "absent") return initial;
  const executable = findConditionalRclone(env);
  if (executable === undefined) {
    const reason = "rclone v1.72.0 or newer is required on PATH for conditional S3 uploads";
    throw new WpkgError(EXIT_PRECONDITION, "BLOB_BACKFILL_RCLONE_UNSUPPORTED",
      `Cannot backfill ${query.sha256} at ${describeBlobLocation(initial.location)} (${initial.checkedAt}): ${reason}.`,
      { ...initial, status: "rclone_unsupported", reason });
  }
  try {
    return await withVerifiedBlobSnapshot(query, localBlobCandidates(config, query, cwd, env), (staged, source) =>
      withBlobWriteLock(remote, env, query, async () => {
        // Registration and managed object state may have changed while we read the local source.
        const current = await checkDestination(remote, env, query);
        if (current.status !== "absent") return current;
        const failure = await uploadSnapshot(executable, remote, env, current.location, staged, source.size);
        if (failure === undefined) {
          const checkedAt = new Date().toISOString();
          noteUpload?.(source.size, checkedAt);
          return {
            sha256: query.sha256, status: "uploaded_unverified" as const, location: current.location,
            size: source.size, checkedAt, source: source.location, attempts: source.attempts,
          };
        }
        // A concurrent successful PUT and an ambiguous upload failure are resolved by a new observation.
        const after = await checkDestination(remote, env, query);
        if (after.status === "already_verified") return after;
        const reason = `${failure}; no managed upload was confirmed${after.status === "registered" ? `; ${after.reason}` : ""}`;
        throw new WpkgError(EXIT_IO_OR_CORRUPT, "BLOB_BACKFILL_UPLOAD_FAILED",
          `Could not backfill ${query.sha256} at ${describeBlobLocation(current.location)} (${after.checkedAt}): ${reason}.`,
          { ...after, status: "upload_failed", source: source.location, attempts: source.attempts, reason });
      }));
  } catch (error) {
    if (!(error instanceof BlobNotVerifiedError)) throw error;
    throw new WpkgError(error.exitCode, "BLOB_BACKFILL_NO_SOURCE",
      `No verified local source for the managed target ${describeBlobLocation(initial.location)}. ${error.message}`,
      { ...initial, checkedAt: new Date().toISOString(), status: "no_verified_source", attempts: error.attempts });
  }
}
