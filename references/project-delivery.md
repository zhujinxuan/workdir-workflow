# Deliver from a Project

Run these commands from the intended Project (or pass `--project "$project"`). Set variables to resolved references and actual values, not guessed selections. If `bun-wpkg` is unavailable, see the [CLI fallback](../SKILL.md#run-wpkg).

1. Create a Delivery bound to an exact `Build` Package; attach relevant `Verify` evidence when useful:

   ```bash
   bun-wpkg project deliver create "$build_ref" --slug "$delivery_slug" --title "$title"
   bun-wpkg project deliver attach-verify "$delivery_folder" "$verify_ref"
   ```

   Use the returned dated folder name for `$delivery_folder`. The full folder name is at most 40 characters. `deliverable/` points to the Build's `out/`; `verification/` holds separate Verify Links. A Delivery cannot be repointed to a different Build. Multiple sends of the same Delivery get separate ledger entries, not duplicated folders.

   If writing `delivery.yaml` fails, `attach-verify` rolls back the Link it just created so you can retry with the same name. It does not overwrite or remove an existing file or directory.
2. If sending an archive, pack real bytes (ZIP by default; use `--format 7z` for 7z). Use `--include-verify` only when the send should include the attached Verify evidence. Pack prints the absolute archive path and SHA-256 digest (JSON: `bundleAbsPath` and `bundleSha256`); it does not record or send anything.

   ```bash
   bun-wpkg project deliver pack "$delivery_folder"
   # Actually send the resulting archive before recording the event.
   bun-wpkg project dispatch "$delivery_folder" --channel "$channel" --recipient "$recipient" --operator "$operator" --bundle "$bundle_path"
   ```

   Pass `--bundle` only if an archive was actually sent, using the exact file sent. Dispatch hashes that file rather than trusting a supplied digest. Add `--include-verify` to dispatch to attest that the archive included Verify evidence. A send without an archive omits both flags.

   Pack publishes only the completed archive and never replaces an existing file or reuses an archive path already recorded in the Project, even after pruning. On filesystems such as FAT and exFAT, an exclusive same-volume rename publishes the archive without a hardlink. If the destination supports neither exclusive rename nor hardlinks, pack fails without exposing a partial archive. To pack again, use `--dest` with a new path inside this Delivery's `outbound/` or outside the managed workdirs. Pruning `outbound/` does not remove canonical Package bytes or send records. Use a default app for recipient formats that the Viewer cannot preview.

   If an unsent Delivery was abandoned, run `bun-wpkg project deliver cancel "$delivery_folder" --reason "$reason"`. The Delivery stays in the timeline as explicitly do-not-send. It can no longer be packed or dispatched, and an already-dispatched Delivery cannot be cancelled. To send after cancellation, create a new Delivery.

3. On user direction, set or update a Current Slot for one authoritative `Build` or official `Source`.

   ```bash
   bun-wpkg project slot check --slot "$slot" "$pkg_ref"
   bun-wpkg project slot set "$slot" "$pkg_ref" --note "$one_line_rationale"
   bun-wpkg project slot list
   ```

   `slot check` is read-only. With no arguments it checks all active Current Slots. With `--slot "$slot"` alone it checks that active Slot against the others. Positional Package references or Slot names inspect only those roots; adding `--slot` simulates replacing that Slot alongside the remaining active Slots.

   `slot set` refuses divergent Package IDs within the candidate's input closure or across active Slots, even when their output bytes match. Inspect the revision/origin signals and output path/hash differences before promotion. If divergence is intentional, pass `--allow-divergence --reason "$reason"`; `slot.yaml` records the reason, timestamp, and number of findings.

   A Current Slot publishes `slot.yaml` and `out/` together as one pointer. If a real directory occupies the requested name, leave its contents untouched and choose a new name.
   If the first promotion is interrupted before an active selection is published, rerun `slot set` with the explicitly chosen Package. Repair will not promote an unfinished generation.

   Author `registry/timeline.md` only from user-supplied narrative. Use `## YYYY-MM-DD — Title` or `## YYYY-MM — Title` and optionally link `../deliveries/<folder>`. A change to a Current Slot does not retarget existing Recipes or Deliveries.

4. When several Packages form one baseline, seal a **Baseline Bundle** in an existing Case:

   ```bash
   bun-wpkg project slot bundle --case "$case_dir" --slug "$bundle_slug" \
     --member "survey=$survey_ref" --member "report=$report_ref"
   ```

   Use `Build` or `Source` members, including internal Packages that were never dispatched. The helper checks consistency, Closure-Copies cross-Case inputs, and seals a standard `Build` with named Input Slots. The default `out/bundle.yaml` records member titles, origin Cases, and output paths, sizes, and digests, marking spatial files without duplicating member bytes. Add `--copy` to materialize member files under `out/<member>/`; normal Build output rules still apply, so a Source archive can be listed in the manifest but not copied into Build output.

   To promote the result, add `--slot "$slot" --note "$rationale"`; this also checks the members against other active Current Slots. Divergence requires the same explicit `--allow-divergence --reason "$reason"` acknowledgement. Without `--slot`, the helper does not change any Current Slot.

## Inspect, retitle, or repair

- Run `bun-wpkg view` for an index of active Projects under the configured `defaultRoot`; refresh to rescan. Run `bun-wpkg project view [project]` to start at a Project by name or path, or omit the argument to infer the Project from cwd. Use **All Projects** or the Project selector to switch Projects. If the selected Project is not discoverable under `defaultRoot`, only that Project is available. The index excludes frozen trees, and a frozen selection is refused.

  Both commands print the `127.0.0.1` URL (JSON: `data.url`) without opening it. Open it in a browser and stop the foreground Viewer with Ctrl+C.

  **Port precedence:** `--port <port>` → `WPKG_VIEWER_PORT` in the command environment → `WPKG_VIEWER_PORT` in `.env` beside the resolved JSON config → ephemeral port. For a persistent default, put `WPKG_VIEWER_PORT=4321` in that `.env`. The Viewer reads only that key from the file and does not add its contents to the command environment. Port values must be decimal integers from 1 to 65535. A selected invalid value is a usage error; a selected port must bind exactly or the Viewer fails.

  A `WPKG_VIEWER_PORT` auto-loaded by Bun from the caller's working directory counts as command environment and takes precedence over the config-adjacent file. Use `--port` to override it, or invoke `bun --no-env-file "/absolute/path/to/workdir-workflow/src/cli/wpkg.ts" view` to disable Bun's automatic loading while retaining the Viewer's config-adjacent default.

  Inspect the timeline, Star-Map, Package evidence, or dispatch history. The Viewer has lightweight inline previews and bounded table/map previews; sealed HTML reports can load relative images from the same Package's outputs. Open larger or unsupported artifacts in an OS app. OS handoffs are confined to Project paths.
  The timeline opens **已发送** (Dispatched) when sends exist, then falls back to **当前基线** (Current Slots) or **全部** (All). Filter sends by recipient, channel, or text. All includes narrative chapters and shows pending and explicitly do-not-send Deliveries. Click a Current Slot to inspect its lineage and members, see which members have dispatched Deliveries, and compare current consistency findings with any recorded acknowledgement.
  Hover a Delivery's Dispatch badge to peek at its send history, or activate the badge to pin it. Use **Collapse** or Escape to dismiss it. Hovering elsewhere on the Delivery card still highlights lineage without opening the bubble.
- `bun-wpkg project retitle "$pkg_ref" "$new_title"` updates README H1 across all Case copies of the same ID in this Project. If the target is `delivery:<folder>`, it changes Delivery display metadata only. IDs, paths, and Links stay fixed.
- After a Project move or loss of a public Slot Link, run `bun-wpkg project doctor` to inspect drift. Relative directory symlinks can survive moves; Windows falls back to absolute-target junctions if needed. `bun-wpkg project repair-links` validates recorded Package identities and rebuilds a missing public Slot Link from its recorded active selection. If the selection itself is missing, repair refuses to guess from retained generations. It never replaces real files/directories. Doctor and the Viewer never repair Links.
