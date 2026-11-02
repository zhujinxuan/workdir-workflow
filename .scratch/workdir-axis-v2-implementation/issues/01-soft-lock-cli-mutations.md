# 01: Soft-lock existing CLI mutations

**What to build:** Existing workdir mutations become safe under concurrent CLI use through a soft lease-aware lock file, short revalidated commits, bounded waiting and crash recovery.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Every structural/root mutation acquires one fixed exclusive-create lock file containing operation, process and lease diagnostics, waits at most twenty seconds, then re-reads and revalidates the latest root before an atomic commit.
- [ ] Long computation stays outside the lock; normal release occurs in a finally path only when the operation UUID matches, and lease renewal never permits timed takeover.
- [ ] Independent concurrent synthetic mutations preserve every committed change and allocate IDs without collisions without rerunning the historical incident.
- [ ] Lock timeout returns the structured not-committed result and exit `3`; stale preconditions abort rather than overwrite newer state.
- [ ] Conclusively dead or rebooted owners recover through atomic quarantine, live owners remain exclusive, and unknown ownership requires explicit `workdir recover`.
- [ ] Public CLI tests assert exit codes, JSON and filesystem effects for acquisition, release, contention, expiry and recovery.
