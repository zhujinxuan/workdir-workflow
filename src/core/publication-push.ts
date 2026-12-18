import fs from "node:fs";
import path from "node:path";
import type { WpkgConfig } from "../schemas/config.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { BLOBS_DIR_NAME } from "./blob-policy.ts";
import { expandHomePath } from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { tryAcquireFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { jcsStringify } from "./jcs.ts";
import { pinnedPackage, type PublicationReport } from "./publication.ts";
import { syncCatalogs } from "./publication-catalog.ts";
import { affectedRecords, publishClosure, publishForest, type ClosureReport } from "./publication-closure.ts";
import { readPushReceipt, savePushReceipt } from "./publication-receipts.ts";
import type { PublicationRemote } from "./publication-remote.ts";
import { pin, PushRound, type PushIntent, type PushIssue } from "./publication-round.ts";
import { frontier, issue, selectCase, verifySelection } from "./publication-selection.ts";
import { syncPublicationTitle, type TitleReport } from "./publication-title.ts";
import type { VerifiedRecord } from "./records.ts";

function configuredRoot(config: WpkgConfig, cwd: string) {
  const root = path.resolve(expandHomePath(config.defaultRoot));
  assertNotFrozenLegacy([root], cwd);
  const stat = fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory()) throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_ROOT_REQUIRED", "Push requires an ordinary configured workdirs root.");
  return { root, rootIdentity: `${stat.dev}:${stat.ino}` };
}

function lock({ root, roundId }: PushIntent) {
  return path.join(root, BLOBS_DIR_NAME, `push-${roundId}.lock`);
}

export function acceptPush(remote: PublicationRemote, cwd: string, single?: { caseDir: string; pkgRef: string }) {
  const location = configuredRoot(remote.config, cwd);
  const selected = single && pinnedPackage(remote, location.root, single.caseDir, single.pkgRef);
  const intent: PushIntent = { ...location, roundId: crypto.randomUUID(), hostId: remote.config.hostId!, target: remote.target,
    startedAt: new Date().toISOString(), ...(selected ? { scope: "package", selected: selected.record.recordId,
      cases: [selected.record.caseDir], inaccessible: [] } : { scope: "root", ...frontier(location.root) }) };
  PushRound.create(intent, selected && { caseDir: selected.record.caseDir, pins: selected.records.map(pin), issues: [] });
  return { intent, selected };
}

function stage(report: PublicationReport | undefined) {
  if (!report) return "pending_transfer";
  if (report.current === "corrupt") return "conflict";
  if (report.current === "missing" || report.reason === "missing") return "missing";
  if (report.history === "unknown") return "commit_unknown";
  if (report.reason) return report.transfers.some(item => item.state === "uploaded_unverified") || report.history === "published"
    ? "pending_verification" : "pending_transfer";
  return report.write && report.write !== "conflict" ? "newly_published" : "previously_published";
}

function summary(round: PushRound) {
  const { intent, observation, selections, reports } = round;
  const unscanned = intent.cases.filter(dir => !selections.has(dir));
  const issues = [...intent.inaccessible, ...observation.issues];
  const unique = new Set<string>();
  const records = [];
  for (const { caseDir, pins, issues: gaps } of selections.values()) {
    issues.push(...gaps);
    for (const item of pins) {
      if (unique.has(item.recordId)) continue;
      unique.add(item.recordId);
      const report = reports.get(item.recordId);
      records.push({ caseDir, ...item, hostId: item.origin.hostId, ...report, state: stage(report),
        rechecked: report?.current === "recoverable", ...(report?.publishedAt ? { lastPublishedAt: report.publishedAt } : {}) });
    }
  }
  const scanComplete = !unscanned.length && !intent.inaccessible.length && ![...selections.values()].some(item => item.issues.length);
  const fullCoverage = observation.state === "finished" && scanComplete && !issues.length && records.every(item => item.history === "published" && item.commit);
  const recoveryObstacles = records.filter(item => item.reason).map(({ recordId, current, reason, blockedBy }) =>
    ({ recordId, current, reason, ...(blockedBy ? { blockedBy } : {}) }));
  const affected = observation.affected ?? affectedRecords(reports);
  return { ...intent, ...observation, records, issues, unscanned, scanComplete, fullCoverage, recoveryObstacles, affected };
}

export function pushStatus(config: WpkgConfig, cwd: string, id: string) {
  const { root } = configuredRoot(config, cwd);
  using round = PushRound.open(root, id, true);
  const data = summary(round);
  if (data.state !== "running") return data;
  const release = tryAcquireFileLock(lock(round.intent), false);
  if (release === undefined) return data;
  release?.();
  return { ...data, state: "interrupted" };
}

export function checkPushTarget(remote: PublicationRemote, cwd: string, id: string) {
  const { root, rootIdentity } = configuredRoot(remote.config, cwd);
  using round = PushRound.open(root, id, true);
  const { intent } = round;
  if (intent.root !== root || intent.rootIdentity !== rootIdentity || intent.hostId !== remote.config.hostId ||
      jcsStringify(intent.target) !== jcsStringify(remote.target)) {
    throw new WpkgError(EXIT_PRECONDITION, "PUSH_TARGET_CHANGED", "Restore the original workdirs root, Host and RustFS target before resuming.");
  }
  return intent;
}

function priorReport(record: VerifiedRecord, remote: PublicationRemote) {
  const receipt = readPushReceipt(remote, record.recordId);
  if (!receipt) return;
  if (receipt.pkgId !== record.pkgId || receipt.hostId !== record.manifest.origin.hostId) {
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "PUBLICATION_CONFLICT", `Receipt differs from ${record.recordId}.`);
  }
  return { ...receipt, role: record.role, inputs: record.manifest.inputs, checkedAt: receipt.commit.checkedAt,
    history: "published", current: "unchecked", unchecked: ["commit", "archive", "outputs"], probes: [], transfers: [] } satisfies PublicationReport;
}

/** Only the original launch may enumerate. A retry can never consume the unscanned tail. */
export async function runPush(remote: PublicationRemote, intent: PushIntent, first: boolean,
  selected?: { record: VerifiedRecord; records: VerifiedRecord[] }) {
  const { roundId: id } = intent;
  const release = tryAcquireFileLock(lock(intent));
  if (!release) throw new WpkgError(EXIT_PRECONDITION, "PUSH_BUSY", "This Push round is already running.");
  try {
    using round = PushRound.open(intent.root, id);
    if (first && round.observation.state !== "accepted") throw new WpkgError(EXIT_PRECONDITION, "PUSH_ALREADY_STARTED", "This Push already started. Use --resume.");
    const issues: PushIssue[] = [];
    round.observe({ state: "running", issues });
    const titles = new Map<string, VerifiedRecord>();
    const hosts = new Set<string>();
    const done = new Set<string>();
    let closure: ClosureReport | undefined, failure: WpkgError | undefined;
    const checkpoint = (report: PublicationReport) => {
      if (report.history === "published" && report.commit && report.publishedAt && report.hostId && !report.reason) {
        savePushReceipt(remote, { target: report.target, pkgId: report.pkgId, recordId: report.recordId,
          hostId: report.hostId, publishedAt: report.publishedAt, commit: report.commit });
      }
      round.checkpoint(report);
      done.add(report.recordId);
    };
    for (const caseDir of first ? intent.cases : round.selections.keys()) {
      const previous = round.selections.get(caseDir);
      for (const item of previous?.pins ?? []) hosts.add(item.origin.hostId);
      try {
        const local = selected ? { records: selected.records, issues: [] } : selectCase(caseDir, previous);
        const { records } = local;
        const selection = previous ?? { caseDir, pins: records.map(pin), issues: local.issues };
        if (!previous) round.select(selection);
        else issues.push(...local.issues);
        const required = new Set<string>();
        for (const record of records) {
          hosts.add(record.manifest.origin.hostId);
          if (done.has(record.recordId)) continue;
          try {
            const prior = intent.scope === "root" && priorReport(record, remote);
            if (prior) round.checkpoint(prior);
            else required.add(record.recordId);
          } catch (error) { issues.push(issue(record.evidencePath, error)); }
        }
        const verified = selected?.records ?? verifySelection(intent.hostId, selection, records, required, issues);
        if (intent.scope === "package") {
          const record = verified.find(item => item.recordId === intent.selected);
          if (record && verified.length === selection.pins.length) {
            try { closure = await publishClosure(remote, intent.root, { record, records: verified }, checkpoint); }
            catch (error) {
              if (!(error instanceof WpkgError) || error.code !== "PACKAGE_PUBLICATION_INCOMPLETE") throw error;
              failure = error;
              closure = error.details as ClosureReport;
            }
          }
        } else {
          await publishForest(remote, intent.root, verified, checkpoint);
        }
        for (const record of records) {
          const report = round.reports.get(record.recordId);
          if (report?.history !== "published" || report.reason) continue;
          const key = `${path.dirname(caseDir)}:${record.pkgId}`;
          if (!titles.has(key) || report.write) titles.set(key, record);
        }
      } catch (error) { issues.push(issue(caseDir, error)); }
      if (issues.length) round.observe({ state: "running", issues });
    }
    const titleSync: TitleReport[] = [];
    for (const record of titles.values()) {
      const report = round.reports.get(record.recordId)!;
      titleSync.push(await syncPublicationTitle(remote, record, stage(report) === "newly_published"));
    }
    const catalogs = await syncCatalogs(remote, hosts);
    round.observe({ state: "finished", finishedAt: new Date().toISOString(), issues, catalogs,
      titleSync: titleSync.map(({ title, ...result }) => result), ...(closure ? { affected: closure.affected } : {}) });
    const data = { ...closure, ...summary(round), titleSync };
    if (failure) throw new WpkgError(failure.exitCode, failure.code, `${failure.message} Round: ${id}.`, data);
    if (!data.fullCoverage || data.recoveryObstacles.length) {
      const corrupt = data.issues.some(item => item.conflict) || data.records.some(item => item.current === "corrupt");
      throw new WpkgError(corrupt ? EXIT_IO_OR_CORRUPT : EXIT_PRECONDITION, "PUSH_INCOMPLETE",
        `Push ${id}: ${data.unscanned.length} unscanned, ${data.issues.length} local issues, ${data.recoveryObstacles.length} publication or recovery obstacles. Inspect pkg push --status ${id}.`, data);
    }
    return data;
  } finally { release(); }
}
