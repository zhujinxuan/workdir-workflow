# Split an existing v4 axis without breaking historical handoffs

Status: needs-triage

## Problem

An existing axis has 23 registered steps: 12 superseded and 11 not superseded. The operator wants to put the superseded steps on a `deprecated` axis, stop adding to the original axis, and keep later delivery on a separate continuation. Today `axis new` creates an empty axis, `axis rename` moves the entire axis without changing its step count, and `axis relocate` only relocates an eligible root-backed axis wholesale. Supersession does not affect the count. No command can reassign existing step registrations.

The obstacle is not moving directories. Same-axis typed handoffs resolve their producer by bare step ID; splitting this example cuts captured handoffs and supersession links. External tools also refer to the current physical paths. An ad hoc edit risks silently breaking provenance or leaving a valid-looking, unreplayable DAG.

## Requested outcome

Provide a supported CLI migration that accepts an explicit set of existing step IDs (e.g., the 12 superseded steps), previews the exact split and blockers, then applies it under the workdir lock. Prefer a path-preserving mode for existing checkouts with live GIS or automation references. Choose an explicit representation for cross-axis live links and immutable historical evidence; do not recapture evidence merely because ownership changes.

## Acceptance criteria

- Given the 23-step fixture, split into 11 retained and 12 deprecated registrations (plus any existing unrelated continuation), with each original step present exactly once and IDs/statuses/output bytes preserved.
- Preserve resolvable supersession chains and captured producer/consumer links across the split, including steps with identical bare IDs on unrelated axes. Keep publication, integration, review, and delivery evidence unchanged, or refuse before modifying anything when these cannot be preserved.
- In path-preserving mode, leave input and output files in place and keep normal scope inference and future writes unambiguous even when step ownership changes.
- Dry run lists assignments, affected links and unsupported cases without changing any files. Failed preflight or stale source under the lock leaves original DAG and paths untouched. A successful migration is reported by `axis list` and `doctor` with no new broken or spuriously fresh handoffs.

## Comments

Reported from a local GIS workdir with live project references. No project-specific data is required to reproduce; a generated v4 fixture with captured handoffs and supersession crossing the requested cut is enough.

Implemented locally as the path-preserving `axis split` command. The split fixture and immutable-producer refusal fixture pass. Applied to the reported workdir: 11 retained, 12 deprecated, and the one-step continuation unchanged apart from its display description. Root and scoped `doctor` reported no findings; 47 typed handoffs and all 12 supersessions still resolve to their original registered paths with unchanged fingerprints. The three mounted review GeoPackages kept identical SHA-256 hashes.
