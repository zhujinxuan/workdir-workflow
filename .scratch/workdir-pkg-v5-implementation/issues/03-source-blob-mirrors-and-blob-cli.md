# 03: `Source Blob Cache` mirrors (`rustfs` + Volume-UUID HDD) and `wpkg blob {push, pull, prune, status}`

**Type:** feature
**What to build:** Add mirror discovery (`rustfs` mount and Volume-UUID removable drives), opportunistic mirror backup during `ingest`, and the full `wpkg blob` CLI family (`push`, `pull`, `prune`, `status`) so local `Source` storage stays within its `10 GB` LRU budget without ever risking data loss.

**Blocked by:** 02 — Canonical `Package Identity`, copy-only `Source` `ingest`, and local `Source Blob Cache`

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Define `zod` `.strict()` schemas for per-machine mirror settings and removable drive `.wpkg-mirror.json` (`mirror_uuid`), resolving `rustfs` mirrors via `.keep` sentinel check and removable HDDs via OS Volume UUID + `.wpkg-mirror.json` rather than hardcoded drive letters.
- [x] Extend `wpkg pkg ingest` to opportunistically copy missing `sha256` blobs to online mirrors (skipping idempotently when matching `sha256` + size already exist, never mutating `manifest.json`) while succeeding gracefully offline with an informational notice.
- [x] Implement `wpkg blob push [project|case]` to upload any locally cached `Source` blobs missing on online mirrors without touching Store metadata.
- [x] Implement `wpkg blob prune [--budget <size>] [--case <case>]` (default `10 GB` LRU) to dehydrate cold `Source` `out/` hardlinks (`Dehydrated Source`, preserving `manifest.json`/`spec.yaml`/`README.md`) while **hard-refusing** to evict any blob not verified present (`sha256` + size) on at least one mirror.
- [x] Implement `wpkg blob pull <case|pkg_ref>` to rehydrate dehydrated `Source` packages from priority mirrors with full `sha256` verification and Hardlink restoration, and `wpkg blob status` to report cache usage vs. budget, online mirrors, un-synced blob counts, and dehydrated package counts.
- [x] Verify via CLI tests over simulated `rustfs`/UUID mirrors (offline/online toggling and never-evict-unsynced safety) plus an opt-in live `rustfs` conformance suite gated on `~/rustfs-mounted/.keep` using an isolated temporary prefix under `~/rustfs-mounted/experiments/` cleaned up unconditionally on teardown.

## Comments

Resolved on `feat/workdir-pkg-v5` (commit `f271abf`, merged). `bunx tsc --noEmit` exit 0; `bun test` 25 pass, 0 fail (including live `rustfs` conformance).
