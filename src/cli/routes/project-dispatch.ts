import path from "node:path";
import { buildCommand, buildRouteMap } from "@stricli/core";
import { z } from "zod";
import { assertProjectAuthority, loadWpkgConfig } from "../../core/config.ts";
import { readDispatchBundle, resolveDeliveryFolderName, resolveProjectDir } from "../../core/delivery.ts";
import { directDispatch, dispatchReports, type Resolution } from "../../core/dispatch.ts";
import { requireReportHost, submitSuggestion, type DispatchReportResult, type DispatchScope } from "../../core/dispatch-store.ts";
import { assertNotFrozenLegacy } from "../../core/freeze.ts";
import { WpkgError } from "../../core/wpkg-error.ts";
import { DispatchFactsSchema, DispatchReportSchema, VerifySuggestionSchema } from "../../schemas/dispatch.ts";
import { RecordInspection } from "../../core/records.ts";
import { resolveCaseDir } from "../../core/store-ref.ts";
import { EXIT_USAGE_OR_FREEZE } from "../../schemas/exit-code.ts";
import { SHARED_GLOBAL_FLAGS, type GlobalFlags, type WpkgContext } from "../context.ts";
import type { ProjectRouteDeps } from "./project.ts";

interface ScopeFlags extends GlobalFlags { project?: string | undefined }
interface SendFlags extends ScopeFlags {
  channel: string; recipient: string; operator: string; confirmed: boolean; justSent: boolean;
  event?: string | undefined; subject?: string | undefined; note?: string | undefined; sentAt?: string | undefined;
  files?: string | undefined; verify?: string | undefined; bundle?: string | undefined;
}
interface ReportFlags extends SendFlags {
  id: string; build: string; record: string; origin: string; subject: string;
  delivery?: string | undefined; newVersion?: string | undefined;
}
interface DecisionFlags extends ScopeFlags {
  reason?: string | undefined; sentAt?: string | undefined;
  report?: string | undefined; delivery?: string | undefined; newVersion?: string | undefined; merge?: string | undefined; confirmed: boolean;
}

const text = (brief: string) => ({ kind: "parsed", parse: (val: string) => val, brief } as const);
const optional = (brief: string) => ({ ...text(brief), optional: true } as const);
const confirmed = { kind: "boolean", brief: "User confirmed an actual external send, not an instruction, pack or handoff", default: false } as const;
const scopeFlags = { ...SHARED_GLOBAL_FLAGS, project: optional("Project name or path (defaults to searching upward)") };
const sendFlags = {
  ...scopeFlags, confirmed, channel: text("Channel used"), recipient: text("External recipient"), operator: text("Sender"),
  event: optional("Stable account-qualified sent-event ID from this channel"), note: optional("Factual note"),
  sentAt: optional("Actual send timestamp with UTC offset; omit when unknown"),
  justSent: { kind: "boolean", brief: "Just sent: use report time as approximate", default: false },
  files: optional('Actual Build subset as JSON [{"path":"value.txt","sha256":"sha256:..."}]'),
  verify: optional("Actually sent Verify records as JSON [{pkgId,recordId,hostId}]; [] for none"),
  bundle: optional("Path to the exact archive sent; hashes it, does not send it"),
} as const;
const versions = { delivery: optional("Existing dated Delivery folder"), newVersion: optional("Explicit new Delivery slug") };

function scope(ctx: WpkgContext, flags: ScopeFlags): DispatchScope {
  const { config } = loadWpkgConfig(ctx.configPath, ctx.env);
  return { config, cwd: ctx.cwd, projectDir: resolveProjectDir(flags.project, ctx.cwd, config) };
}

function usage(message: string): never {
  throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_USAGE", message);
}

function validated<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) usage(result.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "));
  return result.data;
}

function facts(flags: SendFlags, implicit: boolean) {
  if (!implicit && !flags.confirmed && !flags.event) usage("Require --confirmed or actual channel --event evidence.");
  if (flags.sentAt !== undefined && flags.justSent) usage("Use --sent-at or --just-sent, not both.");
  const reported_at = new Date().toISOString();
  try {
    return validated(DispatchFactsSchema, {
      channel: flags.channel, operator: flags.operator, recipient: flags.recipient,
      reported_at, sent_at: flags.justSent ? reported_at : flags.sentAt ?? null,
      time_basis: flags.justSent ? "approximate" : flags.sentAt === undefined ? "unknown" : "exact",
      confirmed: implicit || flags.confirmed,
      ...(flags.event !== undefined ? { event: flags.event } : {}),
      ...(flags.subject !== undefined ? { subject: flags.subject } : {}),
      ...(flags.note?.trim() ? { note: flags.note } : {}),
      ...(flags.files !== undefined ? { files: JSON.parse(flags.files) } : {}),
      ...(flags.verify !== undefined ? { verify: JSON.parse(flags.verify) } : {}),
    });
  } catch (error) {
    if (error instanceof SyntaxError) usage(`Invalid --files or --verify JSON: ${error.message}`);
    throw error;
  }
}

function summary(data: DispatchReportResult) {
  const rows = data.reports.map(({ key, storage, report, booking, problem, cancellation }) => {
    const send = report.facts;
    const warning = cancellation ? ` · ${cancellation.originalDelivery}: ${cancellation.chronology}; no authorization granted` : "";
    return `${key} ${storage} · ${booking ? `${booking.folderName}/${booking.dispatchId}` : "booking unconfirmed"} · ${send.operator} → ${send.recipient} (${send.channel}) · ${send.subject} · ${send.sent_at ?? "unknown"} (${send.time_basis})${warning}${problem ? ` · ${problem}` : ""}`;
  });
  const suggestions = data.suggestions.map(({ suggestion, conflicts }) =>
    `Verify suggestion ${suggestion.delivery}/${suggestion.name}: ${suggestion.verify.recordId} · ${conflicts.join("; ") || "review required"}`);
  return { data, humanText: [`${data.project}: ${rows.length} report(s); NAS ${data.nasAvailable ? "reachable" : "unavailable"}. Only authority-read is safe for this report alone.`, ...rows, ...data.problems, ...suggestions, ...data.suggestionProblems].join("\n") };
}

interface SuggestionFlags extends ScopeFlags {
  name: string; build: string; record: string; origin: string;
  case?: string | undefined; note?: string | undefined; observedTitle?: string | undefined;
}

export function buildSuggestVerifyCommand(run: ProjectRouteDeps["runCommand"]) {
  return buildCommand<SuggestionFlags, [delivery: string, verifyRef: string], WpkgContext>({
    docs: { brief: "Propose Verify evidence without changing a Delivery or reporting a send" },
    parameters: {
      flags: { ...scopeFlags, name: text("Proposed attachment name"), build: text("Intended Build Package ID"),
        record: text("Intended Build Record ID"), origin: text("Build origin hostId"), case: optional("Local Verify Case"),
        note: optional("Suggestion for the interactive user"), observedTitle: optional("Delivery title observed when proposing") },
      positional: { kind: "tuple", parameters: [{ brief: "Delivery folder", parse: (val: string) => val }, { brief: "Local Verify reference", parse: (val: string) => val }] },
    },
    async func(this: WpkgContext, flags, delivery, verifyRef) {
      await run(this, "project deliver suggest-verify", () => {
        const target = scope(this, flags);
        const source = requireReportHost(target);
        const dir = resolveCaseDir(flags.case, this.cwd);
        if (path.relative(path.dirname(dir), target.projectDir)) usage("Verify must be in the selected Project.");
        const inspection = new RecordInspection(source);
        const record = inspection.inspect(dir, verifyRef);
        if (record.role !== "verify") usage("Only terminal Verify evidence can be proposed.");
        inspection.assertStable();
        const suggestion = validated(VerifySuggestionSchema, {
          schema: "workdir-verify-suggestion/v5", source, project: path.basename(target.projectDir),
          delivery: resolveDeliveryFolderName(delivery), name: flags.name,
          build: { pkgId: flags.build, recordId: flags.record, hostId: flags.origin },
          verify: { pkgId: record.pkgId, recordId: record.recordId, hostId: record.manifest.origin.hostId },
          ...(flags.note ? { note: flags.note } : {}), ...(flags.observedTitle ? { observedTitle: flags.observedTitle } : {}),
        });
        const data = submitSuggestion(target, suggestion);
        return { data, humanText: `Verify suggestion ${data.digest} (${data.storage}); not attached or sent.` };
      });
    },
  });
}

export function buildDispatchRoutes(run: ProjectRouteDeps["runCommand"]) {
  const record = buildCommand<SendFlags & { includeVerify: boolean }, [delivery: string], WpkgContext>({
    docs: { brief: "Attest to a completed external send on a Delivery; never sends or proves receipt" },
    parameters: {
      flags: { ...sendFlags, subject: optional("Subject as sent"), includeVerify: { kind: "boolean", brief: "Attest archive included Verify (requires --bundle)", default: false } },
      positional: { kind: "tuple", parameters: [{ brief: "Delivery folder", parse: (val: string) => val }] },
    },
    async func(this: WpkgContext, flags, delivery) {
      await run(this, "project dispatch", () => {
        const target = scope(this, flags);
        assertProjectAuthority(target.config);
        const result = directDispatch(target, delivery, facts(flags, !target.config.projectSync), flags.bundle, flags.includeVerify);
        return { data: result, humanText: `Recorded dispatch ${result.dispatch.id} (${result.dispatch.channel} -> ${result.dispatch.recipient}) on ${result.folderName}` };
      });
    },
  });
  const report = buildCommand<ReportFlags, [], WpkgContext>({
    docs: { brief: "Save a pending factual report locally and try NAS sync; use the same ID for retries" },
    parameters: { flags: { ...sendFlags, ...versions, subject: text("Subject as sent"), id: text("Stable report ID on this host"),
      build: text("Full Build Package ID"), record: text("Full Build Record ID"), origin: text("Record origin hostId") } },
    async func(this: WpkgContext, flags) {
      await run(this, "project dispatch report", () => {
        const target = scope(this, flags);
        const send = facts(flags, false);
        if (flags.bundle !== undefined) {
          const file = path.resolve(this.cwd, flags.bundle);
          assertNotFrozenLegacy([file], this.cwd);
          const { sha256 } = readDispatchBundle(flags.bundle, file);
          send.archive = { name: path.basename(file), sha256 };
        }
        const original = validated(DispatchReportSchema, {
          schema: "workdir-dispatch-report/v5", project: path.basename(target.projectDir), source: requireReportHost(target), id: flags.id,
          build: { pkgId: flags.build, recordId: flags.record, hostId: flags.origin }, facts: send,
          ...(flags.delivery !== undefined ? { delivery: resolveDeliveryFolderName(flags.delivery) } : {}),
          ...(flags.newVersion !== undefined ? { newVersion: flags.newVersion } : {}),
        });
        return summary(dispatchReports(target, "report", original));
      });
    },
  });
  function exchange(action: "list" | "sync", brief: string) {
    return buildCommand<ScopeFlags, [], WpkgContext>({
      docs: { brief }, parameters: { flags: scopeFlags },
      async func(this: WpkgContext, flags) {
        await run(this, `project dispatch ${action}`, () => summary(dispatchReports(scope(this, flags), action)));
      },
    });
  }
  const reconcile = buildCommand<DecisionFlags, [], WpkgContext>({
    docs: { brief: "Authority: sync and book verified reports; resolve one with --report HOST:ID --confirmed" },
    parameters: { flags: { ...scopeFlags, ...versions, report: optional("HOST:ID for explicit resolution"), merge: optional("User confirms same event as Dispatch ID on --delivery"),
      reason: optional("Reason for recording a late send against a cancelled Delivery on a separate version"),
      sentAt: optional("User-verified actual send time for a late report with uncertain chronology"),
      confirmed: { ...confirmed, brief: "User confirms the selected attribution, separate resend or merge" } } },
    async func(this: WpkgContext, flags) {
      await run(this, "project dispatch reconcile", () => {
        const target = scope(this, flags);
        assertProjectAuthority(target.config);
        let decision: Resolution | undefined;
        if (flags.report !== undefined || flags.confirmed || flags.delivery !== undefined || flags.newVersion !== undefined || flags.merge !== undefined ||
            flags.reason !== undefined || flags.sentAt !== undefined) {
          if ((flags.reason !== undefined || flags.sentAt !== undefined) && (!flags.reason?.trim() || !flags.newVersion)) {
            usage("Use --reason with --new-version to resolve a verified send on a cancelled Delivery.");
          }
          if (!flags.report || !flags.confirmed || !!flags.delivery === !!flags.newVersion || (flags.merge !== undefined && (!flags.delivery || !/^d\d{2,}$/.test(flags.merge)))) {
            usage("Use --report HOST:ID --confirmed with either --delivery FOLDER [--merge dNN] or --new-version SLUG.");
          }
          decision = { report: flags.report, ...(flags.delivery ? { delivery: resolveDeliveryFolderName(flags.delivery) } : { newVersion: flags.newVersion! }),
            ...(flags.merge ? { merge: flags.merge } : {}), ...(flags.reason ? { reason: flags.reason.trim() } : {}),
            ...(flags.sentAt !== undefined ? { sentAt: validated(z.string().datetime({ offset: true }), flags.sentAt) } : {}) };
        }
        return summary(dispatchReports(target, "reconcile", undefined, decision));
      });
    },
  });
  return buildRouteMap({ routes: { record, report, list: exchange("list", "Read local originals and check NAS acknowledgements"),
    sync: exchange("sync", "Exchange reports and authority read receipts without booking"), reconcile },
    defaultCommand: "record", docs: { brief: "Record actual sends and reconcile pending reports; never sends files" } });
}
