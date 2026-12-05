# 01 — Audit Windows link primitives and read-only Store mechanics

**Type:** research
**Status:** resolved
**Blocked by:** none
**Labels:** wayfinder:research, ready-for-agent
**Map:** [Workdir package workflow v5 decision map](../map.md)
**Baseline:** [workflow-baseline.md](../workflow-baseline.md) — read first.

AFK evidence ticket: agent-runnable, no human input required. Set `Status: claimed` before starting work.

Environment constraint: do NOT switch git branches or modify tracked repo files; write findings strictly under `../research/`.

## Question

How do Windows NTFS link mechanisms and read-only filesystem protections behave in practice for `<project>/deliveries/` linking into `../<case>/store/<pkg_id>`?

## What to establish

Run primary-source checks (empirical scratch tests in a temporary directory and Bun/Node runtime API checks, cleaning up temp artifacts afterwards) and cite observed behavior:

1. **Privilege & creation requirements** on this Windows environment for:
   - Directory Junctions (`mklink /J` / `fs.symlinkSync(..., "junction")`)
   - Directory & file Symbolic Links (`mklink /D`, `mklink` / `fs.symlinkSync`)
   - File Hardlinks (`mklink /H` / `fs.linkSync`)
2. **Explorer, CLI, Python/pandas/openpyxl, and archiving behavior**:
   - How Windows Explorer, PowerShell (`Get-ChildItem`), `Compress-Archive` / 7z / zip, and WeChat file-picker treat Junctions vs. Symlinks vs. Hardlinks.
3. **Portability when moving folders or across drives**:
   - What happens to Junctions (which store absolute target paths) vs. relative Symlinks when `<project>/` is renamed, moved to another folder, or moved to another drive (`C:` ↔ `F:`), and how cleanly links can be detected as stale and regenerated from a portable relative path in `dispatch.yaml`.
4. **Immutability / read-only protection on Windows**:
   - Practical behavior of NTFS read-only attributes / ACLs on sealed `store/<pkg_id>/` directories (including whether `rm -rf`, Python scripts, or Junction creation interact unexpectedly with read-only flags).

## Scope and constraints

- Record observed commands, exit codes, and platform behavior; no design decisions here (link policy decisions belong to ticket 06).
- Findings file: `../research/windows-links-and-store-primitives.md`.
- On resolution, append the summary under `## Answer`, set `Status: resolved`, and append a one-line gist + link to `../map.md`.

## Answer

Empirical host audit (`IsAdmin=False`, `AllowDevelopmentWithoutDevLicense=1`, `C:` NTFS only) and Microsoft Learn primary-doc verification are recorded in [windows-links-and-store-primitives.md](../research/windows-links-and-store-primitives.md). Key established facts:

1. **Privilege & creation:** All four primitives (`mklink /J`, `mklink /D`, `mklink`, `mklink /H` and Node `v26.4.0` / Bun `1.3.14` equivalents) succeed non-elevated with Developer Mode ON; without Developer Mode, Junctions and Hardlinks still work non-elevated while Symlinks require `SeCreateSymbolicLinkPrivilege`. Junctions normalize targets to `\??\<drive>:\...` (and Bun `1.3.14` mis-resolves relative `"junction"` targets when `linkPath` is a bare filename), whereas relative Symlinks store `..\...` verbatim (`SYMLINK_FLAG_RELATIVE=1`).
2. **CLI, Python & Archiving:** PowerShell `Get-ChildItem -Recurse` skips Junctions and Dir Symlinks unless `-FollowSymlink` is passed; `Remove-Item <link> -Recurse -Force`, `cmd /c rmdir`, and `fs.unlinkSync` remove only the link without touching target files. Python (`open`, `pandas`, `openpyxl`) reads cleanly through all four link types (`os.path.isjunction` vs `os.path.islink`). `Compress-Archive` and default `7z a` dereference all four link types into full contents; `7z a -snl` stores Junctions/Symlinks as link stubs while still archiving Hardlinks as regular files; Python `zipfile` (`os.walk` default `followlinks=False`) follows Junctions while skipping Dir Symlinks.
3. **Portability & stale links:** Renaming an enclosing `<project>` directory or aliasing via `subst` breaks Junctions (`ENOENT` on old absolute path), while relative Symlinks and same-volume Hardlinks survive (`CreateHardLinkW` fails across distinct NTFS volumes with `ERROR_NOT_SAME_DEVICE`). Stale Junctions/Symlinks are reliably detected via `fs.lstatSync` (`true`) + `fs.existsSync` (`false`) / `fs.readlinkSync`, whereas PowerShell `Test-Path` returns `True` for broken links.
4. **Immutability / read-only:** `attrib +R` and `fs.chmodSync(dir, 0o555|0o444)` do not block creating/deleting files inside NTFS directories (`+R` only blocks writes on files, and files remain unlinkable). `icacls <dir> /inheritance:r /grant:r "<user>:(OI)(CI)(RX)"` blocks writes/modifies/deletes inside non-empty sealed directories, allows Junctions and Symlinks to point at them, blocks `mklink /H` (`Access is denied.`), and leaves top-level `Rename-Item` or `rd` on an empty `(RX)` dir open if the parent directory grants `FILE_DELETE_CHILD`.
