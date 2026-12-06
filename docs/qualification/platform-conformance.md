# Platform conformance qualification — workdir axis workflow v4

> **Frozen v4 qualification record.** Tests named below belong to the `v4-frozen` git snapshot, not the v5 runtime. For current verification see the [v5 PPU and platform conformance evidence](../../.scratch/workdir-pkg-v5-implementation/issues/12-ppu-walkthrough-smoke-and-windows-conformance.md).

Ticket: workdir axis-v2 #11 (complete orphan recovery and platform qualification).
This record covers the final v4-only runtime (ticket 13) — the qualified target
below is the platform the delivered runtime ships on. Spec: `.scratch/workdir-axis-v2/spec.md` §6 (mutation, staging and recovery protocol) and the
testing decisions on primitive-conformance runs. Research evidence:
`.scratch/workdir-axis-v2/research/windows-locking-primitives.md`.

## What is being claimed (and only this)

A target listed as **qualified** below has demonstrated, by running
`tests/conformance.test.ts` on that platform/runtime/filesystem, that:

1. **One-winner exclusive creation.** Eight simultaneous processes contending
   through the protocol's exclusive-create primitive (private staging file +
   same-directory hard link; and the `'wx'` / `O_EXCL` / `CREATE_NEW` flag
   form) produce exactly one winner and seven `EEXIST` losers — never zero,
   never two. The lock path never becomes visible without its complete
   diagnostic content.
2. **Failure-atomic root replacement.** Root metadata is replaced by writing
   the complete new document to a private temp name and one same-directory
   rename. Process death before the rename leaves the old root complete;
   death after the rename leaves the new root complete. A completed rename
   swaps the whole content atomically (verified byte-for-byte on a 256 KiB
   payload) — no torn intermediate state is observable.
3. **Failure-atomic final-path installation.** An artifact tree staged
   privately and installed by one rename is observable only as absent or
   complete — the registry-last visibility contract rests on this.
4. **Safe stale-lock quarantine.** Quarantine is one same-directory rename:
   evidence bytes are preserved verbatim, the lock path is freed atomically,
   quarantine names are never reused or overwritten, and the acquisition path
   quarantines only conclusively dead owners (never a live or merely
   expired-lease owner).

Nothing else is claimed. In particular, a qualified target does **not**
demonstrate multi-host exclusion, does **not** make any within-boot pid-reuse
guarantee on Windows (a reused pid reads as `alive` — the safe direction,
documented in the research file §2/§3), and does **not** extend to
network/shared filesystems.

## Qualification matrix

| Target | OS / runtime / filesystem | Status | Evidence |
| --- | --- | --- | --- |
| Windows workstation | Windows 10.0.26300, x64, bun 1.3.14, NTFS (local volume under the OS temp dir) | **QUALIFIED — PASS** (2026-11-03) | `bun test tests/conformance.test.ts`: 10 pass / 0 fail. Suite-recorded environment line: `conformance-environment: {"platform":"win32","arch":"x64","runtime":"bun 1.3.14","filesystem":"local volume under the OS temp directory"}` |
| macOS | any supported release | **NOT QUALIFIED** — no crash-consistency claim | Suite is portable; run `bun test tests/conformance.test.ts` on the target and record the line above here. Until then the protocol is unproven there. |
| Linux | ext4 / xfs / btrfs (local) | **NOT QUALIFIED** — no crash-consistency claim | Same procedure. |
| Network / shared filesystems (NFS, SMB, FUSE, cloud drives) | any | **UNSUPPORTED** — separate evidence required | Spec §6: unsupported unless separately validated for equivalent guarantees. Exclusive creation over such mounts is documented as unreliable (Node `fs` flags: "The exclusive flag might not work with network file systems"); renames may be non-atomic simulations. |

## Rules enforced by this record

- **No claim without a passing run.** A platform not listed as qualified, or
  one where the suite FAILED, makes no crash-consistency claim — the CLI must
  not be represented as crash-safe there until the suite passes and this file
  records it.
- **A failed run disqualifies.** If a re-run fails after a target was
  qualified, update this file immediately: the target reverts to
  not-qualified until the failure is understood and the suite passes again.
- **Per-target, not per-OS.** Filesystem behavior differs per volume and
  mount; a qualification covers the recorded OS/runtime/filesystem tuple on
  the recorded date, not "Windows" or "Linux" in general.
- **Upgrading evidence.** The research file marks Win32 `CREATE_NEW`
  atomicity as `[I]` (inferred from documented create-or-fail semantics) and
  no portable Node/Bun file-locking API as `[D]` absence. Qualified-status
  here converts the `[I]` into measured runtime behavior for the recorded
  tuple only.

## Reproducing

```bash
bun install
bun test tests/conformance.test.ts
```

Paste the `conformance-environment:` output line and the pass/fail summary
into the matrix above, dated. Protocol-level behavior (orphan resume/discard,
interruption outcomes) is exercised end-to-end by `bun test
tests/v4-recovery.test.ts` on the same seam.
