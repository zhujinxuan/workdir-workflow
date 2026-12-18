# Publish a Package title

Use the [interactive Project writer](project-delivery.md#one-interactive-writer) for an existing title. Set `hostId` and `projectSync.authority` to the same stable ID on that machine. An origin host can supply an initial name when it first publishes a new Package; without an explicit authority it cannot replace an existing remote name.

From a Case in the original Project:

```sh
bun-wpkg project retitle "$pkg_id" "Reviewed wind observations"
bun-wpkg pkg push "$pkg_id" --json
```

Retitle changes the local root README heading across Project copies. It does not upload anything. The next manual Push that includes the Package reads its current heading, even on `--resume`. A title belongs to one Project and Package ID. Distinct records can share it: keep the exact origin, Package ID and Record ID. A copy in another Project cannot rename the original. A Delivery title and past sends are separate.

Check `titleSync` apart from publication and recovery. `unchanged` needs no action. For `skipped`, check the writer, original Project and local heading. For `conflict`, inspect the winning value and confirm which name to use before another Push. For `failed`, restore receiver access and conditional-write support, then push from the interactive host. Do not overwrite an object by hand or rerun a Recipe.

Use [exact check or fetch](portable-packages.md#check-and-fetch) to see `display` for the selected record and each upstream. `available` gives the last observed remote title. `absent` means no title was found; `failed` means it could not be verified. Neither invalidates verified originals. A new Case restore applies a readable title to the root README, preserving its body and all outputs, including `out/README.md`. If title lookup fails, review `titles` in the restore result and keep the original bytes; do not infer a name from another Project or a cached catalog.
