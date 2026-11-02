# One writer per workdir: the soft lease-aware lock

---
Status: accepted (2026-11-03, axis-workflow v4 decision record `.scratch/workdir-axis-v2` §6, implemented as tickets 01/11)
---

Every v4 mutation holds a fixed `workdir.lock` sidecar at the workdir root, acquired by **atomic exclusive creation** (`wx`/`O_EXCL`/`CREATE_NEW`) — never an OS-held file lock. The file's diagnostic content names the operation UUID, CLI pid, process-start identity, hostname, machine/boot identity, creation time and lease expiry. A crashed writer therefore leaves evidence, not a mystery.

- **Bounded waiting.** The initial lease is twenty seconds (a live owner renews before expiry when necessary); acquisition waits at most twenty seconds, then returns the structured non-commit (`not committed — workdir busy`, exit 3) without writing anything.
- **Revalidate under the lock.** Computation, copying and verification happen outside it. The critical section only re-reads the latest root, revalidates or rebases the operation (dependency-sensitive stale preconditions abort rather than overwrite newer state), allocates IDs, installs any final-path artifact and atomically replaces the authoritative metadata. Concurrent commits therefore compose — one completion can never discard another's registration.
- **Registry-last visibility.** Publication, integration and delivery install the complete artifact at its final same-filesystem path *before* registering it, so consumers never observe a registered partial bundle; interruption before installation leaves a private orphan, between installation and registration an invisible one.
- **Quarantine and recovery, not takeover.** Lease expiry never authorizes theft. Quarantine (a same-directory rename preserving the original bytes) happens automatically only for conclusively dead or rebooted owners. Unknown, incomplete or cross-host ownership requires explicit `workdir recover`; subagent network loss is not process death and never unlocks anything. `recover orphans/resume/discard` handles unregistered artifacts explicitly — no age-based cleanup.

There is deliberately **no daemon, coordination database, scheduler, network lock service or retry layer** — only exclusive-create files, diagnostic metadata, hashes, same-filesystem installation and atomic root replacement. Normal release happens in a `finally` path only when the operation UUID still matches, so one invocation cannot free another's lock.

## Consequences

- Crash-consistency claims are per-platform evidence, not assumptions: only targets that pass `tests/conformance.test.ts` are qualified (see `docs/qualification/platform-conformance.md`). Windows 10.0.26300 x64 / bun 1.3.14 / NTFS is QUALIFIED — PASS (2026-11-03); macOS and Linux are not yet qualified; network/shared filesystems are unsupported without separate evidence.
- A busy workdir costs latency (≤20s), never correctness: every non-commit is a structured exit-3 document stating nothing was written.
- Two CLI copies on one machine coordinate through the filesystem alone; there is nothing to deploy, start or monitor.
