# Trace damage and repair an original

Start with [the original Host and both complete IDs](portable-packages.md#check-and-fetch). `pkg check` separates the publication fact (`history`) from the receiver's current ability to recover the closure (`current`). Read `error.details.records` on failure: use the failed record's own IDs and expected output digest, not a downstream report's IDs. A denied or unavailable read is not proof of loss. Restore access before considering a write.

## Inspect without writing

```sh
bun-wpkg pkg repair <pkg_id> <record_id> --host asus --sha256 <output_sha256> --json
bun-wpkg pkg repair <pkg_id> <record_id> --host asus --sha256 <output_sha256> --all --json
```

The first inspection follows known catalog links. `--all` requests a scan of committed records and recovery archives across **all configured sources on this target**, including other Projects. This requires receiver listing access. `affected` traces exact Record IDs and Input Slots. Check `complete` and `unchecked` before claiming a complete list. Coverage does not include other storage targets. The scan checks the listed closures, so it can transfer large outputs. An inspection can finish successfully while individual records are still missing, corrupt or unknown.

## Repair one selected object

Get separate user authorization for the exact target, digest and source file. A local or backup hit alone does not fix the target. With the writer and independent receiver configured, rerun the inspection with both write flags:

```sh
bun-wpkg pkg repair <pkg_id> <record_id> --host asus --sha256 <output_sha256> --all --from ./original.bin --authorize --json
```

A missing managed object can be conditionally recreated at its original key. For conflicting bytes, a readable verified original version or prior repair suffices. Otherwise `wpkg` preserves the conflict, stores a separate copy, reads it in full as the receiver and only then appends permanent repair evidence. Readers need permission to list and read the digest's repair records. A copy without evidence is not a completed repair. After interruption or denial inspect again; never move, overwrite or delete the conflicting object. Registered archives remain read-only.

**Lost Package metadata:** use `--archive` instead of `--sha256` for the exact original `tar.zst`, or `--commit` for a missing publication JSON. Work from the original Host with its verified backup. The archive must match the committed digest and all bindings. A missing commit requires a preserved publication receipt or, with `--all`, a matching downstream commit witness. Neither a catalog entry nor a similar Package from a different Host authorizes reconstructing history.

Check `action` separately from `records[].current`. Only `recoverable` after a full independent check establishes that closure's current state. Report other blockers and unexamined sources. If no original is available, report the historical record as currently unrecoverable or its history as unverifiable. Never rerun a Recipe to repair an original. A new experiment needs a separate user request.
