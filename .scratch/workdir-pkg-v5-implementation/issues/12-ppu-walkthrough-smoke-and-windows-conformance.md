# 12: End-to-end PPU walkthrough smoke suite & Windows primitive conformance

**Type:** feature
**What to build:** Prove the complete v5 system end-to-end in isolated temporary roots across realistic single-Case (`dingyuan`) and multi-variant cross-Case (`kangping`) PPU workflows, verifying all audited ergonomic, path-length, deduplication, Windows Link/Hardlink, and zero-write `Viewer` invariants without touching real `workdirs/` project directories.

**Blocked by:** 08 — Strictly read-only `wpkg project doctor` and `wpkg case doctor`; 11 — `Viewer` Layout A Preact + strict TypeScript frontend (zero-CDN `Bun.build()`)

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Automate the `dingyuan` single-Case PPU scenario (`Source` ingestion → `Scripted` hourly Build → post-seal `--from` revision → terminal `Verify` HTML/PNG → `Delivery` + `Dispatch` + `deliver pack` → `doctor`) in an isolated temp root.
- [x] Automate the `kangping` multi-variant cross-Case PPU scenario (`Source` ingestion with `Blob` deduplication → Case A base Build + `Current Slot` → Case B `Closure Copy` + 3 sibling variants → multi-input `Verify` comparison → `Delivery` + `retitle` + `timeline.md` overlay → `blob prune` dehydration + transparent auto-pull replay → HTTP `Viewer` multi-delivery merge + zero-write snapshot).
- [x] Assert all quantitative & safety invariants: authored YAML stays compact (no per-file input fingerprints), generated Store & Delivery paths stay safely under Win32 `MAX_PATH` / Excel limits, `0` redundant ZIPs inside `store/`, compute `depth <= 3` (`Verify` adds `0`), `Source` Hardlink `+R` dedup holds across Cases, Windows Relative Symlink / Junction fallback + `repair-links` real-directory refusal pass platform conformance, and real `workdirs/` projects (such as `workdirs/kangping/`) are never touched.

## Answer

`tests/12-ppu-walkthrough.test.ts` drives the CLI and loopback HTTP Viewer using isolated temporary roots and config. The sealed recipe computes hourly PPU from turbine observations and a power curve, applies the loss policies, and renders HTML and PNG from the resulting series. The smoke suite verifies the transmitted ZIP's real bytes and ledger digest, preserves identity through Closure Copy and Retitle, and confirms that Viewer reads mirror-backed Source bytes without changing the Project, CAS, or mirror.

Acceptance bounds: at most 86 / 167 authored Recipe lines for `dingyuan` / `kangping`, one Package ID per Input Slot, all Store and Delivery paths below 218 characters, zero Store ZIPs, Build depth 2 / 3, and no extra Verify hop. Windows checks the DOS read-only attribute, relative Symlink when supported, forced Junction fallback, and repair after a Project move. Repair's real-directory refusal is asserted on every platform.

`bun test tests/12-ppu-walkthrough.test.ts` passed all 3 tests on Windows. No live RustFS tests or real Project directories were used.
