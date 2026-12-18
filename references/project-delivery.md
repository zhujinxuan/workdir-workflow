# Deliver from a Project

Run these commands from the intended Project (or pass `--project "$project"`). Set variables to resolved references and actual values, not guessed selections. If `bun-wpkg` is unavailable, see the [CLI fallback](../SKILL.md#run-wpkg).

## One interactive writer

For a shared Project, give each machine a distinct, stable `hostId`. On **every** participating machine set `projectSync.root` to the absolute local path of the same dedicated NAS directory outside the workdirs root. Set `projectSync.authority` to the one interactive host's ID. For example, the executor's config fragment is:

```json
{
  "hostId": "e14",
  "projectSync": { "root": "N:/isolated-project-facts", "authority": "asus" }
}
```

Use an existing, accessible share. Never treat a missing mount as an empty share. The interactive machine owns Slot decisions, Delivery changes and existing titles; an executor names new Packages and reports actual sends. This is a workflow convention, not a permissions service. Keep NAS permissions separate from Package storage credentials. Without `projectSync`, local v5 has no distributed writer policy.

When changing interactive machines, stop the previous writer first. Use its effective Registry if available, not generation directory dates. If it is unavailable, explain that the last complete NAS snapshot may lag. Obtain the user's choice before selecting a replacement baseline. Keep any late old choice for comparison, not automatic adoption.

## Delivery and baseline steps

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
   bun-wpkg project dispatch "$delivery_folder" --channel "$channel" --recipient "$recipient" --operator "$operator" --subject "$subject" --confirmed --bundle "$bundle_path"
   ```

   Pass `--bundle` only if an archive was actually sent, using the exact file sent. Dispatch hashes that file rather than trusting a supplied digest. Add `--include-verify` to dispatch to attest that the archive included Verify evidence. A send without an archive omits both flags.

   Pack publishes only the completed archive and never replaces an existing file or reuses an archive path already recorded in the Project, even after pruning. On filesystems such as FAT and exFAT, an exclusive same-volume rename publishes the archive without a hardlink. If the destination supports neither exclusive rename nor hardlinks, pack fails without exposing a partial archive. To pack again, use `--dest` with a new path inside this Delivery's `outbound/` or outside the managed workdirs. Pruning `outbound/` does not remove canonical Package bytes or send records. Use a default app for recipient formats that the Viewer cannot preview.

   To abandon a Delivery, first confirm with the user that it was **never sent**, including sends known only to an offline reporter. Run `bun-wpkg project deliver cancel "$delivery_folder" --reason "$reason" --confirmed-unsent`. Shared Projects require that confirmation and a successful NAS check. Resolve any pending or ambiguous reports before retrying. Cancellation permanently blocks local packing and registration on the original Delivery. It cannot recall messages, stop outside forwarding or cancel calculations. Create a separate Delivery to send the same Build again.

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

   With `projectSync` configured, `slot set` and `slot bundle --slot` take effect on the interactive host **before** NAS synchronization. Check `localEffective` and `sync.status` separately (under `slot` for a bundle). `pending` leaves the new choice active; `sync.lastComplete` is only the last observation when `sync.observed` is `last-known`. Restore connectivity, then run `bun-wpkg project slot sync`. This retries the entire active Registry, never a queued old choice. It does not upload Packages. Verify existing unbound Current Slots before synchronizing them.

   ```bash
   bun-wpkg project slot list --latest --json                 # on the interactive host
   bun-wpkg project slot list --synced --project "$project" --json  # also works without a local Project
   ```

   On an execution host, `slot list` reads the last complete NAS selection by default. It can lag the interactive host. If NAS is unreachable, wait; do not substitute a cached Link. For an explicit latest request, use the interactive host's `--latest` result. Lock the selected `slots[]` entry's `origin.hostId`, `pkgId`, `recordId` and named `inputs` through `records[]`. An unpublished choice stays selected while you wait for materials.

   When changing computers, stop the old writer. Use the old Registry's active selections if readable, never generation modification times. Otherwise review `--synced` as possibly stale and have the user choose on the new interactive host with `slot set`. A retry cannot take over another host's choices. On `conflict`, preserve both Registries and compare them, including all other Slots. Do not overwrite a newer choice with a recovered old one. Rebuild Links only on the local Project with its exact packages and binding evidence.

   Author `registry/timeline.md` only from user-supplied narrative. Use `## YYYY-MM-DD — Title` or `## YYYY-MM — Title` and optionally link `../deliveries/<folder>`. A change to a Current Slot does not retarget existing Recipes or Deliveries.

4. When several Packages form one baseline, seal a **Baseline Bundle** in an existing Case:

   ```bash
   bun-wpkg project slot bundle --case "$case_dir" --slug "$bundle_slug" \
     --member "survey=$survey_ref" --member "report=$report_ref"
   ```

   Use `Build` or `Source` members, including internal Packages that were never dispatched. The helper checks consistency, Closure-Copies cross-Case inputs, and seals a standard `Build` with named Input Slots. The default `out/bundle.yaml` records member titles, origin Cases, and output paths, sizes, and digests, marking spatial files without duplicating member bytes. Add `--copy` to materialize member files under `out/<member>/`; normal Build output rules still apply, so a Source archive can be listed in the manifest but not copied into Build output.

   To promote the result, add `--slot "$slot" --note "$rationale"`; this also checks the members against other active Current Slots. Divergence requires the same explicit `--allow-divergence --reason "$reason"` acknowledgement. Without `--slot`, the helper does not change any Current Slot.

## Record an actual send, including while offline

`project dispatch` records an external send, never transmits anything or proves receipt. Use `--confirmed` only for user confirmation of a **completed** send, or `--event "$account_and_message_id"` for a stable channel sent-event identifier. A send instruction, internal handoff, archive, upload, or uncertain send does not qualify. With `projectSync` only the designated interactive machine can register directly. Without sync, the existing direct invocation itself is the operator's attestation. Pending reports always need explicit proof.

Use `--sent-at '2026-12-17T15:30:00+08:00'` for a known actual time, `--just-sent` for an approximate time, neither for unknown. Report and booking timestamps are separate; historical `sent_at` without `time_basis` is registration time only.

On a reporting machine, use a stable local `--id` for retries. Supply the exact Build Package ID, Record ID and **origin** host (which can differ from the reporter). For example, after sending one file:

```bash
bun-wpkg project dispatch report --id "$report_id" --event "$account_and_message_id" \
  --channel "$channel" --operator "$operator" --recipient "$recipient" --subject "$subject" \
  --build "$pkg_id" --record "$record_id" --origin "$origin_host" \
  --delivery "$delivery_folder" --just-sent --files "$sent_files_json" --json
bun-wpkg project dispatch list --json
bun-wpkg project dispatch sync --json
```

- `--files` is a JSON array of `{"path":"figures/one.txt","sha256":"sha256:…"}` using original paths relative to `out/` and full digests of the bytes actually sent. Check any external edits before attributing them to the Build. `--bundle` hashes the actual archive separately. `--verify` is a JSON array of `{"hostId":"asus","pkgId":"sha256:…","recordId":"sha256:…"}` for the Verify records actually sent, `[]` for known none. Omit unknown evidence; a later attachment is not proof.
- For an explicitly new version use `--new-version "$slug"` instead of `--delivery`. Omit both when attribution is unclear. Never reuse a report ID for a resend. Distinct event IDs identify distinct sends even if all other details match.
- `local-only` means keep this machine available. `nas-unconfirmed` means the original was read back but not yet independently confirmed. Run `project dispatch sync` on the interactive machine to import and acknowledge without booking. Check `list` again on the reporter. Only `authority-read` / `safeToShutdownForReport: true` clears **that report alone**; it says nothing about Package recovery or handoff.
- On the interactive machine, run `bun-wpkg project dispatch reconcile --json`. Check `problems`, each `problem`, and `booking` with its folder, Dispatch ID and timestamp. Retry after an interruption or missing reply. A matching event links multiple originals to one entry. Conflicts, missing bytes and ambiguous attribution require review; other reports can still be booked.

After user confirmation, resolve one report with `project dispatch reconcile --report "$host:$report_id" --confirmed --delivery "$delivery_folder"` for a distinct send, add `--merge d01` for the **same** event, or use `--new-version "$slug"` instead of `--delivery` for a different version. These decisions cannot bypass mismatched Build or sent-file evidence.

### Late sends and Verify suggestions

A report naming a cancelled Delivery is still a send fact. On the interactive machine, `project dispatch reconcile --json` shows the cancellation, the original report, and whether the send preceded the cancellation or happened afterwards. Unknown or approximate times do not establish order. Review the actual channel evidence with the user. **Never remove the cancellation.**

```bash
bun-wpkg project dispatch reconcile --report "$host:$report_id" --confirmed \
  --new-version "$separate_slug" --reason "$verified_explanation"
```

If order was uncertain, add `--sent-at "$verified_actual_time"` with an offset. This books the send once on a separate Delivery bound to the original Build. Its `late_report` identifies the cancelled Delivery, both reasons, the original report digest and the verified chronology. Recording a mistaken send is not authorization to send. Repeat the same resolution after a lost reply.

To propose rather than attach new evidence, run this from the executor's Verify Case:

```bash
bun-wpkg project deliver suggest-verify "$delivery_folder" "$verify_ref" --name "$name" \
  --build "$pkg_id" --record "$record_id" --origin "$origin_host" \
  --observed-title "$title_as_seen" --note "$review_note"
```

This is not a send or a Package transfer. If offline, run `project dispatch sync` on the executor when reconnected. On the interactive machine, `project dispatch sync --json` lists `suggestions`, local evidence and conflicts. Confirm the intended Build, Verify and title with the user, recover the exact Verify if necessary, then use `attach-verify` under a free name. Suggestions never replace existing titles or attachments. Attaching or renaming later cannot change which files, archive or Verify were actually sent. A legacy “included Verify” flag does not identify the specific Verify.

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
