Type: task
Status: needs-triage
Blocked by: 03, 04

# 05: Viewer multi-GPKG overlay preview for baseline bundles (Phase 2)

Spec: [../spec.md](../spec.md#5-follow-up-phase-2-ticket-05--out-of-initial-scope)

## Scope

When inspecting a `workdir-baseline-bundle/v5` Package (whose `out/bundle.yaml` references multiple member Packages containing `.gpkg` outputs) in the Viewer Inspector:
- Offer a combined map preview reusing `preview-map.tsx` (Leaflet + Tianditu) that loads selected `.gpkg` layers from multiple member Packages onto one canvas with per-member layer toggles and distinct colors.

## Notes

- Deliberately split as a Phase 2 follow-up after Tickets 01–04 are implemented and verified.
