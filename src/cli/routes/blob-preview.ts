import { inspectManagedBlob } from "../../core/blob-preview.ts";
import { describeBlobLocation, parseBlobQuery } from "../../core/blob-read.ts";
import { requireBlobRemote } from "../../core/blob-remote.ts";
import { loadWpkgConfig } from "../../core/config.ts";
import type { CommandSuccess, WpkgContext } from "../context.ts";

export async function previewBlob(ctx: WpkgContext, digest: string, size?: string): Promise<CommandSuccess> {
  const query = parseBlobQuery(digest, size);
  ctx.advisories.push("Preview may incur RustFS metadata request fees. It does not test or grant write access.");
  const { config } = loadWpkgConfig(ctx.configPath, ctx.env);
  const remote = requireBlobRemote(config.blobRemote);
  const decision = await inspectManagedBlob(remote, ctx.env, query);
  const candidates = decision.sharedRecord.status === "found"
    ? decision.sharedRecord.record.locations.map(location => ({ location }))
    : [];
  candidates.push({ location: decision.target.location });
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
