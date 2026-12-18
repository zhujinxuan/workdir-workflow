---
description: Revise a Draft or seed a new Draft from a sealed Package
---

# Revise a Package Recipe

Revision creates new work. To retrieve a past result, [recover the original](../references/recipe.md#recover-the-original-or-run-a-new-experiment) instead. For a Build revision, [review replayability](../references/recipe.md#design-a-build-for-replay) even if only one parameter changes.

1. Resolve the exact Case and target. For an active Draft, edit its Recipe in place and [run it again](workdir-run-draft.md). For a sealed Package, inspect the Package Manifest and the output you intend to change; use `bun-wpkg pkg trace "$pkg_ref"` if dependency scope is unclear.
2. Seed a fresh Draft without touching the Store:

   ```bash
   bun-wpkg pkg draft new "$new_slug" --from "$pkg_ref" --case "$case_dir"
   ```

   This copies the Recipe and `check.py`, not README or output bytes, and pulls in any missing upstream closure. Normal seeding records `revised_from` for trial grouping; add `--detach` to borrow the Recipe as a template for independent work. This hint is not an Input Slot.
3. Change the actual compute inputs, parameters, or implementation required by the request. Avoid serial trial chains: bind a trial directly to the same accepted upstream input when that input is unchanged. For a display-title-only request, use `bun-wpkg project retitle "$pkg_ref" "$new_title"` instead.
4. Run, inspect, and seal the new Draft. Report how it differs from the old Package (`bun-wpkg pkg diff "$old_ref" "$new_ref"`). Existing Package dependencies and Deliveries remain bound to their original IDs; do not change Current Slots or delivery choices implicitly.
