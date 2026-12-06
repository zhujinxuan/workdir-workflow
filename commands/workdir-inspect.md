---
description: Inspect Case Store health, lineage, or Project integrity without writes
---

# Inspect production

1. Use the narrowest relevant scope:

   ```bash
   wpkg case doctor --case "$case_dir" --json
   wpkg project doctor --project "$project" --json
   wpkg pkg trace "$pkg_ref" --case "$case_dir"
   ```

   Case Doctor checks Store integrity and active Drafts. Project Doctor also checks Deliveries and Current Slots. Use `wpkg pkg diff "$left" "$right"` for manifest input/spec/implementation differences; use terminal Verify evidence for comparisons of actual results.
2. Separate blockers from advisories. For example, a mirror-verifiable Dehydrated Source is not corruption, a pruned Outbound Bundle is not a changed Package, and more than four Build hops is advisory. Neither Doctor nor the Viewer repairs or materializes files.
3. Report the subject, finding, severity and required action. For approved repairs, use the explicit action named in the finding (for example `wpkg project repair-links --project "$project"`). If the target is frozen, inspect static files only and leave its paths unchanged.
