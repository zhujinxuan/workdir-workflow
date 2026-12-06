# 02 — Separate local wpkg configuration from reusable inputs

Type: task
Status: resolved

Untrack `wpkg.config.json` with `git rm --cached`, leaving its local bytes unchanged, and explicitly ignore that repo-root file. Commit a portable `wpkg.config.example.json` and document how to copy it or select an external config. Preserve the existing `--config`, `WPKG_CONFIG`, and default-path behavior.

Acceptance: the personal config remains readable locally but is absent from the next commit; the example is tracked and loads through the supported config path without any machine-specific values. Do not rewrite existing commits or remove `.scratch/` material.

## Answer

Untracked and ignored the local config without changing its bytes. The example loaded successfully through `wpkg blob status --config` in an isolated directory. The scaffold and mirror-schema tests passed without relying on the local config.
