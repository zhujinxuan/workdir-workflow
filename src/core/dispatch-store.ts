import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WpkgConfig } from "../schemas/config.ts";
import { DispatchReportSchema, VerifySuggestionSchema, type DispatchReport, type VerifySuggestion, type LateReport } from "../schemas/dispatch.ts";
import { EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { sha256Hex, sha256Prefixed } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { pathContains } from "./path-containment.ts";
import { guardEvidencePath, installEvidence } from "./record-evidence.ts";
import { WpkgError } from "./wpkg-error.ts";

export interface DispatchScope {
  projectDir: string;
  config: WpkgConfig;
  cwd: string;
}

const receipt = z.object({ folderName: z.string().min(1), dispatchId: z.string().regex(/^d\d{2,}$/), recordedAt: z.string().datetime({ offset: true }) }).strict();
export type Booking = z.infer<typeof receipt>;
export interface DispatchReportResult {
  suggestions: SuggestionEntry[];
  suggestionProblems: string[];
  project: string;
  nasAvailable: boolean;
  problems: string[];
  reports: ReportEntry[];
}
export type ReportEntry = {
  cancellation?: { originalDelivery: string; markedAt: string; cancellationReason: string; chronology: LateReport["chronology"] | "unknown"; authorizationGranted: false };
  report: DispatchReport; digest: string; key: string;
  storage: "local-only" | "nas-unconfirmed" | "authority-read";
  safeToShutdownForReport: boolean; booking?: Booking; problem?: string;
};

export function reportKey(report: Pick<DispatchReport, "source" | "id">) {
  return `${report.source}:${report.id}`;
}

export function reportProblem(error: unknown) {
  if (error instanceof WpkgError) return `${error.code}: ${error.message}`;
  if (error instanceof SyntaxError || error instanceof z.ZodError || (error instanceof Error && "code" in error)) return error.message;
  throw error;
}

function directory(dir: string) {
  assertNotFrozenLegacy([dir], path.dirname(dir));
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new WpkgError(EXIT_PRECONDITION, "DISPATCH_PATH_CONFLICT", `Not an ordinary directory: ${dir}`);
  return !!stat;
}

function localDir(scope: DispatchScope) {
  const base = path.join(scope.projectDir, ".wpkg");
  directory(base);
  return path.join(base, "dispatches");
}

function nasDir({ config, cwd, projectDir }: DispatchScope) {
  if (!config.projectSync) return;
  const root = config.projectSync.root;
  if (!directory(root)) throw new WpkgError(EXIT_PRECONDITION, "DISPATCH_NAS_OFFLINE", "Project sync root is unavailable");
  const share = fs.realpathSync.native(root);
  const workdirs = path.resolve(cwd, config.defaultRoot);
  if (pathContains(workdirs, share) || pathContains(share, workdirs) || pathContains(fs.realpathSync.native(projectDir), share)) {
    throw new WpkgError(EXIT_PRECONDITION, "DISPATCH_NAS_OVERLAP", "Use a separate NAS root outside workdirs");
  }
  const base = path.join(root, `dispatch-${sha256Hex(path.basename(projectDir))}`);
  directory(base);
  return base;
}

function reportFile(dir: string, digest: string) {
  return path.join(dir, `${digest.slice(7)}.json`);
}

type SuggestionEntry = {
  digest: string; suggestion: VerifySuggestion; storage: "local-only" | "nas";
  currentTitle?: string; existingVerify?: { pkgId: string; recordId: string | null }; conflicts: string[];
};

function suggestionFile(base: string, digest: string) {
  return reportFile(path.join(base, "verify-suggestions"), digest);
}

export function submitSuggestion(scope: DispatchScope, suggestion: VerifySuggestion) {
  const digest = sha256Prefixed(jcsStringify(suggestion));
  const local = suggestionFile(path.dirname(localDir(scope)), digest);
  installEvidence(local, suggestion);
  try {
    const nas = nasDir(scope);
    if (nas) {
      installEvidence(suggestionFile(nas, digest), suggestion);
      return { suggestion, digest, storage: "nas" };
    }
  } catch (error) {
    return { suggestion, digest, storage: "local-only", problem: reportProblem(error) };
  }
  return { suggestion, digest, storage: "local-only" };
}

function exchangeSuggestions(local: string, nas: string | undefined, project: string, sync: boolean, authority: boolean) {
  const items = new Map<string, SuggestionEntry>();
  const suggestionProblems: string[] = [];
  const scan = (base: string, remote: boolean) => {
    const dir = path.join(base, "verify-suggestions");
    if (!directory(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(".staging-")) continue;
      try {
        const file = path.join(dir, name);
        guardEvidencePath(file);
        const suggestion = VerifySuggestionSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
        const digest = sha256Prefixed(jcsStringify(suggestion));
        if (suggestion.project !== project || file !== suggestionFile(base, digest)) {
          throw new WpkgError(EXIT_PRECONDITION, "VERIFY_SUGGESTION_CONFLICT", `Wrong project or digest at ${file}`);
        }
        const entry: SuggestionEntry = { digest, suggestion, storage: remote ? "nas" : "local-only", conflicts: [] };
        if (remote && !items.has(digest)) installEvidence(suggestionFile(local, digest), suggestion);
        items.set(digest, entry);
        if (!remote && sync && nas) {
          installEvidence(suggestionFile(nas, digest), suggestion);
          entry.storage = "nas";
        }
      } catch (error) {
        suggestionProblems.push(`${name}: ${reportProblem(error)}`);
      }
    }
  };
  try {
    scan(local, false);
    if (sync && authority && nas) scan(nas, true);
  } catch (error) {
    suggestionProblems.push(reportProblem(error));
  }
  return { suggestions: [...items.values()], suggestionProblems };
}

function readReport(file: string, project: string): ReportEntry {
  guardEvidencePath(file);
  const report = DispatchReportSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  const digest = sha256Prefixed(jcsStringify(report));
  if (report.project !== project || reportFile(path.dirname(file), digest) !== file) {
    throw new WpkgError(EXIT_PRECONDITION, "DISPATCH_REPORT_CONFLICT", `Project or digest mismatch at ${file}`);
  }
  return { report, digest, key: reportKey(report), storage: "local-only", safeToShutdownForReport: false };
}

function scan(dir: string, project: string, problems: string[], accept: (entry: ReportEntry) => void) {
  if (!directory(dir)) return;
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith(".staging-")) continue;
    try {
      accept(readReport(path.join(dir, name), project));
    } catch (error) {
      problems.push(`${name}: ${reportProblem(error)}`);
    }
  }
}

function publish(dir: string, entry: ReportEntry) {
  const file = reportFile(dir, entry.digest);
  guardEvidencePath(file);
  if (!fs.existsSync(file)) installEvidence(file, entry.report);
  readReport(file, entry.report.project);
}

function acknowledgement(scope: DispatchScope, base: string, entry: ReportEntry, acknowledge: boolean) {
  const authority = scope.config.projectSync!.authority;
  const read = path.join(base, `read-${authority}`, `${entry.digest.slice(7)}.json`);
  const proof = { authority, digest: entry.digest };
  guardEvidencePath(read);
  if (acknowledge && !fs.existsSync(read)) installEvidence(read, proof);
  if (!fs.existsSync(read)) return;
  if (jcsStringify(JSON.parse(fs.readFileSync(read, "utf8"))) !== jcsStringify(proof)) {
    throw new WpkgError(EXIT_PRECONDITION, "DISPATCH_RECEIPT_CONFLICT", `Conflicting read evidence at ${read}`);
  }
  entry.storage = "authority-read";
  entry.safeToShutdownForReport = true;
  const booked = path.join(base, `booked-${authority}`, `${entry.digest.slice(7)}.json`);
  guardEvidencePath(booked);
  if (acknowledge && entry.booking && !fs.existsSync(booked)) installEvidence(booked, { ...proof, ...entry.booking });
  if (!fs.existsSync(booked)) return;
  const { digest, authority: reader, ...found } = receipt.extend({ digest: z.string(), authority: z.string() }).parse(JSON.parse(fs.readFileSync(booked, "utf8")));
  if (digest !== entry.digest || reader !== authority || (entry.booking && jcsStringify(found) !== jcsStringify(entry.booking))) {
    throw new WpkgError(EXIT_PRECONDITION, "DISPATCH_RECEIPT_CONFLICT", `Conflicting booking at ${booked}`);
  }
  // A remote receipt is only a hint to an executor, never the authority's commit point.
  if (scope.config.hostId !== authority) entry.booking = found;
}

export function exchangeReports(scope: DispatchScope, action: "report" | "list" | "sync" | "reconcile", submitted?: DispatchReport) {
  const project = path.basename(scope.projectDir);
  const local = localDir(scope);
  const problems: string[] = [];
  const entries = new Map<string, ReportEntry>();
  scan(local, project, problems, entry => entries.set(entry.digest, entry));
  if (submitted) {
    const existing = [...entries.values()].find(e => e.key === reportKey(submitted));
    if (existing) {
      // Retry the original observation, never change the approximate time to the retry time.
      submitted.facts.reported_at = existing.report.facts.reported_at;
      if (submitted.facts.time_basis === "approximate") submitted.facts.sent_at = submitted.facts.reported_at;
    }
    const digest = sha256Prefixed(jcsStringify(submitted));
    if (!entries.has(digest)) {
      const file = reportFile(local, digest);
      installEvidence(file, submitted);
      entries.set(digest, readReport(file, project));
    }
  }
  const authority = scope.config.hostId === scope.config.projectSync?.authority;
  let nas: string | undefined;
  let available = false;
  try {
    nas = nasDir(scope);
    if (nas && authority && (action === "sync" || action === "reconcile")) {
      scan(path.join(nas, "reports"), project, problems, entry => {
        if (!entries.has(entry.digest)) {
          publish(local, entry);
          entries.set(entry.digest, entry);
        }
      });
    }
    available = !!nas;
  } catch (error) {
    problems.push(reportProblem(error));
    nas = undefined;
  }
  const results = [...entries.values()].filter(entry => !submitted || entry.key === reportKey(submitted));
  const keys = new Set<string>();
  const conflicts = new Set<string>();
  for (const entry of results) {
    if (keys.has(entry.key)) conflicts.add(entry.key);
    keys.add(entry.key);
    if (!nas) continue;
    try {
      const dir = path.join(nas, "reports");
      if (action !== "list") publish(dir, entry);
      else {
        const file = reportFile(dir, entry.digest);
        guardEvidencePath(file);
        if (!fs.existsSync(file)) continue;
        readReport(file, project);
      }
      entry.storage = "nas-unconfirmed";
      acknowledgement(scope, nas, entry, authority && action !== "list");
    } catch (error) {
      problems.push(`${entry.key}: ${reportProblem(error)}`);
    }
  }
  for (const entry of results) if (conflicts.has(entry.key)) entry.problem = "Conflicting originals for one report ID";
  function acknowledgeBooking(entry: ReportEntry, booking: Booking) {
    entry.booking = booking;
    if (!nas || entry.storage === "local-only") return;
    try {
      acknowledgement(scope, nas, entry, true);
    } catch (error) {
      problems.push(`${entry.key}: ${reportProblem(error)}`);
    }
  }
  const proposals = exchangeSuggestions(path.dirname(local), nas, project, action === "sync" || action === "reconcile", authority);
  return { data: { project, nasAvailable: available, problems, reports: results, ...proposals }, acknowledgeBooking };
}

export function requireReportHost(scope: DispatchScope) {
  if (!scope.config.hostId) throw new WpkgError(EXIT_USAGE_OR_FREEZE, "DISPATCH_HOST_REQUIRED", "Set a stable hostId to report sends.");
  return scope.config.hostId;
}
