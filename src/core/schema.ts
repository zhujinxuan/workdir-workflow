import { z } from 'zod';

/** The workdir marker file. A directory containing this file IS a workdir — the
 *  dedicated name makes workdirs self-identifying and impossible to confuse with
 *  other systems' dag.yaml files (e.g. the experiments pipeline). */
export const DAG_FILENAME = 'workdir-dag.yaml';

export const STEP_STATUSES = ['pending', 'in-progress', 'done', 'failed', 'abandoned'] as const;
export const StepStatusSchema = z.enum(STEP_STATUSES);
export type StepStatus = z.infer<typeof StepStatusSchema>;

/** v3 per-step environment block. `source` is required when the block is present;
 *  every other field is optional so `{ source: unknown }` is a valid minimal record. */
export const EnvironmentSchema = z.object({
  repo: z.string().optional(),
  branch: z.string().optional(),
  commit: z.string().optional(),
  dirty: z.boolean().optional(),
  uv_lock_sha: z.string().optional(),
  tools: z.array(z.string()).default([]),
  captured_at: z.string().optional(),
  source: z.enum(['captured', 'assumed', 'unknown']),
});
export type StepEnvironment = z.infer<typeof EnvironmentSchema>;

/** v3 per-step provenance: one edge per file imported from another workdir. */
export const ImportedFromSchema = z.array(z.object({
  workdir: z.string().min(1),
  step: z.string().min(1),
  path: z.string().min(1),
  copied_at: z.string(),
  note: z.string().optional(),
}));
export type ImportedFromEdge = z.infer<typeof ImportedFromSchema>[number];

export const StepSpecSchema = z.object({
  id: z.string().min(1),
  description: z.string().optional(),
  status: StepStatusSchema,
  updated: z.string().optional(),
  superseded_by: z.string().nullish(),
  /** v3: environment the step ran in. Absent on legacy steps — never drift. */
  environment: EnvironmentSchema.optional(),
  /** v3: provenance edges for files imported from other workdirs. Absent — never drift. */
  imported_from: ImportedFromSchema.optional(),
  inputs: z.array(z.string()).default([]),
  outputs: z.array(z.string()).default([]),
  adhoc_outputs: z.array(z.string()).default([]),
});
export type StepSpec = z.infer<typeof StepSpecSchema>;

export const DagFileSchema = z.object({
  version: z.union([z.literal(2), z.literal(3)]),
  workdir: z.string().min(1),
  /** v3: project slug for branch-independent roots. Absent — never drift. */
  project: z.string().optional(),
  title: z.string().optional(),
  tags: z.array(z.string()).default([]),
  created: z.string().optional(),
  archived: z.boolean().optional(),
  steps: z.array(StepSpecSchema).default([]),
});
export type DagFile = z.infer<typeof DagFileSchema>;

/** Lowercase ASCII slug shared by axis ids and declared output names. */
export const SlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);

/** v4 axis identifier: lowercase kebab-case (canonical root has exactly one axis, `main`). */
export const AxisIdSchema = SlugSchema;

/** v4 declared output (spec §1 user story 15): a named bundle of member paths
 *  relative to the producing step's directory. Declaration is the handoff
 *  contract — the members need not exist on disk yet. */
export const DeclaredOutputSchema = z.object({
  name: SlugSchema,
  members: z.array(z.string().min(1)).min(1),
});
export type DeclaredOutput = z.infer<typeof DeclaredOutputSchema>;

/** Consumer-observed fingerprint of one producer member at capture time
 *  (spec §1 user story 16): canonical workdir-root-relative path plus length
 *  and SHA-256, recorded before execution, integration or publication. */
export const InputFingerprintSchema = z.object({
  /** Workdir-root-relative posix path the consumer observed. */
  path: z.string().min(1),
  length: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type InputFingerprint = z.infer<typeof InputFingerprintSchema>;

/** v4 typed same-axis input (ticket 04): producer `{step, output}` plus the
 *  consumer-recorded fingerprints. Empty fingerprints mean the consumer has
 *  captured no evidence — unknown, never fresh. */
export const TypedInputSchema = z.object({
  step: z.string().min(1),
  output: SlugSchema,
  fingerprints: z.array(InputFingerprintSchema).default([]),
});
export type TypedInput = z.infer<typeof TypedInputSchema>;

/** Canonical revision id (spec §2): `r{index}:sha256:{64 lowercase hex}`.
 *  Indices begin at one per result; identical hashes under different indices
 *  remain distinct revision events. */
export const RevisionIdSchema = z.string().regex(/^r[1-9][0-9]*:sha256:[0-9a-f]{64}$/);
export type RevisionId = z.infer<typeof RevisionIdSchema>;

/** Manual method descriptor (spec §3): closed, contains no invented code,
 *  command or environment — manual provenance is exactly this record. */
export const ManualMethodSchema = z.object({
  kind: z.literal('manual'),
  note: z.string().optional(),
});
export type ManualMethod = z.infer<typeof ManualMethodSchema>;

/** Canonical byte descriptor shared by manifest members/contracts/readme,
 *  command-method code lists and verification bindings: one path plus the
 *  length and SHA-256 of the exact bytes. */
export const ByteDescriptorSchema = z.object({
  path: z.string().min(1),
  length: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ByteDescriptor = z.infer<typeof ByteDescriptorSchema>;

/** Command method descriptor (spec §3, ticket 06): closed provenance for
 *  command-produced publications — the ordered argv that produced the bytes
 *  plus the exact code state and the applicable runtime/platform/dependency
 *  environment. Code identity binds either the enclosing VCS repository
 *  (commit, tree and hashed dirty overlays/deletions) or a canonical non-VCS
 *  code-file list. */
export const CommandMethodSchema = z.object({
  kind: z.literal('command'),
  /** Ordered argv — argument order is significant (spec §3). */
  argv: z.array(z.string().min(1)).min(1),
  /** VCS code identity when the producer ran inside a git repository. */
  vcs: z.object({
    /** Repository identity: the origin URL, or the repository root basename
     *  when no origin exists (absolute machine paths never enter identity). */
    repo: z.string().min(1),
    commit: z.string().regex(/^[0-9a-f]{4,64}$/),
    tree: z.string().regex(/^[0-9a-f]{4,64}$/),
    /** Working-tree overlays (modified/added/untracked) as canonical
     *  repo-root-relative descriptors, sorted by path. */
    dirty_overlays: z.array(ByteDescriptorSchema).default([]),
    /** SHA-256 over the RFC 8785 canonical overlay list. */
    dirty_overlays_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    /** Deleted tracked paths, sorted. */
    dirty_deletions: z.array(z.string().min(1)).default([]),
    /** SHA-256 over the canonical deletion list. */
    dirty_deletions_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }).optional(),
  /** Canonical code-file descriptors of the producer working directory when
   *  no VCS applies. */
  code_files: z.array(ByteDescriptorSchema).optional(),
  /** Applicable runtime/platform/dependency-lock environment. */
  environment: z.object({
    runtime: z.string().min(1),
    platform: z.string().min(1),
    /** Nearest dependency-lock file between the producer step and the
     *  workdir root, bound by workdir-root-relative path and SHA-256. */
    dependency_lock: z.object({
      path: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    }).optional(),
  }).optional(),
});
export type CommandMethod = z.infer<typeof CommandMethodSchema>;

/** Publication method descriptor (spec §3): manual or command — manual never
 *  invents code, command or environment details for hand-assembled work. */
export const PublicationMethodSchema = z.union([ManualMethodSchema, CommandMethodSchema]);
export type PublicationMethod = z.infer<typeof PublicationMethodSchema>;

/** One contract-declared verification check (ticket 06, spec §3): a stable
 *  check id plus the ordered verifier argv and optional extra environment.
 *  Verifiers run with the staged revision directory as cwd and typically
 *  invoke staged contract files; evidence lands under verification/evidence/. */
export const DeclaredCheckSchema = z.object({
  id: SlugSchema,
  argv: z.array(z.string().min(1)).min(1),
  env: z.record(z.string()).optional(),
});
export type DeclaredCheck = z.infer<typeof DeclaredCheckSchema>;

/** v1 checks contract: the revision-bound contract-file shape that declares
 *  required check ids. Contract files without this shape stay opaque bytes. */
export const ContractChecksSchema = z.object({
  version: z.literal(1),
  checks: z.array(DeclaredCheckSchema),
});
export type ContractChecks = z.infer<typeof ContractChecksSchema>;

/** Root binding for one immutable per-check verification record: check id
 *  plus path/length/SHA-256 of the record file (spec §3). */
export const VerificationBindingSchema = z.object({
  check: SlugSchema,
  path: z.string().min(1),
  length: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type VerificationBinding = z.infer<typeof VerificationBindingSchema>;

/** Immutable per-check verification record (spec §3): binds the revision id,
 *  the producer manifest hash, the outcome, the verifier method and every
 *  evidence file by path/length/SHA-256. Never part of revision identity. */
export const VerificationRecordSchema = z.object({
  version: z.literal(1),
  check: SlugSchema,
  revision: RevisionIdSchema,
  manifest_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  outcome: z.enum(['pass', 'fail']),
  verifier: z.object({
    kind: z.literal('command'),
    argv: z.array(z.string().min(1)).min(1),
    env: z.record(z.string()).optional(),
    exit_code: z.number().int().nullish(),
    signal: z.string().optional(),
  }),
  evidence: z.array(ByteDescriptorSchema).default([]),
});
export type VerificationRecord = z.infer<typeof VerificationRecordSchema>;

/** Immutable registration of one published revision (spec §2): the complete
 *  canonical id, producing axis/step (registered but never part of the hash
 *  preimage), storage path, manifest identity and creation timestamp. */
export const ResultRevisionSchema = z.object({
  revision: RevisionIdSchema,
  produced_by: z.object({ axis: AxisIdSchema, step: z.string().min(1) }),
  /** Workdir-root-relative posix path of the installed revision directory. */
  path: z.string().min(1),
  manifest_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Registration timestamp — excluded from revision identity (spec §3). */
  created: z.string().min(1),
  /** Verification bindings (ticket 06): every registered per-check record by
   *  check id, path, length and SHA-256. Absent when no contract declared
   *  checks, so converted roots and pre-ticket-06 revisions keep their bytes. */
  verification: z.array(VerificationBindingSchema).optional(),
});
export type ResultRevision = z.infer<typeof ResultRevisionSchema>;

/** Named result registry on one axis (spec §2): optional result-name
 *  supersession, the explicit current-revision selector and the immutable
 *  revision registrations. Absent from the axis until first publication, so
 *  converted roots keep their bytes. */
export const ResultRegistrySchema = z.object({
  name: SlugSchema,
  /** Result-name supersession (spec §2): the corrected result that replaced
   *  this one. Current pickers hide superseded results by default while
   *  existing revisions and pins stay valid. */
  superseded_by: SlugSchema.nullish(),
  /** The explicit current revision — publication advances it by default,
   *  `result select` reselects an existing revision. */
  current_revision: RevisionIdSchema.nullish(),
  revisions: z.array(ResultRevisionSchema).default([]),
});
export type ResultRegistry = z.infer<typeof ResultRegistrySchema>;

/** Intake pin (ticket 08, spec §2): the exact full revision ID plus a
 *  mandatory reason. A pin freezes the intake's resolution until it is
 *  explicitly refreshed or removed; no pin means follow current. */
export const IntakePinSchema = z.object({
  revision: RevisionIdSchema,
  reason: z.string().min(1),
});
export type IntakePin = z.infer<typeof IntakePinSchema>;

/** Named consumer intake (ticket 08, spec §2): belongs to a consumer axis and
 *  names a source `{axis, result}` on a different axis. Cross-axis consumption
 *  goes through intakes, never through typed same-axis step inputs. */
export const IntakeSchema = z.object({
  name: SlugSchema,
  source: z.object({ axis: AxisIdSchema, result: SlugSchema }),
  pin: IntakePinSchema.nullish(),
});
export type Intake = z.infer<typeof IntakeSchema>;

/** Branch origin (ticket 08, spec §1): `{axis, anchor}` — the anchor is a step
 *  of the source axis and is INCLUDED in the eligible source range. The actual
 *  selected source revisions remain intake dependencies, never implied ones. */
export const BranchOriginSchema = z.object({
  axis: AxisIdSchema,
  anchor: z.string().min(1),
});
export type BranchOrigin = z.infer<typeof BranchOriginSchema>;

// --- Integrations, delivery targets and delivery records (ticket 10, spec §2)
// Declared before `StepSpecV4Schema`, whose step shape embeds integrations.

/** One exact input binding of an immutable integration (spec §2): a cross-axis
 *  intake resolved to the exact revision at integrate time. */
export const IntegrationIntakeInputSchema = z.object({
  kind: z.literal('intake'),
  /** The consumer intake name on the integration step's axis. */
  intake: SlugSchema,
  source: z.object({ axis: AxisIdSchema, result: SlugSchema }),
  /** The exact resolved revision bound at integrate time — never re-resolved. */
  revision: RevisionIdSchema,
});
export type IntegrationIntakeInput = z.infer<typeof IntegrationIntakeInputSchema>;

/** One exact input binding of an immutable integration (spec §2): an
 *  unpublished same-axis handoff bound by the consumer-recorded fingerprints. */
export const IntegrationHandoffInputSchema = z.object({
  kind: z.literal('handoff'),
  step: z.string().min(1),
  output: SlugSchema,
  fingerprints: z.array(InputFingerprintSchema).min(1),
});
export type IntegrationHandoffInput = z.infer<typeof IntegrationHandoffInputSchema>;

export const IntegrationInputSchema = z.union([
  IntegrationIntakeInputSchema,
  IntegrationHandoffInputSchema,
]);
export type IntegrationInput = z.infer<typeof IntegrationInputSchema>;

/** Immutable integration (spec §2): exact resolved input revisions and/or
 *  unpublished handoff fingerprints bound to one exact output revision.
 *  Historical integrations never change — changed expected inputs require a
 *  new output revision and a new integration. Lives on the explicit
 *  integration step it binds. */
export const IntegrationRecordSchema = z.object({
  /** The integrated output: one published revision of the integration step. */
  output: z.object({ result: SlugSchema, revision: RevisionIdSchema }),
  inputs: z.array(IntegrationInputSchema).default([]),
  created: z.string().min(1),
});
export type IntegrationRecord = z.infer<typeof IntegrationRecordSchema>;

/** Delivery-target pin (spec §2): the exact revision plus a mandatory reason.
 *  No pin means the target follows the result's explicit current revision. */
export const DeliveryTargetPinSchema = z.object({
  revision: RevisionIdSchema,
  reason: z.string().min(1),
});
export type DeliveryTargetPin = z.infer<typeof DeliveryTargetPinSchema>;

/** Root delivery target (spec §2): a stable name mapped to `{axis, result}`,
 *  an optional revision pin and an optional `review_required` policy. Targets
 *  are always explicit — never inferred from newest state or lineage. */
export const DeliveryTargetSchema = z.object({
  name: SlugSchema,
  axis: AxisIdSchema,
  result: SlugSchema,
  pin: DeliveryTargetPinSchema.nullish(),
  /** When true, the selected revision needs a review bound through
   *  `review new` and every captured intake on it resolved. */
  review_required: z.boolean().default(false),
});
export type DeliveryTarget = z.infer<typeof DeliveryTargetSchema>;

/** Immutable managed-delivery record (spec §2): audit and visibility evidence
 *  binding the target, the exact integrated output revision, the exact
 *  integration identity and the delivered-member path/length/SHA-256
 *  descriptors. Never a persisted readiness stamp. */
export const DeliveryRecordSchema = z.object({
  /** Monotonic per-target delivery number, allocated without reuse. */
  delivery: z.number().int().positive(),
  target: SlugSchema,
  axis: AxisIdSchema,
  result: SlugSchema,
  /** The exact integrated output revision that was delivered. */
  revision: RevisionIdSchema,
  /** The exact integration identity at delivery time. */
  integration: z.object({
    step: z.string().min(1),
    output: z.object({ result: SlugSchema, revision: RevisionIdSchema }),
    inputs: z.array(IntegrationInputSchema).default([]),
  }),
  /** Workdir-root-relative path of the installed delivery directory. */
  path: z.string().min(1),
  /** Delivered members: path/length/SHA-256 of every installed file. */
  members: z.array(ByteDescriptorSchema).min(1),
  created: z.string().min(1),
});
export type DeliveryRecord = z.infer<typeof DeliveryRecordSchema>;

/** v4 step: a v3 step plus the explicit workdir-root-relative path it lives at,
 *  plus the ticket-04 declared handoffs (optional — absent until declared, so
 *  converted roots keep their bytes). `intake_inputs` (ticket 08) lists the
 *  names of the consumer axis's intakes this step consumes; it never replaces
 *  or rewrites ordinary dependency records. */
export const StepSpecV4Schema = StepSpecSchema.extend({
  path: z.string().min(1),
  declared_outputs: z.array(DeclaredOutputSchema).optional(),
  typed_inputs: z.array(TypedInputSchema).optional(),
  intake_inputs: z.array(z.string().min(1)).optional(),
  /** Immutable integrations registered by `workdir integrate` (ticket 10) —
   *  absent until the first integration, so other roots keep their bytes. */
  integrations: z.array(IntegrationRecordSchema).optional(),
});
export type StepSpecV4 = z.infer<typeof StepSpecV4Schema>;

/** v4 axis: an ordered analysis line at a fixed root-relative location.
 *  Ticket-08 lineage/intake fields are optional and absent on ordinary and
 *  converted axes — their bytes never drift. */

// --- Human review instances (ticket 07, spec §4) ---------------------------
// Review live bytes are independent, mutable working copies — expected to
// drift, never part of publication or intake identity. Intake snapshots are
// immutable numbered copies whose bytes are transitively bound by each intake
// record's member descriptors. Reconciliation state is the only mutable part
// of an intake record; its snapshot binding and source provenance are not.

/** Reconciliation state of one intake (spec §4): independent per intake —
 *  resolving one intake never resolves a later one. */
export const REVIEW_INTAKE_STATES = ['pending', 'in-progress', 'resolved'] as const;
export const ReviewIntakeStateSchema = z.enum(REVIEW_INTAKE_STATES);
export type ReviewIntakeState = z.infer<typeof ReviewIntakeStateSchema>;

/** Canonical byte descriptor for review schema records (same shape as the
 *  publication ByteDescriptor — path, length, SHA-256 of the exact bytes). */
export const ReviewByteDescriptorSchema = z.object({
  path: z.string().min(1),
  length: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ReviewByteDescriptor = z.infer<typeof ReviewByteDescriptorSchema>;

/** Explicit comment/conflict disposition of one snapshot member. */
export const ReviewDispositionSchema = z.object({
  member: z.string().min(1),
  kind: z.enum(['comment', 'conflict']),
  note: z.string().optional(),
});
export type ReviewDisposition = z.infer<typeof ReviewDispositionSchema>;

/** One captured intake: an immutable numbered snapshot plus its mutable
 *  reconciliation state. `members` binds every snapshot byte transitively;
 *  `working_baseline` records the live working-copy bytes the capture
 *  started from (equal at capture; live bytes drift afterwards by design). */
export const ReviewIntakeRecordSchema = z.object({
  /** Decimal intake number, allocated monotonically per review without reuse. */
  intake: z.number().int().positive(),
  created: z.string().min(1),
  /** Exact source revision the review was created from — provenance anchor. */
  source_revision: RevisionIdSchema,
  /** Review-relative snapshot directory (`intakes/<decimal>`). */
  snapshot: z.string().min(1),
  /** Snapshot byte binding: path/length/SHA-256 for every member. */
  members: z.array(ReviewByteDescriptorSchema).min(1),
  /** Live working-copy descriptors at capture time (the reconciliation
   *  baseline). Equal to `members` at capture; live drift afterwards is
   *  expected and informational. */
  working_baseline: z.array(ReviewByteDescriptorSchema).min(1),
  /** The mutable reconciliation state (spec §4). */
  reconciliation: z.object({
    state: ReviewIntakeStateSchema,
    note: z.string().optional(),
    dispositions: z.array(ReviewDispositionSchema).default([]),
    /** Free-form references to changed working sources or resulting
     *  publications recorded at reconciliation time. */
    references: z.array(z.string()).default([]),
    /** Set exactly when state is `resolved`. */
    resolved_at: z.string().optional(),
  }),
});
export type ReviewIntakeRecord = z.infer<typeof ReviewIntakeRecordSchema>;

/** One review instance: exact source revision/member provenance, the
 *  workdir-root-relative instance directory (independent editable `live/`
 *  copies plus `intakes/<decimal>/` snapshots) and its captured intakes. */
export const ReviewRecordSchema = z.object({
  /** Per-result review number (`review-<n>`), monotonic without reuse. */
  review: z.number().int().positive(),
  /** The exact source revision id (`r<index>:sha256:<hash>`). */
  source_revision: RevisionIdSchema,
  /** Selected source members with their exact published bytes. */
  members: z.array(ReviewByteDescriptorSchema).min(1),
  /** Workdir-root-relative review directory. */
  path: z.string().min(1),
  created: z.string().min(1),
  intakes: z.array(ReviewIntakeRecordSchema).default([]),
});
export type ReviewRecord = z.infer<typeof ReviewRecordSchema>;

/** Per-result review registry on one axis (spec §4) — absent until the first
 *  `review new`, so converted roots and never-reviewed axes keep their bytes. */
export const ReviewRegistrySchema = z.object({
  result: SlugSchema,
  reviews: z.array(ReviewRecordSchema).default([]),
});
export type ReviewRegistry = z.infer<typeof ReviewRegistrySchema>;

/** Working-tree replayability acknowledgement after a physical axis move.
 *  Absence records no move-repair requirement, not proof of replayability. */
export const AxisReplayabilitySchema = z.object({
  dirty: z.boolean(),
  reason: z.string().refine((value) => value.trim().length > 0, 'must not be blank'),
  updated_at: z.string().min(1),
  verification_note: z.string().refine((value) => value.trim().length > 0, 'must not be blank').optional(),
});
export type AxisReplayability = z.infer<typeof AxisReplayabilitySchema>;

export const AxisSpecSchema = z.object({
  id: AxisIdSchema,
  title: z.string().optional(),
  purpose: z.string(),
  path: z.string().min(1),
  /** Immutable storage ownership; never an axis selector or alias. */
  storage_namespace: SlugSchema.optional(),
  /** Only an explicit replayable acknowledgement clears a move requirement. */
  replayability: AxisReplayabilitySchema.optional(),
  steps: z.array(StepSpecV4Schema).default([]),
  /** Named published results (spec §1/§2) — absent until first publication. */
  results: z.array(ResultRegistrySchema).optional(),
  /** Branch origin (spec §1) — set at branch creation, never mutated later. */
  branch_origin: BranchOriginSchema.optional(),
  /** Continuation lineage (spec §1): the peer axis this one continues. */
  continues_from: AxisIdSchema.optional(),
  /** Named consumer intakes (spec §2) — absent until first intake. */
  intakes: z.array(IntakeSchema).optional(),
  /** Per-result human review registries (ticket 07, spec §4) — absent until
   *  the first `review new`. */
  reviews: z.array(ReviewRegistrySchema).optional(),
});
export type AxisSpec = z.infer<typeof AxisSpecSchema>;

/** v4 canonical root: axes replace the flat step list (spec §7). */
export const DagFileV4Schema = z.object({
  version: z.literal(4),
  workdir: z.string().min(1),
  project: z.string().optional(),
  title: z.string().optional(),
  tags: z.array(z.string()).default([]),
  created: z.string().optional(),
  archived: z.boolean().optional(),
  axes: z.array(AxisSpecSchema).min(1),
  /** Root delivery targets (ticket 10, spec §2) — absent until the first
   *  target, so converted and pre-ticket-10 roots keep their bytes. */
  delivery_targets: z.array(DeliveryTargetSchema).optional(),
  /** Immutable managed-delivery records (ticket 10, spec §2) — absent until
   *  the first managed delivery. */
  deliveries: z.array(DeliveryRecordSchema).optional(),
});
export type DagFileV4 = z.infer<typeof DagFileV4Schema>;

export type DagFormat = 'v4' | 'v3' | 'v2' | 'v1-list' | 'v1-map' | 'unknown';

export interface ParsedDag {
  /** null when the file is unparseable — callers render a drift card, never crash */
  dag: DagFile | null;
  format: DagFormat;
  /** real problems: unparseable yaml, schema violations, salvaged steps */
  drift: string[];
  /** informational: legacy format in use, inferred fields — NOT drift */
  notes: string[];
}

export const ConfigSchema = z.object({
  activeDays: z.number().int().default(7),
  roots: z.record(z.string(), z.string()).default({}),
  /** Names a roots entry used by `workdir new` when --root is omitted. */
  defaultRoot: z.string().optional(),
  /** Root names (or paths) holding read-only archived trees — mutating a workdir
   *  under one requires --branch-coupled. */
  archiveRoots: z.array(z.string()).default([]),
});
export type WorkdirConfig = z.infer<typeof ConfigSchema>;
