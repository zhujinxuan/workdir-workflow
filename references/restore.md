# Restore original Packages into a new Case

Use `case restore` for computation from original bytes. For a single file or a publication check, use [check and fetch](portable-packages.md#check-and-fetch) instead. Restoration never runs an old Recipe or `check.py`, adopts a Current Slot, or publishes anything.

1. Use the [receiver configuration](portable-packages.md#configure-rustfs) with the intended local `defaultRoot`. Reserve an unused **dated** Case name under the target Project. For an accepted [delegation](delegation.md), use the original `caseName`, Project and exact records even after midnight. Do not create the directory with `case new`.
2. Give both full lowercase `sha256:` IDs for each selected Package. Use the origin `hostId` when known; otherwise omit the host and its comma to probe the allowed sources. Repeat `--record` to include other inputs or terminal Verify evidence. For example, with the original IDs in shell variables:

   ```sh
   bun-wpkg case restore 2026-12-18-wind --project 'Wind study' \
     --record "e14,$buildPkgId,$buildRecordId" \
     --record "e14,$verifyPkgId,$verifyRecordId" --json
   ```

3. Require `opened` or `already_open` and compare `caseDir`, `records[].origin`, both IDs and every `inputs` edge with the request. `titles` reports optional display lookups separately. A retry checks the existing Case locally; **it does not recheck remote availability**. For readiness or handoff, independently [check the publications](portable-packages.md#check-and-fetch).
4. Start a [new Draft](../commands/workdir-run-draft.md) in `caseDir`. Bind the restored Source or Build by full Package ID and the agreed optional relative path. Even a single-file selection restores every output and upstream Source. Inspect Verify separately; it cannot be a Recipe input.

## Interrupted or blocked

Keep the parent of `defaultRoot` private, writable and on the same native volume as the destination. Allow space for independent read-only outputs. An interrupted attempt can leave verified downloads and incomplete private assemblies **outside** the workdirs root. Preserve `error.details.stage` and retry the identical command, including the original record order. Matching downloads are rehashed before reuse. A new assembly becomes visible only by exclusive directory rename. Do not move staging files into a Store or clear unknown occupants.

Inspect `error.details.cause` for exact records, affected slot chains and failed reads. Unavailable or denied access is not proof of absence. Wait for access, obtain missing originals or request authorized repair of conflicting bytes. A mismatched same-ID record needs a separate Case, never a substitute binding. For a path collision, occupied target, full disk or unsafe volume boundary, preserve both sides and resolve the local problem before retrying. Never recompute to repair an original.
