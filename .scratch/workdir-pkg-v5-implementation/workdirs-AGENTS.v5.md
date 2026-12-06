# workdirs/ — production instructions (v5)

Use skill `workdir-workflow` for Case production, Package revision, delivery, or lineage and integrity checks. Use **Case** for a v5 analysis directory; `workdirs/` is the branch-independent root.

## Permanent Freeze

Every existing v1–v4 tree containing `workdir-dag.yaml` is permanently read-only. Leave its metadata, scripts, paths, reports, and historical evidence unchanged: outside callers may still refer to them. `wpkg` refuses a frozen target or cwd with exit 2. To continue analysis, work outside the frozen tree, create a separate v5 Case, and explicitly ingest selected authoritative inputs. There is no migration, conversion, or legacy writer path.

## Scope commands before running them

Use `wpkg` (or `bun "$SKILL/src/cli/wpkg.ts"`, with `SKILL` set to the `workdir-workflow` skill directory). See `wpkg <group> ... --help`. Use the configured workdirs root for production, and an isolated config and root for tests.

| Group | Owns |
|---|---|
| `wpkg case` | `case new <slug> --project <name>` creates a dated Case with `drafts/` and `store/`; `case copy <pkg_ref>` brings an existing Package and its complete input closure into the receiving Case; `case doctor` checks integrity. |
| `wpkg pkg` | `pkg ingest <slug> --from <path>` imports raw Source data without touching originals; `pkg draft new/run/list/discard` and `pkg seal` manage production; `pkg trace/diff` explain lineage and Recipe differences. |
| `wpkg project` | Delivery creation, `Verify` attachments, packing, actual dispatches, Current Slots, retitling, link repair, Doctor, and Viewer. |
| `wpkg blob` | `status`, `push`, `pull`, `prune` manage the shared Source Blob Cache and mirrors. |

A `<pkg_ref>` can be a full Package ID, unique hash prefix, Store directory name, `delivery:<folder>`, or `current:<slot>`. Use full Package IDs in Recipes, not mutable selectors.

## Case production

1. Stage raw inputs as `Source` Packages. Reuse sealed v5 Packages via Closure Copy, not filesystem copying or re-ingestion.
2. Author computation in an active Draft: pure `spec.yaml`, optional `config/` and `scripts/`, scratch in `work/`, expanded deliverable files in `out/`, and explanation in `README.md`. Keep runtime checkouts clean. Bind the real accepted upstream Packages; keep Build lineage shallow.
3. Run with `wpkg pkg draft run`, inspect actual outputs, and use `wpkg pkg seal` to finish. Optional `check.py` is a mechanical pre-Seal assertion and does not change Package Identity. A `Verify` Package is separate, terminal human evidence (plots, QA or comparisons); downstream Recipes cannot consume it. Prefer CSV/Parquet/HTML/PNG/Markdown/PDF for self-review; use `.xlsx`/`.docx` when a recipient needs them.
4. Treat `store/` as immutable. To revise a sealed Recipe, create a new Draft with `wpkg pkg draft new <slug> --from <pkg_ref>`; add `--detach` for an independent template without trial grouping. Retitle only through `wpkg project retitle`.

## Delivery and storage

- `deliveries/` at the Project root is the human front door. A Delivery links to one immutable Build; attach Verify evidence without modifying the Build. Use `wpkg project deliver pack` for a dereferenced archive, and record only real sends with `wpkg project dispatch`. A send is not a decision or sign-off.
- Keep `registry/timeline.md` and `registry/current/` user-directed. The timeline records explicitly supplied narrative; a Current Slot points to one authoritative Package. Ingest official datasets as `Source` Packages rather than creating a separate registry data shelf.
- The shared `.wpkg-blobs/sha256/` Source Blob Cache deduplicates read-only files and backs them up to configured mirrors. Use `wpkg blob prune` only for mirror-verified dehydration and `wpkg blob pull` for explicit rehydration. Do not unlink or edit Source files by hand.
- In the `workdirs/` Syncthing folder, add these patterns to `.stignore` to keep live Drafts, unfinished Store writes, and the machine-local cache off the sync:

  ```text
  */drafts/
  */store/.staging-*
  /.wpkg-blobs/
  ```
- Doctor and `wpkg project view [project]` are read-only. The foreground Viewer prints a temporary loopback URL and stops with Ctrl+C. Fix reported Delivery/Current Slot link drift explicitly with `wpkg project repair-links`; preserve real files and directories.
