# v5 Immutable Store, Source Blob CAS, and Ephemeral Read-Only Viewer

---
Status: accepted (2026-12-06, workdir-pkg-v5 specification & decision record 08; evolves ADR-0005)
---

`workdir-pkg-v5` (`wpkg`) replaces the mutable v4 axis-step DAG with a single immutable primitive — the **Store Package** (`Source`, `Build`, `Verify`) — organized into Project-scoped Delivery & Registry (`deliveries/`, `registry/`) and Case-scoped Production (`<project>/<YYYY-MM-DD-case>/{drafts/, store/}`), while evolving `ADR-0005`'s live-frontend retirement into a strictly read-only, zero-daemon local HTTP Viewer.

- **Single authoritative writer (`wpkg` CLI):** All mutations happen through the `wpkg` CLI (`project`, `case`, `pkg`, `blob`). Authors iterate inside temporary single-use `drafts/<slug>-<draft6>/` workspaces and commit atomically into `<case>/store/<slug>-<short8>/` via `seal`, with `pkg_id` derived strictly from canonical RFC 8785 JSON over inputs, pure compute `Recipe`, and clean resolved implementation.
- **File-granularity `Source Blob Cache` and safe mirror dehydration:** `Source` `out/` files deduplicate into a machine-local read-only (`0444` / `+R`) content-addressed pool (`<workdirs-root>/.wpkg-blobs/sha256/<aa>/<bb>/<hash>`, default `10 GB` LRU) materialized via NTFS Hardlinks (with symlink/copy fallback across volumes) and backed by configured mirrors (`rustfs` mount verified by `.keep`, plus optional removable HDDs matched by Volume UUID + `.wpkg-mirror.json`). `wpkg blob prune` may unlink local `Source` `out/` hardlinks (`Dehydrated Source`) only after verifying the blob exists (`sha256` + size) on at least one mirror; `Build` and `Verify` `out/` trees remain regular files.
- **Ephemeral, strictly read-only local HTTP `Viewer` (`wpkg project view`):** Visualization runs strictly on demand as a foreground `127.0.0.1` `Bun.serve()` process that exits on Ctrl+C. It retains `ADR-0005`'s zero-background-daemon, zero-SQLite-event-store, and zero-server-disk-writes invariants: it never mutates `store/`, `deliveries/`, or `registry/`, opens `.gpkg` files with SQLite `mode=ro&immutable=1` (zero `-wal`/`-shm` sidecars), confines OS handoffs to the active `<project>/` root, and ignores frozen v1–v4 `workdir-dag.yaml` directories.
- **Archived event history preserved:** `data/events.db` remains byte-untouched as archived liveness history per `ADR-0005`.

## Consequences

- Disk bloat from repeated raw-data copies across Cases and Projects is eliminated via hardlinked `Source` blobs and mirror-verified dehydration, while Deliveries remain self-contained and offline-readable.
- Human analysts gain a calm, delivery-first Star-Map + Timeline + 3-tier non-blocking preview Viewer without reintroducing a background service, dual mutation path, or SQLite event store.
- All v5 persisted files, configs, CLI `--json` envelopes, and Viewer HTTP payloads are boundary-validated by strict Zod schemas under strict TypeScript compilation.
