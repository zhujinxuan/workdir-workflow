# Deliver from a Project

Run these commands from the intended Project (or pass `--project "$project"`). Set variables to resolved references and actual values, not guessed selections.

1. Create a Delivery bound to an exact `Build` Package; attach relevant `Verify` evidence when useful:

   ```bash
   wpkg project deliver create "$build_ref" --slug "$delivery_slug" --title "$title"
   wpkg project deliver attach-verify "$delivery_folder" "$verify_ref"
   ```

   Use the returned dated folder name for `$delivery_folder`. The full folder name is at most 40 characters. `deliverable/` points to the Build's `out/`; `verification/` holds separate Verify Links. A Delivery cannot be repointed to a different Build. Multiple sends of the same Delivery get separate ledger entries, not duplicated folders.

   If writing `delivery.yaml` fails, `attach-verify` rolls back the Link it just created so you can retry with the same name. It does not overwrite or remove an existing file or directory.
2. If sending an archive, pack real bytes (ZIP by default; use `--format 7z` for 7z). Use `--include-verify` only when the send should include the attached Verify evidence. Pack prints the absolute archive path and SHA-256 digest (JSON: `bundleAbsPath` and `bundleSha256`); it does not record or send anything.

   ```bash
   wpkg project deliver pack "$delivery_folder"
   # Actually send the resulting archive before recording the event.
   wpkg project dispatch "$delivery_folder" --channel "$channel" --recipient "$recipient" --operator "$operator" --bundle "$bundle_path"
   ```

   Pass `--bundle` only if an archive was actually sent, using the exact file sent. Dispatch hashes that file rather than trusting a supplied digest. Add `--include-verify` to dispatch to attest that the archive included Verify evidence. A send without an archive omits both flags.

   Pack publishes only the completed archive and never replaces an existing file or reuses an archive path already recorded in the Project, even after pruning. On filesystems such as FAT and exFAT, an exclusive same-volume rename publishes the archive without a hardlink. If the destination supports neither exclusive rename nor hardlinks, pack fails without exposing a partial archive. To pack again, use `--dest` with a new path inside this Delivery's `outbound/` or outside the managed workdirs. Pruning `outbound/` does not remove canonical Package bytes or send records. Use a default app for recipient formats that the Viewer cannot preview.
3. On user direction, set or update a Current Slot for one authoritative `Build` or official `Source`. Use a multi-input Build when several disciplines should form one baseline; do not put unmanaged assets in the Project Registry.

   ```bash
   wpkg project slot set "$slot" "$pkg_ref" --note "$one_line_rationale"
   wpkg project slot list
   ```

   A Current Slot publishes `slot.yaml` and `out/` together as one pointer. If a real directory occupies the requested name, leave its contents untouched and choose a new name.
   If the first promotion is interrupted before an active selection is published, rerun `slot set` with the explicitly chosen Package. Repair will not promote an unfinished generation.

   Author `registry/timeline.md` only from user-supplied narrative. Use `## YYYY-MM-DD — Title` or `## YYYY-MM — Title` and optionally link `../deliveries/<folder>`. A change to a Current Slot does not retarget existing Recipes or Deliveries.

## Inspect, retitle, or repair

- Start `wpkg project view [project]` to inspect the timeline, Star-Map, Package evidence, or dispatch history. The printed loopback URL is session-local; stop the foreground process with Ctrl+C. The Viewer has lightweight inline previews and bounded table/map previews; larger/unsupported artifacts go to an OS app. OS handoffs are confined to Project paths.
- `wpkg project retitle "$pkg_ref" "$new_title"` updates README H1 across all Case copies of the same ID in this Project. If the target is `delivery:<folder>`, it changes Delivery display metadata only. IDs, paths, and Links stay fixed.
- After a Project move or loss of a public Slot Link, run `wpkg project doctor` to inspect drift. Relative directory symlinks can survive moves; Windows falls back to absolute-target junctions if needed. `wpkg project repair-links` validates recorded Package identities and rebuilds a missing public Slot Link from its recorded active selection. If the selection itself is missing, repair refuses to guess from retained generations. It never replaces real files/directories. Doctor and the Viewer never repair Links.
