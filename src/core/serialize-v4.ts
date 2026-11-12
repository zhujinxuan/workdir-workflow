import { stringify } from 'yaml';
import type { DagFileV4, Intake, ResultRegistry, ReviewRegistry, StepSpecV4 } from './schema.ts';
import { serializeEnvironment, serializeImportedFrom } from './serialize.ts';

function serializeStepV4(s: StepSpecV4): Record<string, unknown> {
  const step: Record<string, unknown> = { id: s.id, path: s.path };
  if (s.description !== undefined) step.description = s.description;
  step.status = s.status;
  if (s.updated !== undefined) step.updated = s.updated;
  if (s.superseded_by) step.superseded_by = s.superseded_by;
  if (s.environment !== undefined) step.environment = serializeEnvironment(s.environment);
  if (s.imported_from !== undefined) step.imported_from = serializeImportedFrom(s.imported_from);
  step.inputs = s.inputs;
  step.outputs = s.outputs;
  step.adhoc_outputs = s.adhoc_outputs;
  // ticket-04 declared handoffs — omitted until declared (converted roots and
  // string-only steps keep their exact bytes)
  if (s.declared_outputs !== undefined && s.declared_outputs.length > 0) {
    step.declared_outputs = s.declared_outputs;
  }
  if (s.typed_inputs !== undefined && s.typed_inputs.length > 0) {
    step.typed_inputs = s.typed_inputs;
  }
  // ticket-08 consumer intake references — omitted until declared
  if (s.intake_inputs !== undefined && s.intake_inputs.length > 0) {
    step.intake_inputs = s.intake_inputs;
  }
  // ticket-10 immutable integrations — omitted until the first integration
  if (s.integrations !== undefined && s.integrations.length > 0) {
    step.integrations = s.integrations.map((i) => ({
      output: { result: i.output.result, revision: i.output.revision },
      inputs: i.inputs,
      created: i.created,
    }));
  }
  return step;
}

/** Canonical v4 result-registry serialization (spec §2 key order — name,
 *  superseded_by?, current_revision?, revisions; revision: revision,
 *  produced_by, path, manifest_sha256, created, verification?).
 *  ticket-06 verification bindings are omitted until a contract declares
 *  checks, so converted roots and pre-ticket-06 revisions keep their bytes.
 *  ticket-10 integrations, delivery targets and delivery records are omitted
 *  until first use — never-present keys never drift existing roots. */
function serializeResultRegistry(r: ResultRegistry): Record<string, unknown> {
  const out: Record<string, unknown> = { name: r.name };
  if (r.superseded_by) out.superseded_by = r.superseded_by;
  if (r.current_revision) out.current_revision = r.current_revision;
  out.revisions = r.revisions.map((rev) => {
    const revOut: Record<string, unknown> = {
      revision: rev.revision,
      produced_by: { axis: rev.produced_by.axis, step: rev.produced_by.step },
      path: rev.path,
      manifest_sha256: rev.manifest_sha256,
      created: rev.created,
    };
    if (rev.verification !== undefined && rev.verification.length > 0) {
      revOut.verification = rev.verification.map((b) => ({
        check: b.check,
        path: b.path,
        length: b.length,
        sha256: b.sha256,
      }));
    }
    return revOut;
  });
  return out;
}

/** Canonical v4 intake serialization (ticket 08 — name, source{axis,result},
 *  pin?{revision,reason}; the pin is omitted when absent, so followers keep
 *  their exact bytes). */
function serializeIntake(i: Intake): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: i.name,
    source: { axis: i.source.axis, result: i.source.result },
  };
  if (i.pin) out.pin = { revision: i.pin.revision, reason: i.pin.reason };
  return out;
}

/** Canonical v4 review-registry serialization (ticket 07, spec §4 key order —
 *  registry: result, reviews; review: review, source_revision, members,
 *  path, created, intakes; intake: intake, created, source_revision, snapshot,
 *  members, working_baseline, reconciliation; disposition: member, kind, note?).
 *  Reconciliation state is always materialized (defaults included). */
function serializeReviewRegistry(r: ReviewRegistry): Record<string, unknown> {
  return {
    result: r.result,
    reviews: r.reviews.map((rv) => ({
      review: rv.review,
      source_revision: rv.source_revision,
      members: rv.members,
      path: rv.path,
      created: rv.created,
      intakes: rv.intakes.map((it) => ({
        intake: it.intake,
        created: it.created,
        source_revision: it.source_revision,
        snapshot: it.snapshot,
        members: it.members,
        working_baseline: it.working_baseline,
        reconciliation: {
          state: it.reconciliation.state,
          ...(it.reconciliation.note !== undefined ? { note: it.reconciliation.note } : {}),
          dispositions: it.reconciliation.dispositions,
          references: it.reconciliation.references,
          ...(it.reconciliation.resolved_at !== undefined
            ? { resolved_at: it.reconciliation.resolved_at }
            : {}),
        },
      })),
    })),
  };
}

/** Canonical v4 serialization (contract §1 key order — root: version, workdir,
 *  project?, title?, tags, created?, archived?, axes; axis: id, title?, purpose,
 *  path, storage_namespace?, replayability?, steps, results?, reviews?,
 *  branch_origin?, continues_from?, intakes?;
 *  step: id, path, v3 step conventions, then declared_outputs?, typed_inputs?,
 *  intake_inputs?). Optionals omitted
 *  when absent, superseded_by truthy-only — same rules as the v3 serializer. */
export function serializeDagV4(dag: DagFileV4): string {
  const out: Record<string, unknown> = {
    version: 4,
    workdir: dag.workdir,
  };
  if (dag.project !== undefined) out.project = dag.project;
  if (dag.title !== undefined) out.title = dag.title;
  out.tags = dag.tags;
  if (dag.created !== undefined) out.created = dag.created;
  if (dag.archived !== undefined) out.archived = dag.archived;
  out.axes = dag.axes.map((a) => {
    const axis: Record<string, unknown> = { id: a.id };
    if (a.title !== undefined) axis.title = a.title;
    axis.purpose = a.purpose;
    axis.path = a.path;
    if (a.storage_namespace !== undefined) axis.storage_namespace = a.storage_namespace;
    if (a.replayability !== undefined) {
      axis.replayability = {
        dirty: a.replayability.dirty,
        reason: a.replayability.reason,
        updated_at: a.replayability.updated_at,
        ...(a.replayability.verification_note !== undefined
          ? { verification_note: a.replayability.verification_note }
          : {}),
      };
    }
    axis.steps = a.steps.map(serializeStepV4);
    // ticket-05 result registries — omitted until first publication (converted
    // roots and never-publishing axes keep their exact bytes)
    if (a.results !== undefined && a.results.length > 0) {
      axis.results = a.results.map(serializeResultRegistry);
    }
    // ticket-07 review registries — omitted until the first `review new`
    if (a.reviews !== undefined && a.reviews.length > 0) {
      axis.reviews = a.reviews.map(serializeReviewRegistry);
    }
    // ticket-08 lineage and intakes — omitted until set
    if (a.branch_origin !== undefined) {
      axis.branch_origin = { axis: a.branch_origin.axis, anchor: a.branch_origin.anchor };
    }
    if (a.continues_from !== undefined) axis.continues_from = a.continues_from;
    if (a.intakes !== undefined && a.intakes.length > 0) {
      axis.intakes = a.intakes.map(serializeIntake);
    }
    return axis;
  });
  // ticket-10 delivery targets and immutable delivery records — omitted until
  // the first target/delivery (converted and pre-ticket-10 roots keep bytes)
  if (dag.delivery_targets !== undefined && dag.delivery_targets.length > 0) {
    out.delivery_targets = dag.delivery_targets.map((t) => {
      const target: Record<string, unknown> = { name: t.name, axis: t.axis, result: t.result };
      if (t.pin) target.pin = { revision: t.pin.revision, reason: t.pin.reason };
      if (t.review_required) target.review_required = true;
      return target;
    });
  }
  if (dag.deliveries !== undefined && dag.deliveries.length > 0) {
    out.deliveries = dag.deliveries.map((d) => ({
      delivery: d.delivery,
      target: d.target,
      axis: d.axis,
      result: d.result,
      revision: d.revision,
      integration: {
        step: d.integration.step,
        output: { result: d.integration.output.result, revision: d.integration.output.revision },
        inputs: d.integration.inputs,
      },
      path: d.path,
      members: d.members,
      created: d.created,
    }));
  }
  return stringify(out);
}
