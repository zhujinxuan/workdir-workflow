# 07: Project `Delivery Zone`, `Outbound Bundle` packing, `Project Registry`, `<pkg_ref>` sugar, `retitle`, and safe `repair-links`

**Type:** feature
**What to build:** Deliver the human-facing Project layer (`deliveries/` and `registry/`), dereferenced `Outbound Bundle` exports, Windows Relative Symlink / Junction link management with safe `repair-links`, global `<pkg_ref>` syntax (`delivery:`, `current:`), unified project-wide `retitle`, and strict `timeline.md` + `Current Slot` support (retiring `registry/assets/`).

**Blocked by:** 04 — Single-shot `Draft`, `Hosted`/`Scripted` Runner (`V5_CONTEXT`), terminal `Verify`, and atomic `Seal`

**Status:** resolved
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [x] Define `zod` `.strict()` schemas for `delivery.yaml` (`schema: "workdir-delivery/v5"`, optional `title`, immutable `build`, appendable `verifications[]`, append-only `dispatches[]`) and `slot.yaml` (`schema: "workdir-current-slot/v5"`, `slot`, `pkg_id`, `pkg_relpath`, `note`, `updated_at`, optional single-hop `previous_pkg_id`), retiring `<project>/registry/assets/` completely.
- [x] Implement `wpkg project deliver`, `deliver attach-verify`, and `dispatch` creating `<project>/deliveries/YYYY-MM-DD-<slug>/` (`<= 40` chars), materializing `deliverable/` and `verification/<name>/` as Relative Directory Symlinks with automatic absolute-target Directory Junction fallback on `EPERM`, without gating deliveries on `Verify`.
- [x] Implement `wpkg project deliver pack` exporting dereferenced real-byte archives to `outbound/<delivery-name>-<pkg8>[+verify].{zip|7z}` (`deliverable/` only by default; `--include-verify` explicit) and recording `bundle_file` + `bundle_sha256` on the `Dispatch Record`.
- [x] Implement `wpkg project slot set|list` under `<project>/registry/current/<slot>/` pointing atomically to one authoritative `Build` or official `Source` `Package`, and implement strict read-only parsing of user-dictated `registry/timeline.md` (`## YYYY-MM-DD — <title>` / `## YYYY-MM — <title>` headings + `../deliveries/<folder>` cross-links).
- [x] Wire `<pkg_ref>` sugar (`delivery:<folder>`, `current:<slot>`) across all package-accepting CLI commands, implement project-wide `wpkg project retitle <pkg_ref | delivery:<folder>> "<title>"` (syncing unhashed `README.md` H1 across all Case copies of `pkg_id` in the Project, or updating `delivery.yaml` `title:`), and implement `wpkg project repair-links` (verifying `pkg_id` parity and hard-refusing to overwrite real files or directories).
- [x] Verify via CLI tests: 1-to-N dispatches append cleanly; dereferenced outbound ZIP contains real bytes rather than link stubs; `repair-links` restores missing/stale links after project directory moves and refuses real directories; `retitle` updates cross-Case copies without changing `pkg_id`.

## Comments

Resolved on `feat/workdir-pkg-v5` (commit `2baf59f`, merged). `bunx tsc --noEmit` exit 0; `bun test` 36 pass, 0 fail.
