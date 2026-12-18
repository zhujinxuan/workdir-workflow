import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { StoreBlobLocation } from "../schemas/blob-remote.ts";
import { Sha256PrefixedSchema } from "../schemas/package.ts";
import { BlobSourceError } from "./blob-read.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { sha256Hex } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { prependMarkdownH1 } from "./markdown-heading.ts";
import type { PublishedRecord } from "./publication.ts";
import { putConditional, readVersioned } from "./publication-objects.ts";
import type { PublicationRemote } from "./publication-remote.ts";
import { packageHeading, type RecoveryManifest } from "./record-evidence.ts";
import type { VerifiedRecord } from "./records.ts";
import { WpkgError } from "./wpkg-error.ts";

const TitleSchema = z.object({
  version: z.literal(1), project: z.string(), pkgId: Sha256PrefixedSchema,
  revision: z.string().uuid(), title: z.string().min(1).refine(value => value.trim() === value && !/[\r\n]/.test(value)),
}).strict();

type Scope = { project: string; pkgId: string };
export interface TitleReport extends Scope {
  status: "available" | "absent" | "updated" | "unchanged" | "skipped" | "conflict" | "failed";
  title: string | null;
  reason?: string;
}

function location({ project, pkgId }: Scope): StoreBlobLocation {
  return { kind: "store", store: "wpkg-packages", path: `titles/${sha256Hex(project)}/${pkgId.slice(7)}.json` };
}

async function observe(remote: PublicationRemote, scope: Scope) {
  const object = await readVersioned(remote, location(scope));
  if (!object) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(object.bytes));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    throw new BlobSourceError("corrupt", "Invalid display title encoding");
  }
  const parsed = TitleSchema.safeParse(decoded);
  if (!parsed.success || parsed.data.project !== scope.project || parsed.data.pkgId !== scope.pkgId) {
    throw new BlobSourceError("corrupt", "Display title does not match its Project and Package");
  }
  return { title: parsed.data.title, etag: object.etag };
}

function failure(scope: Scope, error: unknown): TitleReport {
  if (error instanceof BlobSourceError) return { ...scope, status: "failed", title: null, reason: error.status };
  if (error instanceof WpkgError || (error instanceof Error && "code" in error)) {
    return { ...scope, status: "failed", title: null, reason: "local_read_error" };
  }
  throw error;
}

/** Resolve only by the verified origin. A directory snapshot is not authoritative for display. */
export async function readPublishedTitle(remote: PublicationRemote,
  recovery: Pick<RecoveryManifest, "pkgId"> & { origin: Pick<RecoveryManifest["origin"], "project"> }): Promise<TitleReport> {
  const scope = { project: recovery.origin.project, pkgId: recovery.pkgId };
  try {
    const observed = await observe(remote, scope);
    return { ...scope, status: observed ? "available" : "absent", title: observed?.title ?? null };
  } catch (error) { return failure(scope, error); }
}

/** Read the local H1 *after* observing the remote revision. Never replay a queued value against a new ETag. */
export async function syncPublicationTitle(remote: PublicationRemote, record: VerifiedRecord, initial: boolean): Promise<TitleReport> {
  const { origin } = record.manifest;
  const scope = { project: path.basename(path.dirname(record.caseDir)), pkgId: record.pkgId };
  const skipped = (reason: string): TitleReport => ({ ...scope, status: "skipped", title: null, reason });
  if (scope.project !== origin.project) return skipped("different_project");
  const authority = remote.config.projectSync?.authority;
  const canReplace = authority !== undefined && authority === remote.config.hostId;
  if (!canReplace && !(initial && origin.hostId === remote.config.hostId)) return skipped("authority_required");
  try {
    const prior = await observe(remote, scope);
    if (prior && !canReplace) return skipped("authority_required");
    const file = path.join(record.caseDir, "store", record.dirName, "README.md");
    assertNotFrozenLegacy([file], record.caseDir);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return skipped("unsafe_readme");
    const title = stat && packageHeading(fs.readFileSync(file), record.manifest.files.find(entry => entry.path === "README.md"))?.title;
    if (!title) return prior ? skipped("no_local_title") : { ...scope, status: "absent", title: null };
    if (prior?.title === title) return { ...scope, status: "unchanged", title };

    // A new revision even for A → B → A prevents an old conditional write from matching the second A.
    const body = jcsStringify({ ...scope, version: 1, revision: randomUUID(), title });
    const result = await putConditional(remote, location(scope), body, prior?.etag);
    if (result === "forbidden" || result === "unsupported") {
      return { ...scope, status: "failed", title: prior?.title ?? null, reason: result };
    }
    const current = await observe(remote, scope);
    if (current?.title === title) return { ...scope, status: "updated", title };
    return { ...scope, status: result === "conflict" ? "conflict" : "failed", title: current?.title ?? null,
      reason: result === "created" ? "readback_mismatch" : result };
  } catch (error) { return failure(scope, error); }
}

/** Called only on a private staging directory. Any other heading in the archived body is original content. */
export async function hydratePublishedTitle(remote: PublicationRemote, item: PublishedRecord, pkgDir: string): Promise<TitleReport> {
  const report = await readPublishedTitle(remote, item.recovery);
  if (report.title !== null) {
    const file = path.join(pkgDir, "README.md");
    const original = item.files.get("README.md");
    const bytes = original && await original.bytes();
    if (bytes && !isUtf8(bytes)) return { ...report, status: "failed", reason: "readme_encoding" };
    const body = bytes ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) : "";
    fs.writeFileSync(file, prependMarkdownH1(body, report.title));
  }
  return report;
}
