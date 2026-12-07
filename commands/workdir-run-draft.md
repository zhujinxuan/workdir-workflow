---
description: Author, run, and seal a Build or Verify Draft
---

# Run a Draft

1. In the intended Case, run `bun-wpkg pkg draft list` to identify an active Draft or create one:

   ```bash
   bun-wpkg pkg draft new "$slug" --role build --mode hosted
   ```

   Use `--role verify` for terminal review evidence and `--mode scripted` for custom code. If outside the Case, pass `--case "$case_dir"` to each command. Use the returned Draft ID when a bare slug could be ambiguous.
2. Fill in the [Recipe](../references/recipe.md). Read declared Input Slots, write scratch in `work/`, and produce expanded deliverable files in `out/`. Put intent, assumptions, and interpretation in Draft `README.md`.
3. Run and inspect the actual artifacts. If the Draft has a mechanical `check.py`, use `--check` to run it now; Seal runs it when present regardless.

   ```bash
   bun-wpkg pkg draft run "$draft_id" --check
   bun-wpkg pkg seal "$draft_id"
   ```

   Seal reuses an intact Store hit or a matching clean Run Witness before it considers running the Recipe again. It runs the current Draft's `check.py` even on a Store hit. A failed check leaves the Draft and its witnessed output intact; fix the assertion and retry Seal without rerunning the Recipe. Do not treat a failed check or missing file as review evidence. Use `bun-wpkg pkg draft discard "$draft_id"` only for work explicitly being abandoned.

   `draft run` refuses to clear `out/` if it contains a nested frozen v1–v4 tree. Seal and discard refuse a Draft containing any nested frozen tree, before removing any files. Leave the historical tree untouched.
   Run and Seal check every Source Input's actual output and cache paths before restoring any Source bytes. A freeze refusal does not partially rehydrate earlier Inputs.
4. Report the sealed Package ID, output paths, and actual check or review outcomes. It is not a Delivery unless one was explicitly created.
