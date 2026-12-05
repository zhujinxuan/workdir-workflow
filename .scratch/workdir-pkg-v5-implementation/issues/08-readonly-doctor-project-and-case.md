# 08: Strictly read-only `wpkg project doctor` and `wpkg case doctor`

**Type:** feature
**What to build:** Implement strictly read-only integrity, link, depth, and orphan-Draft diagnostics across Project and Case scopes (`wpkg project doctor` and `wpkg case doctor`), sharing one Zod-typed structured finding model and never mutating disk.

**Blocked by:** 03 — `Source Blob Cache` mirrors and `wpkg blob` CLI; 05 — `Run Witness`, `Purity Assumption`, and `Self-Check`; 06 — Cross-Case `Closure Copy`, seeding, auto-pull, `diff`, & `trace`; 07 — Project `Delivery Zone`, `Project Registry`, `retitle`, & `repair-links`

**Status:** ready-for-agent
**Spec:** [spec.md](../../workdir-pkg-v5/spec.md)
**Glossary:** [glossary.md](../../workdir-pkg-v5/glossary.md)

- [ ] Define `zod` `.strict()` schema for structured `Doctor` findings and `--json` reports with exit `0` for healthy/advisory-only states and exit `1` for integrity/link blockers.
- [ ] Implement Check #1 (Store & closure integrity): verify internal `identity` → `hashes` → `pkg_id` consistency, on-disk `spec.yaml` / `config/` / `scripts/` / `out/` / `check.py` SHA-256 parity, leftover `store/.staging-*` detection, and accurate classification of `Dehydrated Source` files as `dehydrated (pullable)` (healthy/informational when `manifest.json` is intact, never flagged as tampering).
- [ ] Implement Check #2 (`Delivery Zone` & `Current Slot` link health): verify `deliveries/*/deliverable/`, `verification/*/`, and `registry/current/*/out/` existence, target reachability, and target `manifest.json` `pkg_id` parity; verify existing `outbound/` archive `bundle_sha256`s and classify deleted `outbound/` files cleanly as `pruned` (non-blocking).
- [ ] Implement Check #3 (`depth > 4` soft advisories) and Check #4 (orphaned active `drafts/` reminders), plus clean skipping of frozen v1–v4 `workdir-dag.yaml` directories inside mixed Projects (`doctor` at v1–v4 dir root still hard-refuses with Exit 2).
- [ ] Verify via CLI tests with before/after directory-tree byte & timestamp snapshots proving zero disk writes across healthy, tampered, pruned-outbound, dehydrated-source, broken-link, and leftover-staging fixtures.
