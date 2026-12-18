import { z } from "zod";
import { HostIdSchema } from "./config.ts";
import { Sha256PrefixedSchema, TreeEntrySchema } from "./package.ts";

const text = z.string().trim().min(1);
const time = z.string().datetime({ offset: true });
const folder = text.regex(/^(?!\.)[^<>:"/\\|?*\x00-\x1f]+$/);
export const DispatchBindingSchema = z.object({
  pkgId: Sha256PrefixedSchema, recordId: Sha256PrefixedSchema, hostId: HostIdSchema,
}).strict();
export type DispatchBinding = z.infer<typeof DispatchBindingSchema>;

const sentFile = TreeEntrySchema.pick({ path: true, sha256: true });
export const DispatchFields = z.object({
  channel: text, recipient: text, operator: text, subject: text.optional(), note: text.optional(),
  confirmed: z.boolean(), event: text.optional(),
  sent_at: time.nullable(), time_basis: z.enum(["exact", "approximate", "unknown"]), reported_at: time,
  files: z.array(sentFile).min(1).refine(items => new Set(items.map(item => item.path)).size === items.length,
    "Duplicate sent file path").optional(),
  archive: z.object({ name: folder, sha256: Sha256PrefixedSchema }).strict().optional(),
  verify: z.array(DispatchBindingSchema).optional(),
}).strict();
export const DispatchFactsSchema = DispatchFields.refine(f => f.confirmed || f.event !== undefined, "Require user confirmation or channel sent-event evidence")
  .refine(f => (f.time_basis === "unknown") === (f.sent_at === null) &&
    (f.time_basis !== "approximate" || f.sent_at === f.reported_at), "Inconsistent sending time basis");
export type DispatchFacts = z.infer<typeof DispatchFactsSchema>;

export const VerifySuggestionSchema = z.object({
  schema: z.literal("workdir-verify-suggestion/v5"), source: HostIdSchema, project: folder, delivery: folder,
  build: DispatchBindingSchema, verify: DispatchBindingSchema, name: folder,
  observedTitle: text.optional(), note: text.optional(),
}).strict();
export type VerifySuggestion = z.infer<typeof VerifySuggestionSchema>;

export const LateReportSchema = z.object({
  original_delivery: folder, marked_at: time, cancellation_reason: text, reason: text,
  chronology: z.enum(["sent-before-cancellation", "sent-after-cancellation"]),
  authorization_granted: z.literal(false), report_digest: Sha256PrefixedSchema,
}).strict();
export type LateReport = z.infer<typeof LateReportSchema>;

export const ReportKeySchema = z.object({ source: HostIdSchema, id: text.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/) }).strict();
export const DispatchReportSchema = ReportKeySchema.extend({
  schema: z.literal("workdir-dispatch-report/v5"), project: folder,
  delivery: folder.optional(), newVersion: folder.max(29).optional(), build: DispatchBindingSchema,
  facts: DispatchFactsSchema.refine(f => f.subject !== undefined, "Supply the subject of this send"),
}).refine(r => !(r.delivery && r.newVersion), "Choose either an existing Delivery or a new version");
export type DispatchReport = z.infer<typeof DispatchReportSchema>;

export const ReportLinkSchema = ReportKeySchema.extend({
  digest: Sha256PrefixedSchema, reported_at: time,
  resolution: z.enum(["delivery", "new-version", "same-event", "user-selected", "user-merged"]),
});
export type ReportLink = z.infer<typeof ReportLinkSchema>;
