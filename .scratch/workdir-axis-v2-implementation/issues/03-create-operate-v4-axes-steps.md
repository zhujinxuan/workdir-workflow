# 03: Create and operate v4 axes and steps

**What to build:** Users can create and inspect v4 workdirs, ordinary axes and physical per-axis steps, then manage their lifecycle and metadata through the canonical CLI.

**Blocked by:** 02 — Convert legacy roots to the v4 main axis

**Status:** resolved

- [ ] `workdir new` creates a v4 main axis, and `axis new/list/show` manages ordinary purpose-specific axes with physical axis folders and stable IDs independent of paths.
- [ ] `step new/show/status/io/supersede` supports per-axis creation-order numbering, explicit root-relative paths, append-only lifecycle and the twelve-non-raw-step continuation proposal without automatic creation.
- [ ] Every registered step and converted root-level step resolves through canonical cwd inference, explicit overrides and exact selectors without ambiguous main-axis defaults.
- [ ] Existing title, tag, archive and hard-copy import behavior works on v4 with import provenance and no modification of imported step inputs.
- [ ] Human output, single-document `--json`, operation IDs and the shared exit-code contract are observable for every implemented command.
- [ ] CLI/filesystem tests cover new and converted paths, scope selection, metadata, imports, lifecycle transitions and invalid ambiguity.
- [ ] Command groups, nested subcommands and options use Commander rather than bespoke argument parsing while preserving the specified public CLI, JSON and exit behavior.
