import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { BlobSourceError } from "./blob-read.ts";
import { WpkgError } from "./exit.ts";
import {
  dependencyEvidence, preparePublication, PublicationFailure, publishRecord, readPublishedRecord, verifyPublishedOutputs,
  type PendingPublication, type PublicationReport, type PublishedRecord, type Selection,
} from "./publication.ts";
import type { Readback } from "./publication-archive.ts";
import type { PublicationRemote } from "./publication-remote.ts";
import { readPublishedTitle } from "./publication-title.ts";
import type { VerifiedRecord } from "./records.ts";

export interface ClosureReport extends PublicationReport {
  records: PublicationReport[];
  affected: { chain: string[]; reason: string }[];
}

/** The maps belong to one operation and one receiving identity, never a persistent availability cache. */
class ClosureEvidence {
  readonly reports = new Map<string, PublicationReport>();
  readonly shared = new Map<string, Readback>();
  private exitCode: WpkgError["exitCode"] = EXIT_PRECONDITION;

  failed(error: unknown) {
    if (!(error instanceof PublicationFailure)) throw error;
    if (error.exitCode === EXIT_IO_OR_CORRUPT) this.exitCode = EXIT_IO_OR_CORRUPT;
    this.reports.set(error.report.recordId, error.report);
  }

  /** A referenced commit which has disappeared is contrary historical evidence, not permission to republish. */
  lostCommit(report: PublicationReport) {
    report.history = "unknown";
    report.current = "missing";
    report.reason = "missing_historical_commit";
    report.unchecked = ["commit", "archive", "outputs"];
  }

  blocked(report: PublicationReport) {
    const blockedBy = new Set<string>();
    for (const input of report.inputs ?? []) {
      const parent = this.reports.get(input.recordId);
      if (!parent || parent.reason) blockedBy.add(input.recordId);
    }
    if (!blockedBy.size) return false;
    report.blockedBy = [...blockedBy];
    report.reason = "dependency_failed";
    const states = report.blockedBy.map(id => this.reports.get(id)?.current);
    report.current = states.includes("corrupt") ? "corrupt" : states.includes("missing") ? "missing" : "unknown";
    report.checkedAt = new Date().toISOString();
    return true;
  }

  finish(rootId: string): ClosureReport {
    const root = this.reports.get(rootId)!;
    const result: ClosureReport = { ...root, records: [...this.reports.values()], affected: [] };
    if (!root.reason) return result;
    result.affected = affectedRecords(this.reports, [root]);
    throw new WpkgError(this.exitCode, "PACKAGE_PUBLICATION_INCOMPLETE",
      `${rootId}: publication ${root.history}, recovery ${root.current}. ` +
      result.affected.map(item => `${item.chain.join(" -> ")}: ${item.reason}`).join("; "), result);
  }
}

export function affectedRecords(reports: ReadonlyMap<string, PublicationReport>, roots: Iterable<PublicationReport> = reports.values()) {
  const affected: ClosureReport["affected"] = [];
  const trace = (node: PublicationReport, chain: string[]) => {
    if (!node.blockedBy) {
      affected.push({ chain, reason: node.reason ?? "unchecked" });
      return;
    }
    for (const input of node.inputs!) {
      if (!node.blockedBy.includes(input.recordId)) continue;
      const parent = reports.get(input.recordId);
      const next = [...chain, input.slot, input.recordId];
      if (parent) trace(parent, next);
      else affected.push({ chain: next, reason: "unchecked" });
    }
  };
  for (const root of roots) if (root.reason) trace(root, [root.recordId]);
  return affected;
}

/** Each Case is one postorder forest. Checkpoint each result before touching the next commit. */
export async function publishForest(remote: PublicationRemote, cwd: string, records: readonly VerifiedRecord[],
  checkpoint: (report: PublicationReport) => void) {
  const round = new ClosureEvidence();
  const pending = new Map<string, PendingPublication>();
  const historical = new Set<string>();
  for (const record of records) {
    try {
      const item = await preparePublication(remote, record);
      pending.set(record.recordId, item);
      for (const input of item.previous?.inputs ?? []) historical.add(input.recordId);
    } catch (error) { round.failed(error); }
  }
  for (const { recordId } of records) {
    const item = pending.get(recordId);
    if (item) {
      const { report } = item;
      round.reports.set(recordId, report);
      if (!item.previous && historical.has(recordId)) round.lostCommit(report);
      else if (!round.blocked(report)) {
        try {
          await publishRecord(remote, cwd, item, round.reports, round.shared, checkpoint);
        } catch (error) { round.failed(error); }
      }
    }
    checkpoint(round.reports.get(recordId)!);
  }
  return round;
}

/** Input is the postorder returned by pinnedPackage, never a project search or a list of Package IDs. */
export async function publishClosure(remote: PublicationRemote, cwd: string,
  pinned: { record: VerifiedRecord; records: readonly VerifiedRecord[] }, checkpoint: (report: PublicationReport) => void) {
  const round = await publishForest(remote, cwd, pinned.records, checkpoint);
  return round.finish(pinned.record.recordId);
}

/** Load and bind every exact upstream archive, without reading outputs. Map insertion order is upstream first. */
export async function readPublishedClosure(remote: PublicationRemote, selected: Selection) {
  const round = new ClosureEvidence();
  const records = new Map<string, PublishedRecord>();
  const visiting = new Set<string>();
  async function visit(ref: Selection): Promise<void> {
    if (round.reports.has(ref.recordId)) return;
    if (visiting.has(ref.recordId)) throw new WpkgError(EXIT_IO_OR_CORRUPT, "PUBLICATION_CYCLE", "Cyclic published input binding.");
    visiting.add(ref.recordId);
    try {
      const item = await readPublishedRecord(remote, ref);
      for (const { hostId, pkgId, recordId } of item.recovery.inputs) await visit({ hostId, pkgId, recordId });
      const { report } = item;
      round.reports.set(ref.recordId, report);
      if (round.blocked(report)) return;
      try {
        dependencyEvidence(item.recovery.inputs, round.reports, item.commit);
      } catch (error) {
        if (!(error instanceof BlobSourceError)) throw error;
        report.reason = "dependency_conflict";
        report.current = "corrupt";
        throw new PublicationFailure(report, EXIT_IO_OR_CORRUPT);
      }
      records.set(ref.recordId, item);
    } catch (error) {
      if (error instanceof PublicationFailure && ref.recordId !== selected.recordId && error.report.history === "unpublished") {
        round.lostCommit(error.report);
      }
      round.failed(error);
    } finally { visiting.delete(ref.recordId); }
  }
  await visit(selected);
  if (!records.has(selected.recordId)) round.finish(selected.recordId);
  return { root: records.get(selected.recordId)!, records };
}

export async function checkPublication(remote: PublicationRemote, selected: Selection,
  options: { metadataOnly?: boolean; fetch?: { path: string; destination: string; cwd: string } } = {}) {
  const { root, records } = await readPublishedClosure(remote, selected);
  const round = new ClosureEvidence();
  for (const item of records.values()) {
    item.report.display = await readPublishedTitle(remote, item.recovery);
    round.reports.set(item.ref.recordId, item.report);
    if (options.metadataOnly || (options.fetch && item !== root) || round.blocked(item.report)) continue;
    try {
      await verifyPublishedOutputs(remote, item, round.shared, options.fetch);
    } catch (error) { round.failed(error); }
  }
  return round.finish(root.ref.recordId);
}
