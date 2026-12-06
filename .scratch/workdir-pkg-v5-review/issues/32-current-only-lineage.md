# Keep authoritative superseded Current Slots visible when a Project has no Deliveries.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

Without Deliveries, the Viewer uses Current Slot targets and their upstream lineage, even for superseded revisions. Test 11 distinguishes authoritative Current Slots from discarded trials and proves that explicit Delivery scopes remain narrow.
