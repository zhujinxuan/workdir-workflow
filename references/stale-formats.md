# Reading frozen v1–v4 trees

Under the [Permanent Freeze Invariant](../docs/adr/0009-permanent-freeze-no-migrate.md), any tree containing `workdir-dag.yaml` is historical. Inspect files without touching bytes or paths. Older tools or docs may describe edits, conversions, or recovery procedures; they are not current instructions. `wpkg` rejects frozen working directories and targets with exit 2, and the v5 Viewer skips them inside mixed Projects.

The CLI checks for freeze before dispatch, including `--help` from inside a frozen tree. Canonical path checks follow symlinks and junctions: an alias or a not-yet-created child does not make a frozen ancestor writable.

To continue engineering work, start a [separate v5 Case](../commands/workdir-new-case.md) from outside the frozen tree. Explicitly select and ingest authoritative inputs. Carry only the intended input bytes, not historical DAG, journals, reviews, ledgers, or derived status metadata.

| Artifact | How to read it |
|---|---|
| `workdir-dag.yaml`, old step/axis directories | Static lineage records. Preserve original paths, including non-padded step names that outside scripts or QGIS projects may still refer to. |
| `tasks.yaml`, `workdir-convert-journal/`, old locks and reports | Inert historical evidence; not input to `wpkg`, not cleanup candidates. |
| Former repository file `data/events.db` | Archived activity from the retired index service. The file remains in Git history, not in the maintainer's checkout. It is neither authoritative workflow evidence nor a runtime dependency or Viewer dataset. See [ADR-0005](../docs/adr/0005-live-frontend-retirement.md#archived-event-history). |

[Frozen vocabulary](v4-frozen-glossary.md) and the [historical format spec](FORMAT-SPEC.md) explain archival records. [ADR-0010](../docs/adr/0010-v5-store-blob-cas-and-ephemeral-viewer.md) defines the current read-only Viewer.
