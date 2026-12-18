---
description: Inspect Case Store health, lineage, or Project integrity without writes
---

# Inspect production

## Establish a portable v5 baseline (writes evidence)

Use this **only for onboarding**, not a read-only inspection. Configure a stable `hostId` (for example `asus`) in the local config. First identify the entire affected root and any in-flight operations. Stop old writers, drain old mount writebacks, then reconcile the affected objects directly against the storage service, bypassing the mount. If no writes were ever queued, document how you established that. Stop the root cutover if scope is uncertain, work remains or the baseline changes. Preserve both observations and reconcile before retrying.

```bash
bun-wpkg pkg verify "$pkg_ref" --case "$case_dir" \
  --writers-stopped --writeback-drained --direct-verified --json
```

These flags attest to checks you performed; they do not stop processes, flush a mount or contact storage for you. Keep `evidencePath` and the upstream records with the Case, outside the Store. Record the observation time, exact Package and Record IDs and checked references. This establishes the binding observed now, not proof of earlier history or remote publication. Investigate each reported chain in its original Case; never substitute another copy by ID. Leave frozen paths out of scope.

## Inspect without writes

1. Use the narrowest relevant scope:

   ```bash
   bun-wpkg case doctor --case "$case_dir" --json
   bun-wpkg project doctor --project "$project" --json
   bun-wpkg pkg trace "$pkg_ref" --case "$case_dir"
   ```

   Case Doctor checks Store integrity and active Drafts. Project Doctor also checks Deliveries and Current Slots. Use `bun-wpkg pkg diff "$left" "$right"` for manifest input/spec/implementation differences; use terminal Verify evidence for comparisons of actual results.

   In `--json` output, a successful Doctor puts its report in `data`; exit `1` with `error.code: "DOCTOR_BLOCKERS"` puts the same report shape in `error.details`. Schema-validation errors that include `error.details.issues` report each issue's `code`, `path`, and `message`.
2. Separate blockers from advisories. For example, a mirror-verifiable Dehydrated Source is not corruption, a pruned Outbound Bundle is not a changed Package, and more than four Build hops is advisory. Neither Doctor nor the Viewer repairs or materializes files.
3. Report the subject, finding, severity and required action. For approved repairs, use the explicit action named in the finding (for example `bun-wpkg project repair-links --project "$project"`). If the target is frozen, inspect static files only and leave its paths unchanged.
