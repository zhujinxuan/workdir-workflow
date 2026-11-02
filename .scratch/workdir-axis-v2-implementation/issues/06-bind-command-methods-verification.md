# 06: Bind command methods and verification evidence

**What to build:** Command-produced publications carry complete producer provenance and contract-required verification that doctor can validate through immutable evidence chains.

**Blocked by:** 05 — Publish and select immutable manual result revisions

**Status:** ready-for-agent

- [ ] Command method descriptors bind VCS commit/tree and hashed dirty overlays/deletions or canonical non-VCS code files, plus ordered argv and applicable runtime/platform/dependency-lock environment.
- [ ] Revision-bound contracts declare required check IDs, and applicable checks run against staged publication bytes before registration.
- [ ] Immutable per-check records bind revision ID, producer manifest hash, outcome, verifier method and evidence-file hashes; root registrations bind every verification record by path, length and SHA-256.
- [ ] Verification and evidence are excluded from revision identity while doctor detects missing, changed or unexpected records and payloads.
- [ ] Missing required evidence is unknown, failed checks are verification blockers, and later working-source/tool/environment changes do not retroactively invalidate intact historical evidence.
- [ ] End-to-end tests cover clean and dirty VCS methods, non-VCS code, passing/failing/missing checks, evidence tampering and stable revision identity.
