# Deliver from a Project

Run these commands from the intended Project (or pass `--project "$project"`). Set variables to resolved references and actual values, not guessed selections.

1. Create a Delivery bound to an exact `Build` Package; attach relevant `Verify` evidence when useful:

   ```bash
   wpkg project deliver create "$build_ref" --slug "$delivery_slug" --title "$title"
   wpkg project deliver attach-verify "$delivery_folder" "$verify_ref"
   ```

   Use the returned dated folder name for `$delivery_folder`. The full folder name is at most 40 characters. `deliverable/` points to the Build's `out/`; `verification/` holds separate Verify Links. A Delivery cannot be repointed to a different Build. Multiple sends of the same Delivery get separate ledger entries, not duplicated folders.
2. If sending an archive, pack real bytes (ZIP by default; use `--format 7z` for 7z, `--include-verify` only if intended). Pack prints the file path and digest; use the returned path below. After actually sending, record the event, adding the bundle path only if one was sent:

   ```bash
   wpkg project deliver pack "$delivery_folder"
   wpkg project dispatch "$delivery_folder" --channel "$channel" --recipient "$recipient" --operator "$operator" --bundle "$bundle_path"
   ```

   Add `--include-verify` to dispatch when the recorded bundle includes Verify. Keep dispatches factual; packing without sending is not a dispatch. The archive under `outbound/` can be pruned without removing canonical Package bytes or recorded send evidence. Use a default app for recipient formats that the Viewer cannot preview.
3. On user direction, set or update a Current Slot for one authoritative `Build` or official `Source`. Use a multi-input Build when several disciplines should form one baseline; do not put unmanaged assets in the Project Registry.

   ```bash
   wpkg project slot set "$slot" "$pkg_ref" --note "$one_line_rationale"
   wpkg project slot list
   ```

   Author `registry/timeline.md` only from user-supplied narrative. Use `## YYYY-MM-DD — Title` or `## YYYY-MM — Title` and optionally link `../deliveries/<folder>`. A change to a Current Slot does not retarget existing Recipes or Deliveries.

## Inspect, retitle, or repair

- Start `wpkg project view [project]` to inspect the timeline, Star-Map, Package evidence, or dispatch history. The printed loopback URL is session-local; stop the foreground process with Ctrl+C. The Viewer has lightweight inline previews and bounded table/map previews; larger/unsupported artifacts go to an OS app. OS handoffs are confined to Project paths.
- `wpkg project retitle "$pkg_ref" "$new_title"` updates README H1 across all Case copies of the same ID in this Project. If the target is `delivery:<folder>`, it changes Delivery display metadata only. IDs, paths, and Links stay fixed.
- After a Project move, run `wpkg project doctor` to inspect Link drift. Relative directory symlinks can survive moves; Windows falls back to absolute-target junctions if needed. If repair is intended, run `wpkg project repair-links` and check the affected paths. It validates recorded Package identities and refuses to overwrite real files/directories. Doctor and the Viewer never repair Links.
