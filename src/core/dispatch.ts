import fs from "node:fs";
import path from "node:path";
import type { DeliveryDispatch, DeliveryYaml, DispatchResult } from "../schemas/delivery.ts";
import type { DispatchBinding, DispatchFacts, DispatchReport, ReportLink } from "../schemas/dispatch.ts";
import { EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import { assertProjectAuthority } from "./config.ts";
import { cancelDelivery, deliverBuild, readDeliveryYaml, readDispatchBundle, recordDispatch, resolveDeliveryFolderName, resolveProjectDir, type CancelDeliveryInput } from "./delivery.ts";
import { exchangeReports, reportKey, reportProblem, requireReportHost, type DispatchScope, type ReportEntry } from "./dispatch-store.ts";
import { withFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy, isFrozenLegacyDir } from "./freeze.ts";
import { jcsStringify } from "./jcs.ts";
import { bindingTarget } from "./record-project.ts";
import { RecordInspection, type VerifiedRecord } from "./records.ts";
import { listProjectCases, readStoreManifest } from "./store-ref.ts";
import { WpkgError } from "./wpkg-error.ts";

function conflict(message: string): never {
  throw new WpkgError(EXIT_PRECONDITION, "DISPATCH_REVIEW_REQUIRED", message);
}

function locked<T>(scope: DispatchScope, run: () => T) {
  const lock = path.join(scope.projectDir, ".wpkg-dispatch.lock");
  assertNotFrozenLegacy([lock], scope.cwd);
  return withFileLock(lock, run);
}

function binding(record: VerifiedRecord): DispatchBinding {
  return { pkgId: record.pkgId, recordId: record.recordId, hostId: record.manifest.origin.hostId };
}

function sameBinding(a: DispatchBinding | undefined, b: DispatchBinding) {
  return a?.recordId === b.recordId && a.pkgId === b.pkgId && a.hostId === b.hostId;
}

function checkFiles(record: VerifiedRecord, facts: DispatchFacts) {
  if (!facts.files) return;
  const inventory = new Map(record.manifest.files.map(file => [file.path, file.sha256]));
  for (const file of facts.files) {
    if (inventory.get(`out/${file.path}`) !== file.sha256) conflict(`Sent file does not match the exact Build: ${file.path}. Verify the sent bytes.`);
  }
}

function boundBuild(scope: DispatchScope, name: string, ledger: DeliveryYaml, inspection: RecordInspection) {
  const { record } = bindingTarget(scope.projectDir, {
    kind: "delivery", name, generation: name, group: `delivery:${name}`, base: path.join(scope.projectDir, "deliveries", name),
    pkgId: ledger.build.pkg_id, relpath: ledger.build.relpath, recordId: ledger.build.record_id,
  }, inspection);
  return record;
}

// New versions and separately sent Verify evidence have no Delivery location yet.
// A same-ID package is a candidate only; it cannot substitute for the requested record.
function exactPackage(scope: DispatchScope, expected: DispatchBinding, role: "build" | "verify", inspection: RecordInspection) {
  const issues: string[] = [];
  for (const dir of listProjectCases(scope.projectDir)) {
    try {
      const record = inspection.inspect(dir, expected.pkgId);
      if (record.role === role && sameBinding(binding(record), expected)) return record;
    } catch (error) {
      if (!(error instanceof WpkgError)) throw error;
      if (error.code !== "RECORD_MISSING") issues.push(error.message);
    }
  }
  conflict(`No verified ${role} for ${expected.pkgId} / ${expected.recordId}. ${issues.join("; ")}`);
}

type Ledgers = Map<string, DeliveryYaml>;
type Send = { folderName: string; dispatch: DeliveryDispatch };

function readLedgers(scope: DispatchScope, problems: string[]): Ledgers {
  const ledgers: Ledgers = new Map();
  const zone = path.join(scope.projectDir, "deliveries");
  assertNotFrozenLegacy([zone], scope.cwd);
  const stat = fs.lstatSync(zone, { throwIfNoEntry: false });
  if (!stat) return ledgers;
  if (!stat.isDirectory()) conflict(`Expected an ordinary directory at ${zone}`);
  for (const entry of fs.readdirSync(zone, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = path.join(zone, entry.name);
    if (isFrozenLegacyDir(dir)) continue;
    try {
      const file = path.join(dir, "delivery.yaml");
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) conflict(`Missing ordinary ledger at ${file}`);
      ledgers.set(entry.name, readDeliveryYaml(file));
    } catch (error) {
      problems.push(`${entry.name}: ${reportProblem(error)}`);
    }
  }
  return ledgers;
}

function findSend(ledgers: Ledgers, matches: (dispatch: DeliveryDispatch) => boolean): Send | undefined {
  let found: Send | undefined;
  for (const [folderName, ledger] of ledgers) for (const dispatch of ledger.dispatches) {
    if (!matches(dispatch)) continue;
    if (found) conflict("Multiple ledger entries match this event or report.");
    found = { folderName, dispatch };
  }
  return found;
}

function sameEvent(ledgers: Ledgers, facts: DispatchFacts) {
  if (!facts.event) return;
  return findSend(ledgers, prior => prior.channel === facts.channel && prior.event === facts.event);
}

function compatible(prior: DeliveryDispatch | DispatchFacts, facts: DispatchFacts) {
  if (prior.channel !== facts.channel || prior.recipient !== facts.recipient || prior.operator !== facts.operator) return false;
  if (prior.time_basis === "exact" && facts.time_basis === "exact" && Date.parse(prior.sent_at!) !== Date.parse(facts.sent_at!)) return false;
  for (const key of ["event", "subject", "files", "archive", "verify"] as const) {
    if (prior[key] !== undefined && facts[key] !== undefined && jcsStringify(prior[key]) !== jcsStringify(facts[key])) return false;
  }
  return true;
}

export function directDispatch(scope: DispatchScope, folder: string, facts: DispatchFacts, bundle: string | undefined, includeVerify: boolean): DispatchResult {
  assertProjectAuthority(scope.config);
  const folderName = resolveDeliveryFolderName(folder);
  const deliveryDir = path.join(scope.projectDir, "deliveries", folderName);
  if (includeVerify && facts.verify?.length === 0) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_USAGE", "--include-verify contradicts an empty --verify list.");
  }
  if (bundle && facts.verify?.length) includeVerify = true;
  const input = { ...scope, projectOption: scope.projectDir, deliveryFolder: folderName, facts, includeVerify,
    ...(bundle === undefined ? {} : { bundle }) };
  if (!scope.config.projectSync && !facts.event && !facts.files && !facts.verify) return recordDispatch(input);
  return locked(scope, () => {
    const problems: string[] = [];
    const ledgers = readLedgers(scope, problems);
    const ledger = ledgers.get(folderName);
    if (!ledger) conflict(`No readable Delivery ${folderName}. ${problems.join("; ")}`);
    if (ledger.do_not_send) throw new WpkgError(EXIT_PRECONDITION, "DELIVERY_DO_NOT_SEND", `Delivery "${folderName}" is already marked do-not-send.`, { folderName });
    const inspection = new RecordInspection(requireReportHost(scope));
    const record = boundBuild(scope, folderName, ledger, inspection);
    const build = binding(record);
    checkFiles(record, facts);
    for (const verify of facts.verify ?? []) exactPackage(scope, verify, "verify", inspection);
    inspection.assertStable();
    const prior = sameEvent(ledgers, facts);
    if (prior) {
      if (bundle !== undefined) {
        const file = path.resolve(scope.cwd, bundle);
        assertNotFrozenLegacy([file], scope.cwd);
        const { sha256 } = readDispatchBundle(bundle, file);
        if (prior.dispatch.archive?.sha256 !== sha256 || (includeVerify && prior.dispatch.included_verify === false)) conflict("Sent archive contradicts this event.");
      }
      if (prior.folderName !== folderName || !sameBinding(prior.dispatch.build, build) || !compatible(prior.dispatch, facts)) conflict("Conflicting evidence for this channel event.");
      return { ...prior, projectDir: scope.projectDir, deliveryDir, delivery: ledger };
    }
    return recordDispatch({ ...input, expectedBuild: ledger.build, build });
  });
}

export function cancelAfterReview(input: CancelDeliveryInput & { confirmedUnsent: boolean }) {
  const { config, cwd } = input;
  assertProjectAuthority(config);
  const projectDir = resolveProjectDir(input.projectOption, cwd, config);
  const name = resolveDeliveryFolderName(input.deliveryFolder);
  assertNotFrozenLegacy([path.join(projectDir, "deliveries", name)], cwd);
  if (!config.projectSync && !fs.existsSync(path.join(projectDir, ".wpkg", "dispatches"))) return cancelDelivery(input);
  if (!input.reason.trim() || (config.projectSync && !input.confirmedUnsent)) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_USAGE", "Supply a reason and --confirmed-unsent only after the user confirms this Delivery was never sent.");
  }
  const scope = { config, cwd, projectDir };
  return locked(scope, () => {
    // A sync cannot prove that an offline reporter has no local-only facts.
    // User confirmation is independent of this check, not replaced by it.
    const { data } = exchangeReports(scope, "sync");
    const ledgers = readLedgers(scope, data.problems);
    const target = ledgers.get(name);
    if (!target) conflict(`Cannot confirm Delivery ${name}. ${data.problems.join("; ")}`);
    if (target.dispatches.length || target.do_not_send) return cancelDelivery(input);
    if ((config.projectSync && !data.nasAvailable) || data.problems.length) {
      throw new WpkgError(EXIT_PRECONDITION, "CANCEL_SYNC_INCOMPLETE", "Cannot rule out pending sends; restore NAS access and reconcile first.", { problems: data.problems });
    }
    for (const entry of data.reports) {
      const { report } = entry;
      if (report.delivery !== name && (report.newVersion || report.build.pkgId !== target.build.pkg_id)) continue;
      const other = report.delivery && report.delivery !== name ? ledgers.get(report.delivery) : undefined;
      if (!entry.problem && other && other.build.pkg_id === report.build.pkgId && other.build.record_id === report.build.recordId) continue;
      const booked = findSend(ledgers, d => !!d.reports?.some(link => link.digest === entry.digest));
      if (booked && !entry.problem) continue;
      throw new WpkgError(EXIT_PRECONDITION, "CANCEL_PENDING_DISPATCH",
        `Resolve pending send ${entry.key} before cancelling ${name}.`, { report: entry.key, digest: entry.digest, folderName: name });
    }
    return cancelDelivery(input);
  });
}

export type Resolution = { report: string; delivery?: string; newVersion?: string; merge?: string; reason?: string; sentAt?: string };

function book(scope: DispatchScope, ledgers: Ledgers, entry: ReportEntry, decision?: Resolution): Send {
  const { report, digest } = entry;
  const { facts, build } = report;
  const prior = findSend(ledgers, d => !!d.reports?.some(link => reportKey(link) === entry.key));
  if (prior) {
    if (!prior.dispatch.reports?.some(link => link.digest === digest) || !sameBinding(prior.dispatch.build, build)) conflict("Report ID already booked with different evidence.");
    if (decision && (decision.delivery && decision.delivery !== prior.folderName || decision.merge && decision.merge !== prior.dispatch.id)) conflict("Report is already booked elsewhere.");
    return prior;
  }
  const event = sameEvent(ledgers, facts);
  let name = decision ? decision.delivery : report.delivery;
  const slug = decision ? decision.newVersion : report.newVersion;
  const cancelled = entry.cancellation;
  let lateReport: DeliveryYaml["late_report"];
  let verifiedFacts = facts;
  if (cancelled) {
    const replacement = event?.folderName ?? (decision?.merge ? decision.delivery : undefined);
    if (replacement && ledgers.get(replacement)?.late_report?.original_delivery === cancelled.originalDelivery) {
      name = replacement;
    } else {
      if (event || !slug || !decision?.reason) {
        conflict(`Delivery ${cancelled.originalDelivery} is marked do-not-send. Confirm the facts with --new-version and --reason. No send was authorized.`);
      }
      if (decision.sentAt) {
        if (facts.time_basis === "exact" && Date.parse(facts.sent_at!) !== Date.parse(decision.sentAt)) conflict("Verified time contradicts the original send time.");
        verifiedFacts = { ...facts, time_basis: "exact", sent_at: decision.sentAt };
      }
      const chronology = sendingOrder(verifiedFacts, cancelled.markedAt);
      if (chronology === "unknown") conflict("Confirm the actual --sent-at time before recording the order of the send and cancellation.");
      lateReport = {
        original_delivery: cancelled.originalDelivery, marked_at: cancelled.markedAt, cancellation_reason: cancelled.cancellationReason,
        reason: decision.reason, chronology, authorization_granted: false, report_digest: digest,
      };
    }
  } else if (decision?.reason) {
    conflict("No confirmed cancellation on the original Delivery.");
  }
  if (event) {
    if ((name && event.folderName !== name) || (decision?.merge && decision.merge !== event.dispatch.id)) conflict("Event belongs to another ledger entry.");
    name = event.folderName;
  }
  if (!name && !slug) conflict("Specify the intended Delivery or explicitly confirm a new version. Build identity alone is not attribution.");
  const inspection = new RecordInspection(requireReportHost(scope));
  const link: ReportLink = { source: report.source, id: report.id, digest, reported_at: facts.reported_at,
    resolution: decision ? (decision.merge ? "user-merged" : "user-selected") : event ? "same-event" : slug ? "new-version" : "delivery" };
  const ledger = name ? ledgers.get(name) : undefined;
  if (name && !ledger) conflict(`No readable Delivery ${name}.`);
  if (ledger?.do_not_send) conflict(`Delivery ${name} is marked do-not-send. Preserve both facts for review.`);
  // A cancelled Delivery still fixes the original Store location. Never substitute
  // another Case's copy for a missing or changed original, even with the same ID.
  const record = lateReport
    ? boundBuild(scope, lateReport.original_delivery, ledgers.get(lateReport.original_delivery)!, inspection)
    : ledger ? boundBuild(scope, name!, ledger, inspection) : exactPackage(scope, build, "build", inspection);
  if (!sameBinding(binding(record), build)) conflict(`Delivery ${name} is bound to a different Build record.`);
  checkFiles(record, facts);
  for (const verify of facts.verify ?? []) exactPackage(scope, verify, "verify", inspection);
  inspection.assertStable();
  if (!ledger) {
    const pkgDir = path.join(record.caseDir, "store", record.dirName);
    const resolved = { pkgDir, dirName: record.dirName, pkgId: record.pkgId, manifest: readStoreManifest(pkgDir) };
    const dispatch = { ...verifiedFacts, id: "d01", recorded_at: new Date().toISOString(), build, reports: [link] };
    const created = deliverBuild({ ...scope, projectOption: scope.projectDir, slug: slug!, pkgRef: record.pkgId, initialSend: { resolved, dispatch, lateReport } });
    if (entry.cancellation && lateReport) entry.cancellation.chronology = lateReport.chronology;
    ledgers.set(created.folderName, created.delivery);
    return { folderName: created.folderName, dispatch };
  }
  const mergeId = decision?.merge ?? event?.dispatch.id;
  if (mergeId) {
    const previous = ledger.dispatches.find(item => item.id === mergeId);
    if (!previous || !sameBinding(previous.build, build) || !compatible(previous, facts)) conflict("Contradictory event evidence; cannot merge.");
  } else if (!decision && ledger.dispatches.some(d => (d.reports?.some(r => r.source !== report.source) ??
      (report.source !== scope.config.hostId)) && compatible(d, facts))) {
    conflict("Possible cross-host duplicate. Confirm a separate send or select the same Dispatch explicitly.");
  }
  const result = recordDispatch({ ...scope, projectOption: scope.projectDir, deliveryFolder: name!, facts, build, expectedBuild: ledger.build,
    report: link, ...(mergeId ? { mergeId } : {}) });
  ledgers.set(result.folderName, result.delivery);
  return result;
}

function sendingOrder(facts: DispatchFacts, markedAt: string): NonNullable<ReportEntry["cancellation"]>["chronology"] {
  if (facts.time_basis !== "exact" || !facts.sent_at) return "unknown";
  const delta = Date.parse(facts.sent_at) - Date.parse(markedAt);
  return delta < 0 ? "sent-before-cancellation" : delta > 0 ? "sent-after-cancellation" : "unknown";
}

export function dispatchReports(scope: DispatchScope, action: "report" | "sync" | "list" | "reconcile", submitted?: DispatchReport, decision?: Resolution) {
  if (action === "reconcile") assertProjectAuthority(scope.config);
  requireReportHost(scope);
  const run = () => {
    const { data, acknowledgeBooking } = exchangeReports(scope, action, submitted);
    if (scope.config.projectSync && scope.config.hostId !== scope.config.projectSync.authority) return data;
    const ledgers = readLedgers(scope, data.problems);
    for (const entry of data.reports) {
      const originalDelivery = entry.report.delivery;
      if (!originalDelivery) continue;
      const cancelled = ledgers.get(originalDelivery)?.do_not_send;
      if (cancelled) entry.cancellation = {
        originalDelivery, markedAt: cancelled.marked_at, cancellationReason: cancelled.reason,
        chronology: sendingOrder(entry.report.facts, cancelled.marked_at), authorizationGranted: false,
      };
    }
    for (const item of data.suggestions) {
      const { suggestion, conflicts } = item;
      const delivery = ledgers.get(suggestion.delivery);
      if (!delivery) {
        conflicts.push("Delivery unavailable");
        continue;
      }
      if (delivery.title !== undefined) item.currentTitle = delivery.title;
      if (suggestion.observedTitle && suggestion.observedTitle !== delivery.title) conflicts.push("Different Delivery title");
      if (delivery.build.pkg_id !== suggestion.build.pkgId || delivery.build.record_id !== suggestion.build.recordId) conflicts.push("Build binding differs or is unconfirmed");
      const current = delivery.verifications.find(v => v.name === suggestion.name);
      if (current) {
        item.existingVerify = { pkgId: current.pkg_id, recordId: current.record_id ?? null };
        if (current.pkg_id !== suggestion.verify.pkgId || current.record_id !== suggestion.verify.recordId) conflicts.push("Different or unconfirmed Verify already attached under this name");
      }
    }
    // Only the authoritative ledger commits a booking. A lost or delayed NAS reply
    // cannot erase it, and a read-only list must never recreate a missing receipt.
    const byDigest = new Map(data.reports.map(entry => [entry.digest, entry]));
    for (const [folderName, ledger] of ledgers) for (const dispatch of ledger.dispatches) {
      for (const link of dispatch.reports ?? []) {
        const entry = byDigest.get(link.digest);
        if (!entry || reportKey(link) !== entry.key) continue;
        if (entry.cancellation && ledger.late_report?.original_delivery === entry.cancellation.originalDelivery) {
          entry.cancellation.chronology = ledger.late_report.chronology;
        }
        const booking = { folderName, dispatchId: dispatch.id, recordedAt: dispatch.recorded_at! };
        if (action === "list") entry.booking = booking;
        else acknowledgeBooking(entry, booking);
      }
    }
    if (action !== "reconcile") return data;
    if (decision && !data.reports.some(entry => entry.key === decision.report)) {
      throw new WpkgError(EXIT_USAGE_OR_FREEZE, "DISPATCH_REPORT_NOT_FOUND", `No known report ${decision.report}`);
    }
    // Compare competing originals before the first append, not in directory order.
    const events = new Map<string, ReportEntry[]>();
    if (!decision) for (const entry of data.reports) {
      const { event, channel } = entry.report.facts;
      if (!event || entry.booking) continue;
      const key = jcsStringify([channel, event]);
      const group = events.get(key) ?? [];
      for (const other of group) {
        const a = entry.report, b = other.report;
        if (!sameBinding(a.build, b.build) || !compatible(a.facts, b.facts) ||
            (a.delivery && b.delivery && a.delivery !== b.delivery) ||
            (a.newVersion && b.newVersion && a.newVersion !== b.newVersion) ||
            (a.newVersion && b.delivery) || (b.newVersion && a.delivery)) {
          entry.problem = other.problem = "Contradictory originals for one channel event. Review before booking.";
        }
      }
      group.push(entry);
      events.set(key, group);
    }
    for (const entry of data.reports) {
      if (entry.problem || (entry.booking && !decision) || (decision && entry.key !== decision.report)) continue;
      try {
        const { folderName, dispatch } = book(scope, ledgers, entry, decision);
        acknowledgeBooking(entry, { folderName, dispatchId: dispatch.id, recordedAt: dispatch.recorded_at! });
      } catch (error) {
        entry.problem = reportProblem(error);
      }
    }
    return data;
  };
  return action === "list" ? run() : locked(scope, run);
}
