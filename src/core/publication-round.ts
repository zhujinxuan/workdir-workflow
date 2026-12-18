import type { Database } from "bun:sqlite";
import path from "node:path";
import { z } from "zod";
import { BlobWorkTargetSchema } from "../schemas/blob-work.ts";
import { HostIdSchema } from "../schemas/config.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { PackageRoleSchema, Sha256PrefixedSchema } from "../schemas/package.ts";
import { openBlobPolicyDb } from "./blob-policy.ts";
import { WpkgError } from "./exit.ts";
import { RecoveryManifestSchema } from "./record-evidence.ts";
import type { VerifiedRecord } from "./records.ts";
import type { PublicationReport } from "./publication.ts";

const Pin = RecoveryManifestSchema.pick({ origin: true, pkgId: true, inputs: true }).extend({
  recordId: Sha256PrefixedSchema, role: PackageRoleSchema, dirName: RecoveryManifestSchema.shape.origin.shape.dirName,
});
export type PushPin = z.infer<typeof Pin>;
export function pin(record: VerifiedRecord): PushPin {
  const { pkgId, recordId, role, dirName, manifest: { origin, inputs } } = record;
  return { pkgId, recordId, role, dirName, origin, inputs };
}

const Issue = z.object({ path: z.string(), reason: z.string(), chain: z.array(z.string()), message: z.string(), conflict: z.boolean() });
export type PushIssue = z.infer<typeof Issue>;
const Selection = z.object({ caseDir: z.string(), pins: z.array(Pin), issues: z.array(Issue) });
export type PushSelection = z.infer<typeof Selection>;
const Intent = z.object({ roundId: z.string().uuid(), root: z.string(), rootIdentity: z.string(), hostId: HostIdSchema,
  target: BlobWorkTargetSchema, scope: z.enum(["root", "package"]), selected: Sha256PrefixedSchema.optional(),
  startedAt: z.string().datetime(), cases: z.array(z.string()), inaccessible: z.array(Issue) });
export type PushIntent = z.infer<typeof Intent>;

type Observation = { state: "accepted" | "running" | "finished"; issues: PushIssue[]; finishedAt?: string;
  catalogs?: unknown[]; titleSync?: unknown[]; affected?: { chain: string[]; reason: string }[] };

function missing(): never {
  throw new WpkgError(EXIT_PRECONDITION, "PUSH_ROUND_NOT_FOUND", "No such Push round in the configured root. Use --status latest to find the latest round.");
}

/** Keep the session journal separate from permanent evidence. One transaction fixes a Case before any network I/O. */
export class PushRound {
  private constructor(private db: Database, readonly intent: PushIntent, readonly selections: Map<string, PushSelection>,
    readonly reports: Map<string, PublicationReport>, public observation: Observation) {}

  [Symbol.dispose]() { this.db.close(); }

  static create(intent: PushIntent, selected?: PushSelection) {
    const db = openBlobPolicyDb(intent.root, "write");
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS push_rounds (id TEXT PRIMARY KEY, intent TEXT NOT NULL, observation TEXT NOT NULL) STRICT;
          CREATE TABLE IF NOT EXISTS push_cases (round_id TEXT, case_dir TEXT, selection TEXT NOT NULL, PRIMARY KEY(round_id, case_dir)) STRICT;
          CREATE TABLE IF NOT EXISTS push_reports (round_id TEXT, record_id TEXT, report TEXT NOT NULL, PRIMARY KEY(round_id, record_id)) STRICT;`);
        db.query("INSERT INTO push_rounds VALUES (?, ?, ?)").run(intent.roundId, JSON.stringify(intent), JSON.stringify({ state: "accepted", issues: [] }));
        if (selected) db.query("INSERT INTO push_cases VALUES (?, ?, ?)").run(intent.roundId, selected.caseDir, JSON.stringify(selected));
      }).immediate();
    } finally { db.close(); }
  }

  static open(root: string, id: string, readonly = false) {
    const db = openBlobPolicyDb(root, readonly ? "read" : "write");
    if (!db) missing();
    try {
      return db.transaction(() => {
        if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='push_rounds'").get()) missing();
        const query = readonly && id === "latest" ? "ORDER BY rowid DESC LIMIT 1" : "WHERE id=?";
        const row = db.query<{ intent: string; observation: string }, string[]>(`SELECT intent, observation FROM push_rounds ${query}`)
          .get(...(readonly && id === "latest" ? [] : [id]));
        if (!row) missing();
        const intent = Intent.parse(JSON.parse(row.intent));
        const selections = new Map<string, PushSelection>();
        for (const entry of db.query<{ selection: string }, [string]>("SELECT selection FROM push_cases WHERE round_id=? ORDER BY rowid").all(intent.roundId)) {
          const selection = Selection.parse(JSON.parse(entry.selection));
          if (path.relative(root, path.resolve(selection.caseDir, "../..")) !== "" || !intent.cases.includes(selection.caseDir)) {
            throw new WpkgError(EXIT_IO_OR_CORRUPT, "INVALID_PUSH_SELECTION", "Recorded Case does not belong to this Push.");
          }
          selections.set(selection.caseDir, selection);
        }
        const reports = new Map<string, PublicationReport>();
        for (const row of db.query<{ record_id: string; report: string }, [string]>("SELECT record_id, report FROM push_reports WHERE round_id=?").all(intent.roundId)) {
          reports.set(row.record_id, JSON.parse(row.report));
        }
        return new PushRound(db, intent, selections, reports, JSON.parse(row.observation));
      })();
    } catch (error) { db.close(); throw error; }
  }

  select(selection: PushSelection) {
    this.db.query("INSERT INTO push_cases VALUES (?, ?, ?)").run(this.intent.roundId, selection.caseDir, JSON.stringify(selection));
    this.selections.set(selection.caseDir, selection);
  }

  observe(observation: Observation) {
    this.db.query("UPDATE push_rounds SET observation=? WHERE id=?").run(JSON.stringify(observation), this.intent.roundId);
    this.observation = observation;
  }

  checkpoint(report: PublicationReport) {
    this.db.query("INSERT OR REPLACE INTO push_reports VALUES (?, ?, ?)").run(this.intent.roundId, report.recordId, JSON.stringify(report));
    this.reports.set(report.recordId, report);
  }
}
