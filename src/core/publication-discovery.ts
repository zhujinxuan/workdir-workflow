import type { Database } from "bun:sqlite";
import { z } from "zod";
import { EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import { PackageRoleSchema } from "../schemas/package.ts";
import { WpkgError } from "./exit.ts";
import { CatalogRowSchema } from "./publication-catalog.ts";
import { indexedSource, openDiscoveryIndex, refreshSource, type Refresh } from "./publication-index.ts";
import type { PublicationRemote } from "./publication-remote.ts";
import { groupResults } from "./publication-results.ts";
import { readPublishedTitle } from "./publication-title.ts";

export interface DiscoveryFilters {
  host?: string | undefined;
  project?: string | undefined;
  case?: string | undefined;
  location?: string | undefined;
  role?: string | undefined;
  record?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  expand: boolean;
  offline: boolean;
}

const digest = z.string().regex(/^(?:sha256:)?[a-f0-9]{1,64}$/i).transform(value => `sha256:${value.toLowerCase().replace(/^sha256:/, "")}*`);
const timestamp = z.string().datetime({ offset: true }).transform(value => Date.parse(value)).refine(Number.isFinite);
const query = z.object({
  project: z.string().min(1).optional(), caseName: z.string().min(1).optional(), location: z.string().min(1).optional(),
  role: PackageRoleSchema.optional(), pkg: digest.optional(), record: digest.optional(), since: timestamp.optional(), until: timestamp.optional(),
});

function search(db: Database | null, hosts: readonly string[], filter: z.infer<typeof query>, expand: boolean) {
  if (!db) return [];
  const where = [`host IN (${hosts.map(() => "?").join(",")})`];
  const args: (string | number)[] = [...hosts];
  for (const [field, value] of Object.entries(filter)) {
    if (value === undefined) continue;
    // Only the fixed schema above supplies SQL names. User values are always parameters.
    where.push(field === "since" ? "sealed>=?" : field === "until" ? "sealed<=?" :
      field === "pkg" || field === "record" ? `${field} GLOB ?` : `${field}=?`);
    args.push(value);
  }
  const candidates = db.query<{ payload: string }, (string | number)[]>(
    `SELECT payload FROM records WHERE ${where.join(" AND ")} ORDER BY pkg, project, caseName, host, record`).all(...args);
  const upstream = db.query<{ payload: string }, [string, string]>("SELECT payload FROM records WHERE host=? AND record=?");
  return groupResults(candidates.map(item => CatalogRowSchema.parse(JSON.parse(item.payload))), expand, input => {
    if (!hosts.includes(input.hostId)) return undefined;
    const found = upstream.get(input.hostId, input.recordId);
    return found ? CatalogRowSchema.parse(JSON.parse(found.payload)) : undefined;
  });
}

/** Display state is independent of the immutable result comparison and the catalog refresh transaction. */
async function title(remote: PublicationRemote, db: Database, project: string, pkgId: string, online: boolean) {
  const prior = db.query<{ title: string | null; checkedAt: string }, [string, string]>(
    "SELECT title, checkedAt FROM titles WHERE project=? AND pkg=?").get(project, pkgId);
  const observed = online ? await readPublishedTitle(remote, { pkgId, origin: { project } }) : undefined;
  if (!observed || observed.status === "failed") {
    return { title: prior?.title ?? null, checkedAt: prior?.checkedAt ?? null, stale: true, reason: observed?.reason ?? "not_refreshed" };
  }
  const checkedAt = new Date().toISOString();
  db.query(`INSERT INTO titles VALUES (?, ?, ?, ?) ON CONFLICT(project,pkg) DO UPDATE SET
    title=excluded.title, checkedAt=excluded.checkedAt WHERE titles.checkedAt=?`).run(project, pkgId, observed.title, checkedAt, prior?.checkedAt ?? null);
  return { title: observed.title, checkedAt, stale: false };
}

export async function discoverPackages(remote: PublicationRemote, cwd: string, flags: DiscoveryFilters, prefix?: string) {
  const parsed = query.safeParse({ project: flags.project, caseName: flags.case, location: flags.location, role: flags.role,
    pkg: prefix, record: flags.record, since: flags.since, until: flags.until });
  if (!parsed.success || (parsed.data.since !== undefined && parsed.data.until !== undefined && parsed.data.since > parsed.data.until) ||
      (flags.host !== undefined && !remote.sources.includes(flags.host))) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_DISCOVERY_FILTER",
      "Use a configured Host, nonempty origin filters, a Package role, 1–64 hex digits per ID and an ordered ISO timestamp range with zones.");
  }
  const hosts = flags.host ? [flags.host] : remote.sources;
  const index = openDiscoveryIndex(remote, cwd, flags.offline);
  using db = index.db;
  const refreshes = new Map<string, Refresh>();
  if (!flags.offline && db) for (const host of hosts) refreshes.set(host, await refreshSource(remote, db, host));
  const select = () => ({
    sources: hosts.map(host => indexedSource(db, host, refreshes.get(host))),
    groups: search(db, hosts, parsed.data, flags.expand),
  });
  const { sources, groups } = db ? db.transaction(select)() : select();
  const unchecked = remote.sources.filter(host => !hosts.includes(host) || refreshes.get(host)?.reason !== null);
  let matches = 0;
  for (const group of groups) {
    const titles = new Map<string, Promise<{ title: string | null; checkedAt: string | null; stale: boolean; reason?: string }>>();
    for (const result of group.results) {
      matches += result.count;
      if (flags.expand && db) for (const item of result.records) {
        let display = titles.get(item.project);
        if (!display) {
          display = title(remote, db, item.project, item.pkgId, !unchecked.includes(item.hostId));
          titles.set(item.project, display);
        }
        item.display = await display;
      }
    }
  }
  return { target: remote.target, indexPath: index.indexPath, checkedAt: new Date().toISOString(), sources, unchecked,
    matches, groups, choiceRequired: matches > 1 || groups.some(group => group.results.some(result => !result.resultId)),
    scope: "Indexed metadata only. No guarantee of latest, uniqueness, nonpublication or current recoverability. Verify exact IDs before use." };
}
