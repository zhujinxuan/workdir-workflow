# 12: End-to-end PPU walkthrough smoke suite & Windows primitive conformance

**Type:** feature
**What to build:** Prove the complete v5 system end-to-end in isolated temporary roots across realistic single-Case (`dingyuan`) and multi-variant cross-Case (`kangping`) PPU workflows, verifying all audited ergonomic, path-length, deduplication, Windows Link/Hardlink, and zero-write `Viewer` invariants without touching real `workdirs/` project directories.

**Blocked by:** 08 — Strictly read-only `wpkg project doctor` and `wpkg case doctor`; 11 — `Viewer` Layout A Preact + strict TypeScript frontend (zero-CDN `Bun.build()`)

**Status:** ready-for-agent
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [ ] Automate the `dingyuan` single-Case PPU scenario (`Source` ingestion → `Scripted` hourly Build → post-seal `--from` revision → terminal `Verify` HTML/PNG → `Delivery` + `Dispatch` + `deliver pack` → `doctor`) in an isolated temp root.
- [ ] Automate the `kangping` multi-variant cross-Case PPU scenario (`Source` ingestion with `Blob` deduplication → Case A base Build + `Current Slot` → Case B `Closure Copy` + 3 sibling variants → multi-input `Verify` comparison → `Delivery` + `retitle` + `timeline.md` overlay → `blob prune` dehydration + transparent auto-pull replay → HTTP `Viewer` multi-delivery merge + zero-write snapshot).
- [ ] Assert all quantitative & safety invariants: authored YAML stays compact (no per-file input fingerprints), generated Store & Delivery paths stay safely under Win32 `MAX_PATH` / Excel limits, `0` redundant ZIPs inside `store/`, compute `depth <= 3` (`Verify` adds `0`), `Source` Hardlink `+R` dedup holds across Cases, Windows Relative Symlink / Junction fallback + `repair-links` real-directory refusal pass platform conformance, and real `workdirs/` projects (such as `workdirs/kangping/`) are never touched.
