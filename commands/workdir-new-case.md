---
description: Create a Case and place its authoritative inputs
---

# Create a Case

1. Determine the Project and a short lowercase kebab-case Case slug (up to 24 characters). Create it under the configured root, not in a tool checkout or under a frozen tree:

   ```bash
   bun-wpkg case new "$case_slug" --project "$project"
   ```

   Use the returned Case path as `$case_dir` below. For a test or sandbox, use a separate `--config` pointing to the isolated root with no live mirrors and pass it to every command. A Case `--root` override alone does not isolate the shared blob cache.
2. For each authoritative raw file or input directory, ingest it non-destructively. For existing v5 compute or Source Packages in another Case, copy the Package's complete input closure instead:

   For the per-blob RustFS workflow, including photos already archived by `fsp`, add `--local-only` to `pkg ingest`. Without it, ingest can copy to online mirrors even when reusing a Package. See [Source storage](../references/source-storage.md) before authorizing remote writes.

   ```bash
   bun-wpkg pkg ingest "$source_slug" --from "$raw_path" --case "$case_dir"
   bun-wpkg case copy "$pkg_ref" --from-case "$producer_case" --case "$case_dir"
   ```

   Choose the applicable command for each input. Closure Copy preserves Package IDs; if lookup is unambiguous, `--from-case` may be omitted.
3. Report the Case path and the full IDs of inputs present in its Store. Continue with [Draft execution](workdir-run-draft.md) if computation is requested.
