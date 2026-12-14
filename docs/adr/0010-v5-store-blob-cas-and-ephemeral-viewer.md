# v5 Immutable Store, Source Blob CAS, and Ephemeral Read-Only Viewer

---
Status: accepted (2026-12-06, workdir-pkg-v5 specification & decision record 08; evolves ADR-0005)
---

`workdir-pkg-v5` (`wpkg`) replaces the mutable v4 axis-step DAG with a single immutable primitive — the **Store Package** (`Source`, `Build`, `Verify`) — organized into Project-scoped Delivery & Registry (`deliveries/`, `registry/`) and Case-scoped Production (`<project>/<YYYY-MM-DD-case>/{drafts/, store/}`), while evolving `ADR-0005`'s live-frontend retirement into a strictly read-only, zero-daemon local HTTP Viewer.

- **Single authoritative writer (`wpkg` CLI):** All mutations happen through the `wpkg` CLI (`project`, `case`, `pkg`, `blob`). Authors iterate inside temporary single-use `drafts/<slug>-<draft6>/` workspaces and commit atomically into `<case>/store/<slug>-<short8>/` via `seal`, with `pkg_id` derived strictly from canonical RFC 8785 JSON over inputs, pure compute `Recipe`, and clean resolved implementation.
- **File-granularity `Source Blob Cache` and safe mirror dehydration:** `Source` `out/` files deduplicate into a machine-local read-only (`0444` / `+R`) content-addressed pool (`<workdirs-root>/.wpkg-blobs/sha256/<aa>/<bb>/<hash>`, default `10 GB` LRU) materialized via NTFS Hardlinks (with symlink/copy fallback across volumes) and backed by configured mirrors (`rustfs` mount verified by `.keep`, plus optional removable HDDs matched by Volume UUID + `.wpkg-mirror.json`). `wpkg blob prune` may unlink local `Source` `out/` hardlinks (`Dehydrated Source`) only after verifying the blob exists (`sha256` + size) on at least one mirror; `Build` and `Verify` `out/` trees remain regular files.
- **Ephemeral, strictly read-only local HTTP `Viewer` (`wpkg project view`):** Visualization runs strictly on demand as a foreground `127.0.0.1` `Bun.serve()` process that exits on Ctrl+C. It retains `ADR-0005`'s zero-background-daemon, zero-SQLite-event-store, and zero-server-disk-writes invariants: it never mutates `store/`, `deliveries/`, or `registry/`, opens `.gpkg` files with SQLite `mode=ro&immutable=1` (zero `-wal`/`-shm` sidecars), confines OS handoffs to the active `<project>/` root, and ignores frozen v1–v4 `workdir-dag.yaml` directories.
- **Atomically published Current Slots:** `registry/current/<slot>/slot.yaml` and `out/` are reached through a fixed public `<slot>` directory Link. The adjacent `.wpkg-slot-<slot>.active` pointer is the sole mutable selection: writers prepare both paths in a hidden sibling generation, then swap the active pointer in one operation (symlink rename on POSIX; reparse record replacement on Windows). Writers serialize via an OS-released lock. Readers pin one local generation; prior generations stay intact but are not exposed as history. `repair-links` rebuilds a missing public Link from that exact active selection; it refuses to pick an orphan generation if commitment evidence is missing or to replace ordinary paths. Relative Links survive a Project move. Repair remaps stale junctions to the exact validated local generation and never follows the old absolute target. An earlier one-hop managed pointer can be adopted while its exact selection is still provable. This guarantee covers coherent process-level publication, not power-loss durability or atomic Syncthing replication.
- **Retired index archive:** The maintainer's checkout no longer contains `data/events.db`; it remains in Git history. [ADR-0005](0005-live-frontend-retirement.md#archived-event-history) records the original archival decision. The events are neither authoritative workflow evidence nor a runtime dependency for `wpkg` or the Viewer.

## Amendment: local Source retention and slow links

The [Source cache policy](../../.scratch/source-remote-copy/spec.md#8-慢网传输与本机回收) supersedes the original LRU rule and qualification of a cached RustFS mount for eviction. A VFS can return the correct bytes before any independent object exists. Mounts are read paths, not write authorities or deletion evidence. Require a current full check of the bound managed object outside the VFS, or a verified independent removable mirror. Protect the complete active Slot closure by digest across Projects, and exclude active and queued inputs before ranking the remainder by frequency and recency.

Machine-local usage history and durable, explicitly authorized transfer intents live outside Packages. Their storage is separate from the Project Registry; it is neither a publication log nor a new source of Package identity. An on-demand CLI worker can resume jobs without keeping a daemon alive or giving the Viewer a write path. A cache threshold is a prompt, not consent to delete.

## Consequences

- Disk bloat from repeated raw-data copies across Cases and Projects is eliminated via hardlinked `Source` blobs and mirror-verified dehydration, while Deliveries remain self-contained and offline-readable.
- Human analysts gain a calm, delivery-first Star-Map + Timeline + 3-tier non-blocking preview Viewer without reintroducing a background service, dual mutation path, or SQLite event store.
- All v5 persisted files, configs, CLI `--json` envelopes, and Viewer HTTP payloads are boundary-validated by strict Zod schemas under strict TypeScript compilation.

## Multi-Project Viewer

`view` and `project view` start the same foreground Viewer. One loopback port serves the `/` index and `/p/<project>/` Project URLs. The configured workdirs root is rediscovered on refresh; a legacy selection outside that scan stays viewable by itself. A requested port is exact, not a rendezvous with another process. There is no daemon, instance registry, or port fallback.

Sealed output URLs identify both Package Identity and the physical Case Store copy, so a report and its relative images share a directory without choosing an arbitrary copy. The HTML sandbox remains opaque and restricts image sources to that copy. Only image subresource responses from the dedicated sealed-output route relax `Cross-Origin-Resource-Policy` so that the opaque iframe can display them; no CORS access is granted.
