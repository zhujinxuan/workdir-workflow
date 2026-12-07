---
description: Inspect Case Store health, lineage, or Project integrity without writes
---

# Inspect production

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
