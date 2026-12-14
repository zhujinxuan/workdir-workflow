import { localBlobCandidates } from "../../core/blob-local.ts";
import { inspectManagedBlob } from "../../core/blob-preview.ts";
import { describeBlobLocation, parseBlobQuery, type BlobLocation } from "../../core/blob-read.ts";
import { requireBlobRemote } from "../../core/blob-remote.ts";
import { loadWpkgConfig } from "../../core/config.ts";
import { BLOB_SOURCE_ORDER, isRustFsBlobSource } from "../../schemas/blob-remote.ts";
import type { CommandSuccess, WpkgContext } from "../context.ts";

export async function previewBlob(ctx: WpkgContext, digest: string, size?: string): Promise<CommandSuccess> {
  const query = parseBlobQuery(digest, size);
  ctx.advisories.push("Preview may incur RustFS metadata request fees. It does not test or grant write access.");
  const { config } = loadWpkgConfig(ctx.configPath, ctx.env);
  const remote = requireBlobRemote(config.blobRemote);
  const decision = await inspectManagedBlob(remote, ctx.env, query);
  const candidates: { location: BlobLocation }[] = [];
  for (const source of remote.order ?? BLOB_SOURCE_ORDER) {
    if (!isRustFsBlobSource(source)) {
      for (const { location } of localBlobCandidates(config, query, ctx.cwd, ctx.env, source)) {
        candidates.push({ location });
      }
    } else if (source === "managed") {
      candidates.push({ location: decision.target.location });
    } else if (decision.sharedRecord.status === "found") {
      for (const location of decision.sharedRecord.record.locations) candidates.push({ location });
    }
  }
  const target = describeBlobLocation(decision.target.location);
  const action = decision.action === "backfill" ? "Backfill candidate" : "Not a backfill candidate";
  return {
    data: { ...decision, candidates },
    humanText: [
      `${action}: ${decision.sha256} at ${decision.checkedAt}. ${decision.reason}`,
      `Managed target: ${target} (${decision.target.status})`,
      ...candidates.map(candidate => `Candidate: ${describeBlobLocation(candidate.location)}`),
    ].join("\n"),
  };
}
