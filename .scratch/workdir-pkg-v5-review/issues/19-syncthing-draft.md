# Workspace instruction draft omits the three required Syncthing exclusions.

Type: bug
Status: resolved

Review base: `v4-frozen...badc116`.

Acceptance: Correct the evidenced behavior through the applicable public CLI, HTTP, UI-state, or temporary filesystem seam; record proof and disposition before closing.

## Evidence

The workspace instructions draft's Delivery and storage section now lists the exact spec §3 patterns `*/drafts/`, `*/store/.staging-*`, and `/.wpkg-blobs/`. No active Syncthing configuration or production instructions were edited.
