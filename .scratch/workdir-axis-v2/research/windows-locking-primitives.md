# Windows / local-filesystem locking primitives — primary-source findings

Ticket: workdir axis-v2 decision map #06 (workdir-workflow `.scratch`). Scope: facts only — no design decision, no code changes.
Retrieved: 2026-11-02. All quotes taken from the cited pages on that date.

**Claim labels**
- **[D]** documented behavior/guarantee stated at the cited source.
- **[I]** inference drawn from cited documentation (reasoning shown).
- **[U]** unverified runtime behavior — not documented, not tested here (runtime verification was out of scope for this ticket).

---

## 1. Windows documented behavior (Win32 / local NTFS)

### 1.1 Sharing modes (`CreateFile`)
- **[D]** `dwShareMode = 0`: "the file or device cannot be shared and cannot be opened again until the handle to the file or device is closed."
- **[D]** A conflicting open fails with `ERROR_SHARING_VIOLATION`: "You cannot request a sharing mode that conflicts with the access mode that is specified in an existing request that has an open handle. **CreateFile** would fail and the GetLastError function would return **ERROR_SHARING_VIOLATION**."
- **[D]** Sharing state is per-handle and persistent: "The sharing options for each open handle remain in effect until that handle is closed, regardless of process context."
- **[D]** `FILE_SHARE_DELETE` note: "Delete access allows both delete and rename operations." (i.e., rename is gated by delete sharing, like delete).
- Source: <https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilea>

### 1.2 Exclusive creation (`CREATE_NEW` / `O_EXCL`)
- **[D]** `CREATE_NEW` (value 1): "Creates a new file, only if it does not already exist. If the specified file exists, the function fails and the last-error code is set to **ERROR_FILE_EXISTS** (80)." — <https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilea>
- **[D]** POSIX requirement (what `wx` maps to on POSIX): "If O_CREAT and O_EXCL are set, *open*() shall fail if the file exists. The check for the existence of the file and the creation of the file if it does not exist shall be atomic with respect to other threads executing *open*() naming the same filename in the same directory with O_EXCL and O_CREAT set." — <https://pubs.opengroup.org/onlinepubs/9799919799/functions/open.html>
- **[D]** On Windows, Node translates the flags: "On Windows, flags are translated to their equivalent ones where applicable, e.g. `O_WRONLY` to `FILE_GENERIC_WRITE`, or `O_EXCL|O_CREAT` to `CREATE_NEW`, as accepted by `CreateFileW`." — <https://nodejs.org/api/fs.html#file-system-flags>
- **[I]** The Linux man page for `open(2)` explicitly frames lockfile creation via `O_EXCL` as "atomic file locking" (with an NFS caveat). — <https://man7.org/linux/man-pages/man2/open.2.html>
- **Limit:** the Win32 `CreateFile` page states `CREATE_NEW`'s exists→fail contract but never uses the word "atomic"; the POSIX atomicity sentence is a POSIX requirement, not a Win32-documented one. Treating `CREATE_NEW` as race-free exclusive creation on Windows is [I] (single documented create-or-fail operation per call), not a quoted guarantee.

### 1.3 Byte-range locks (`LockFileEx`)
- **[D]** `LOCKFILE_EXCLUSIVE_LOCK` requests an exclusive lock; `LOCKFILE_FAIL_IMMEDIATELY` returns immediately instead of waiting. "Locking a portion of a file for exclusive access denies all other processes both read and write access to the specified region of the file."
- **[D]** Locks are per-handle, not per-process: "If the locking process opens the file a second time, it cannot access the specified region through this second handle until it unlocks the region."
- **[D]** Crash auto-release, with a timing caveat: "If a process terminates with a portion of a file locked or closes a file that has outstanding locks, the locks are unlocked by the operating system. However, the time it takes for the operating system to unlock these locks depends upon available system resources. Therefore, it is recommended that your process explicitly unlock all files it has locked when it terminates."
- **[D]** Mapped views bypass locks: "Locking a region of a file does not prevent reading or writing from a mapped file view."
- Source: <https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-lockfileex>

### 1.4 Handle cleanup on process termination
- **[D]** "Terminating a process has the following results: … All kernel objects are closed." and "open handles to kernel objects are closed automatically when a process terminates."
- Source: <https://learn.microsoft.com/en-us/windows/win32/procthread/terminating-a-process>
- **[I]** Combined with 1.3: an OS-held file lock is released when the owner process dies, without any owner-side cleanup code — recovery is tied to the *event* of process death / handle close, not to wall-clock time. Release is documented as eventual, not instantaneous (see caveat above).

### 1.5 Open-file rename/delete constraints
- **[D]** `DeleteFile` "fails if an application attempts to delete a file that has other handles open for normal I/O or as a memory-mapped file (**FILE_SHARE_DELETE** must have been specified when other handles were opened)."
- **[D]** Windows deletion is deferred: "The **DeleteFile** function marks a file for deletion on close. Therefore, the file deletion does not occur until the last handle to the file is closed. Subsequent calls to [CreateFile] to open the file fail with **ERROR_ACCESS_DENIED**." (POSIX-style delete that unlinks while handles remain open is documented as an alternative.)
- Source: <https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-deletefilea>
- **[D]** Rename access is share-gated like delete (1.1, `FILE_SHARE_DELETE` note). — <https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilea>
- **Limit / [U]:** the `MoveFileEx` page does not document the failure mode when the source or destination file is held open with incompatible share modes; which exact error code Windows returns for renaming an open file is not doc-verified here.

### 1.6 `MoveFileEx` / `ReplaceFile` atomicity limitations
- **[D]** `MOVEFILE_COPY_ALLOWED` (cross-volume): "the function simulates the move by using the [CopyFile] and [DeleteFile] functions. If the file is successfully copied to a different volume and the original file is unable to be deleted, the function succeeds leaving the source file intact." — a documented non-atomic, non-all-or-nothing outcome.
- **[D]** `MOVEFILE_REPLACE_EXISTING`: "If a file named *lpNewFileName* exists, the function replaces its contents … provided that security requirements regarding access control lists (ACLs) are met."
- **[D]** Cross-volume move does not carry the security descriptor: "If a file is moved across volumes, **MoveFileEx** does not move the security descriptor with the file."
- **[D] (absence)** The `MoveFileEx` page documents no atomicity guarantee of any kind.
- Source: <https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexa>
- **[D]** `ReplaceFile` is explicitly a composition: "An application can call **ReplaceFile** instead of calling separate functions to save the data to a new file, rename the original file using a temporary name, rename the new file to have the same name as the original file, and delete the original file."
- **[D]** Documented partial-failure end states: `ERROR_UNABLE_TO_MOVE_REPLACEMENT` (replacement could not be renamed; with backup both keep original names, without backup the replaced file is gone), `ERROR_UNABLE_TO_MOVE_REPLACEMENT_2` (replacement exists under its own name but inherited streams/attributes; replaced file still exists renamed), `ERROR_UNABLE_TO_REMOVE_REPLACED` (both keep original names).
- **[D]** "The backup file, replaced file, and replacement file must all reside on the same volume."
- Source: <https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilea>
- **[I]** Both APIs document multi-step behavior and intermediate failure states; neither documents an atomic-swap guarantee. "Rename-over is not atomic on Windows per docs" is an absence claim about the documentation, backed by the documented partial-failure states.

---

## 2. Node.js and Bun API surface (do not assume parity)

### 2.1 Node.js (`node:fs`)
- **[D]** Exclusive creation is documented: `'wx'`: "Like `'w'` but fails if the path exists." Also `'ax'`, `'wx+'`, `'ax+'`. "The exclusive flag `'x'` (`O_EXCL` flag in [open(2)]) causes the operation to return an error if the path already exists. … The exclusive flag might not work with network file systems." — <https://nodejs.org/api/fs.html#file-system-flags>
- **[D]** Windows flag translation `O_EXCL|O_CREAT` → `CREATE_NEW` (see 1.2). — same URL
- **[D] (absence)** The documented `node:fs` API surface contains no file-locking API (no `flock`/`lockf`/`LockFileEx` equivalent; the flags list and method list have nothing of the kind).
- **[D]** Feature request for `fs.lock()`/`fd.lock()` (nodejs/node#54446, 2024-08-19) was closed by core maintainer bnoordhuis: "Long story short: not going to happen because irredeemably unsafe and irreparably broken. Read through the linked issues for more details and discussion." (duplicates #49256 and #122). — <https://github.com/nodejs/node/issues/54446>
- **Limit:** no portable OS-level file lock exists in Node's documented API; third-party npm libraries (e.g. `proper-lockfile`) are not official and out of scope here.

### 2.2 Bun
- **[D]** The documented `Bun.file()` / `Bun.write()` reference has no exclusive-create or lock option: `write(destination, input)` takes only destination and data; `BunFile`/`FileSink` interfaces contain no lock/exclusive members. — <https://bun.com/docs/runtime/file-io>
- **[D]** Bun's docs route everything else through its `node:fs` implementation: "For operations they don't cover, such as `mkdir` or `readdir`, use Bun's nearly complete implementation of the [`node:fs`] module." — same URL
- **[D]** `node:fs` compatibility status: "🟢 Fully implemented. 98% of Node.js's test suite passes." — <https://bun.com/docs/runtime/nodejs-compat>
- **[I]** Exclusive creation via `node:fs` `open(..., 'wx')` is therefore available in Bun through its documented compatibility layer; but Bun does not separately document per-flag semantics or Windows flag translation — that behavior is [I] (inherits the reimplemented `node:fs`), not Bun-documented.
- **[D]** No lock/mutex API exists in the documented runtime API; the open enhancement request oven-sh/bun#24822 "Native Mutex/Lock Support in Bun" (created 2025-11-18, still open, last update 2025-11-20) states: "Currently, Bun lacks built-in primitives for synchronization and mutual exclusion." — <https://github.com/oven-sh/bun/issues/24822>
- **Limit:** **neither runtime documents a portable OS file-locking API.** Atomically-exclusive file creation (`'wx'` / `CREATE_NEW`) is the only mutual-exclusion primitive both document.

---

## 3. Lease expiry, timed takeover, fencing

### 3.1 Microsoft's official lease semantics (Azure Blob lease)
- **[D]** "The `Lease Blob` operation creates and manages a lock on a blob for write and delete operations. The lock duration can be 15 to 60 seconds, or can be infinite."
- **[D]** Time-based expiry with renewal: a `renew` resets "the lease duration clock"; a renew is accepted after expiry only "as long as the blob hasn't been modified or leased again since the expiration of that lease."
- **[D]** Server-side per-write validity check: "While the lease is active, you must include the lease ID with any request to write to the blob … If the lease ID isn't included, these operations fail on a leased blob, with `412 – Precondition failed`." Writes listed include Put Blob, Delete Blob, Put Block, Put Block List, Put Page, Append Block, etc.
- **[D]** Any authorized request can `break` a lease (with an optional break period of 0–60 s); no lease ID required for `break`.
- Source: <https://learn.microsoft.com/en-us/rest/api/storageservices/lease-blob>
- **[I]** Azure's design = time-based lease **plus a mandatory validity check on every write** (lease-ID match, enforced by the service). The docs never call this a "fencing token," and lease IDs are GUIDs, not documented-monotonic counters — the check validates *current* ownership at write time rather than ordering.

### 3.2 Google Chubby (Burrows, OSDI 2006) — authoritative distributed-lock paper
- **[D]** "a process holding a lock *L* may issue a request *R*, but then fail. Another process may acquire *L* and perform some action before *R* arrives at its destination. If *R* later arrives, it may be acted on without the protection of *L*, and potentially on inconsistent data."
- **[D]** Chubby's remedy: a *sequencer* ("the name of the lock, the mode … and the lock generation number") that the client passes to servers and "the recipient server is expected to test whether the sequencer is still valid … if not, it should reject the request."
- **[D]** For servers that cannot check sequencers: the *lock-delay* — "if a lock becomes free because the holder has failed or become inaccessible, the lock server will prevent other clients from claiming the lock for a period called the *lock-delay* … up to some bound, currently one minute … While imperfect, the lock-delay protects unmodified servers and clients from everyday problems caused by message delays and restarts."
- Source: <https://static.googleusercontent.com/media/research.google.com/en/us/archive/chubby-osdi06.pdf> (also <https://research.google/pubs/the-chubby-lock-service-for-loosely-coupled-distributed-systems/>)

### 3.3 Why a paused owner defeats pure time-based takeover (Kleppmann analysis)
- **[D]** Scenario: "the client that acquired the lock is paused for an extended period of time while holding the lock – for example because the garbage collector (GC) kicked in. The lock has a timeout (i.e. it is a lease) … However, if the GC pause lasts longer than the lease expiry period, and the client doesn't realise that it has expired, it may go ahead and make some unsafe change." (HBase/HDFS cited as a real instance.)
- **[D]** A pre-write expiry check does not fix it: "GC can pause a running thread at *any point*, including the point that is maximally inconvenient for you (between the last check and the write operation)." Other pause causes listed: page faults, disk/network stalls, scheduler starvation, SIGSTOP; delayed write requests in the network have the same effect.
- **[D]** The fix: "you need to include a *fencing token* with every write request … a number that increases … every time a client acquires the lock … the storage server remembers that it has already processed a write with a higher token number, and so it rejects the request" — and "this requires the storage server to take an active role in checking tokens."
- Source: <https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html>
- **Note:** Kleppmann's article is third-party expert analysis (author of *Designing Data-Intensive Applications*), not vendor documentation; Chubby §2.4 is the primary published source for the same problem/sequencer mechanism.

### 3.4 Local single host: process-liveness recovery vs. pure time-based takeover
- **[D]** On Windows, byte-range lock release is tied to **process termination or handle close** (LockFileEx doc, §1.3), and handles close automatically at process termination (§1.4). Recovery of a dead owner is an *event*, not a timer.
- **[D]** But release after termination is documented as not necessarily immediate ("depends upon available system resources", §1.3) — so even OS-lock recovery has a documented delay window.
- **[I]** A lease file whose ownership is decided purely by expiry time keeps the distributed failure mode on a single host: the taker cannot distinguish "owner dead" from "owner paused but alive"; a paused owner that resumes after takeover is not stopped by anything, because nothing validates ownership at each access. The cited prescriptions for correctness-critical exclusion are per-access validity checks (fencing tokens / Chubby sequencers / Azure's lease-ID-per-write check). Chubby's lock-delay is the documented vendor-side mitigation when per-access checks are impossible — and it is explicitly labeled "imperfect."
- **[D] (absence)** No Microsoft, Node.js, or Bun documentation describes a lease/fencing mechanism for local NTFS files; those concepts appear only in the distributed-systems sources above.

---

## 4. Explicit limits / non-claims

1. **No portable OS file locking in Node or Bun** — documented absence (§2); the Node position is a maintainer refusal, and Bun's is an open feature request. Any "portable flock" claim would be unsupported.
2. **No documented atomic rename/replace guarantee on Windows** — `MoveFileEx` documents a copy+delete simulation path that can "succeed" leaving the source intact, and `ReplaceFile` documents three distinct partial-failure end states; neither page states atomicity (§1.6). Same-volume rename atomicity is *not documented* either way.
3. **`CREATE_NEW`/`'wx'` atomicity** — POSIX requires check+create to be atomic ([D]); the Win32 `CREATE_NEW` exists→fail contract is documented, but the Win32 docs don't use the word "atomic" (§1.2 limit).
4. **OS-lock crash release is eventual, not instantaneous** — documented caveat in `LockFileEx` (§1.3); equally, a *paused* (not terminated) owner releases nothing (documented release conditions are termination and close only).
5. **No safe pure-lease takeover** is claimed anywhere in this file: the authoritative sources (Chubby, Azure, Kleppmann) all pair lease expiry with a per-access ownership/validity check, and Chubby calls its check-free mitigation "imperfect" (§3).
6. **Runtime verification was not performed** (ticket scope is documentation research). Nothing above reflects measured Windows/Node/Bun behavior; items marked [U] or [I] must be tested before being relied upon in the design decision.

---

## Sources

| # | Source | URL |
|---|--------|-----|
| 1 | Microsoft — `CreateFileA` (sharing modes, `ERROR_SHARING_VIOLATION`, `CREATE_NEW`, `FILE_SHARE_DELETE`, `FILE_FLAG_DELETE_ON_CLOSE`) | https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilea |
| 2 | Microsoft — `LockFileEx` (exclusive/shared, auto-release on termination, timing caveat, mapped-view bypass) | https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-lockfileex |
| 3 | Microsoft — `DeleteFileA` (open-handle failure, delete-on-close marking, `ERROR_ACCESS_DENIED` for later opens) | https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-deletefilea |
| 4 | Microsoft — Terminating a Process (kernel objects / handles closed automatically) | https://learn.microsoft.com/en-us/windows/win32/procthread/terminating-a-process |
| 5 | Microsoft — `MoveFileExA` (`MOVEFILE_COPY_ALLOWED`, `MOVEFILE_REPLACE_EXISTING`, cross-volume caveats) | https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexa |
| 6 | Microsoft — `ReplaceFileA` (multi-step replace, partial-failure error codes, same-volume requirement) | https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilea |
| 7 | Node.js — `node:fs` "File system flags" (`'wx'`, `O_EXCL`→`CREATE_NEW` on Windows, NFS caveat) | https://nodejs.org/api/fs.html#file-system-flags |
| 8 | Node.js — issue #54446 "Open a file/folder with exclusive lock" (maintainer refusal, duplicates #49256/#122) | https://github.com/nodejs/node/issues/54446 |
| 9 | Bun — File I/O docs (`Bun.file`/`Bun.write`/`FileSink` reference; no lock or exclusive options) | https://bun.com/docs/runtime/file-io |
| 10 | Bun — Node.js Compatibility (`node:fs` fully implemented) | https://bun.com/docs/runtime/nodejs-compat |
| 11 | Bun — issue #24822 "Native Mutex/Lock Support in Bun" (open enhancement; states absence) | https://github.com/oven-sh/bun/issues/24822 |
| 12 | POSIX.1-2024 — `open()` (`O_CREAT`+`O_EXCL` atomicity requirement) | https://pubs.opengroup.org/onlinepubs/9799919799/functions/open.html |
| 13 | Linux man-pages — `open(2)` (`O_EXCL`, lockfile guidance, NFS caveat) | https://man7.org/linux/man-pages/man2/open.2.html |
| 14 | Burrows, "The Chubby lock service…", OSDI 2006 (advisory locks, sequencers, lock-delay) | https://static.googleusercontent.com/media/research.google.com/en/us/archive/chubby-osdi06.pdf |
| 15 | Microsoft — Azure Storage `Lease Blob` REST API (15–60 s/infinite duration, lease-ID-per-write, 412, break) | https://learn.microsoft.com/en-us/rest/api/storageservices/lease-blob |
| 16 | Kleppmann, "How to do distributed locking" (2016) — pause scenarios, fencing tokens (third-party analysis) | https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html |
