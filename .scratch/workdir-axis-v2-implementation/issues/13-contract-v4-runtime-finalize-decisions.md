# 13: Contract to the v4-only runtime and finalize decisions

**What to build:** The maintained runtime operates only on v4 while late archives remain explicitly convertible, and all documentation and architectural records match the delivered workflow.

**Blocked by:** 11 — Complete orphan recovery and platform qualification; 12 — Retire the live frontend and touch surface

**Status:** ready-for-agent

- [ ] Steady-state parsing, mutation and CLI operation contain no legacy reader/writer fallback, dual-read, conversion-on-read, v3 output or superseded migration entry points.
- [ ] The standalone legacy/v2/v3→v4 converter and its fixtures/tests remain functional, and old writers refuse v4 with an upgrade instruction.
- [ ] Obsolete code, comments, aliases and tests are removed without deleting conversion journals or historical artifacts.
- [ ] Documentation and ADRs capture axis/delivery semantics, soft-lock coordination, filesystem source-of-truth, conversion and live-service retirement without retaining contradictory active guidance.
- [ ] The complete public scenario matrix passes: follow update, consumer pin, missing integration, outdated final file, late review, concurrent writers, all-main conversion and independent side axis.
- [ ] Crash/orphan, conversion-interruption, review-lock, JSON/exit and per-platform conformance scenarios pass on every qualified target.
- [ ] A final CLI/filesystem smoke run demonstrates the complete create→publish→review→integrate→deliver path with no server and no legacy runtime path.
