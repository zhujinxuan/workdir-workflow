# Windows NTFS Link Primitives & Read-Only Store Mechanics — Empirical Audit

- **Ticket:** [01-windows-links-and-store-primitives.md](../issues/01-windows-links-and-store-primitives.md)
- **Baseline:** [workflow-baseline.md](../workflow-baseline.md)
- **Scope:** Factual evidence only (host observations + Microsoft primary documentation). Link policy and layout decisions belong to ticket 06.

---

## Host Environment

Observed on this host during testing (2026-12-03, all empirical tests executed in isolated `$env:TEMP\workdir-v5-link-audit-*` directories and cleaned up afterwards):

- **PowerShell:** Windows PowerShell `5.1.26100.9818`
- **Elevation:** `IsAdmin=False` (`[Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()`)
- **Developer Mode:** `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock\AllowDevelopmentWithoutDevLicense = 0x1`
- **Mounted volumes:** Only `C:` (`NTFS`, `DriveType = 3`)
- **Runtimes & tools:**
  - `bun`: `1.3.14`
  - `node`: `v26.4.0`
  - System `python`: `3.15.1`
  - `uv`: `0.7.22` (`jz-toolshed` venv: `Python 3.13.5`, `pandas 3.0.1`, `openpyxl 3.1.5`)
  - `7z`: `7-Zip 26.01 (x64)`

---

## 1. Privilege, Creation, and Inspection Semantics

### Microsoft Primary Documentation

- **Directory Junctions (`IO_REPARSE_TAG_MOUNT_POINT`, `0xA0000003`)**: Do **not** require `SeCreateSymbolicLinkPrivilege` or Developer Mode; they target local volume directories only (cannot target UNC paths) and store a resolved local volume path in `MountPointReparseBuffer` ([Hard Links and Junctions](https://learn.microsoft.com/en-us/windows/win32/fileio/hard-links-and-junctions), [Reparse Points](https://learn.microsoft.com/en-us/windows/win32/fileio/reparse-points)).
- **Symbolic Links (`IO_REPARSE_TAG_SYMLINK`, `0xA000000C`)**: Created via `CreateSymbolicLinkW` ([CreateSymbolicLinkW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createsymboliclinkw)) or `mklink` / `mklink /D` ([mklink](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/mklink)).
  - With **Developer Mode OFF**, creating symbolic links requires `SeCreateSymbolicLinkPrivilege` (by default granted only to `Administrators` and active only in elevated processes) ([Create symbolic links](https://learn.microsoft.com/en-us/windows/security/threat-protection/security-policy-settings/create-symbolic-links)).
  - With **Developer Mode ON** (`AllowDevelopmentWithoutDevLicense = 1`), unprivileged processes can create symbolic links when passing `SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE` (`0x2`) to `CreateSymbolicLinkW` ([CreateSymbolicLinkW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createsymboliclinkw)).
  - Relative symlinks are stored with relative path strings (`SYMLINK_FLAG_RELATIVE = 0x1`) and are restricted to a single volume ([Creating Symbolic Links](https://learn.microsoft.com/en-us/windows/win32/fileio/creating-symbolic-links)). Windows enforces a limit of 63 reparse points in a single path evaluation, and `CreateSymbolicLinkW` does not verify target existence at creation time.
- **Hard Links**: Created via `CreateHardLinkW` ([CreateHardLinkW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createhardlinkw)) or `mklink /H`. Work only for **files** (not directories) on the **same NTFS volume**; cross-volume attempts fail with `ERROR_NOT_SAME_DEVICE` (`17` / `0x11`). Do not require admin privileges or Developer Mode, provided the caller has appropriate access to the target file.

### Observed on This Host (`IsAdmin=False`, `AllowDevelopmentWithoutDevLicense=1`)

All four link types succeeded non-elevated across `cmd /c mklink`, `node v26.4.0`, and `bun 1.3.14` (`exit=0` / no thrown error):

| Link mechanism | Creation command / API | Exit / Result | Stored target (`fsutil reparsepoint query` / `Get-Item`) | `fs.lstatSync` (Node & Bun) | `fs.readlinkSync` / `fs.realpathSync` |
|---|---|---|---|---|---|
| Directory Junction (abs) | `cmd /c mklink /J junc_cmd_abs <abs>`<br>`fs.symlinkSync(abs, link, "junction")` (Node, Bun) | `exit=0` / `OK` | Reparse tag `0xa0000003` (`Mount Point`), `\??\C:\...\targets\dir_a` | `isSymbolicLink()=true`, `isDirectory()=false`, `isFile()=false`, `nlink=1` | `readlinkSync` = `<abs>\targets\dir_a`; `realpathSync` = `<abs>\targets\dir_a` |
| Directory Junction (rel) | `cmd /c mklink /J junc_cmd_rel ..\targets\dir_a`<br>Node `fs.symlinkSync("..\\targets\\dir_a", "junc_node_rel", "junction")` | `exit=0` / `OK` | Normalized to **absolute** `\??\C:\...\targets\dir_a` | `isSymbolicLink()=true`, `isDirectory()=false` | `readlinkSync` = `<abs>\targets\dir_a` (absolute, NOT relative) |
| Directory Junction (rel, Bun quirk) | Bun `1.3.14` inside `links\`: `fs.symlinkSync("..\\targets\\dir_a", "junc_bun_rel", "junction")` | `OK` (created **broken** link) | `\??\C:\...\links\targets\dir_a` | `isSymbolicLink()=true` | `readlinkSync` = `...\links\targets\dir_a`; `realpathSync` = `ERR:ENOENT` |
| Directory Junction (rel, Bun multi-seg) | Bun `1.3.14` from `$root`: `fs.symlinkSync("..\\targets\\dir_a", "a\\b\\links\\j_from_root", "junction")` | `OK` (valid) | `C:\...\a\b\targets\dir_a` | `isSymbolicLink()=true` | Resolves to `...\a\b\targets\dir_a` |
| Directory Symlink (abs & rel) | `cmd /c mklink /D` / `fs.symlinkSync(target, link, "dir")` (Node, Bun) | `exit=0` / `OK` | Reparse tag `0xa000000c` (`Symbolic Link`); rel stores `..\targets\dir_a` with flags `0x00000001` | `isSymbolicLink()=true`, `isDirectory()=false`, `nlink=1` | `readlinkSync` = `..\targets\dir_a` (rel) or `<abs>` (abs); `realpathSync` = `<abs>\targets\dir_a` |
| File Symlink (abs & rel) | `cmd /c mklink` / `fs.symlinkSync(target, link, "file")` (Node, Bun) | `exit=0` / `OK` | Reparse tag `0xa000000c` (`Symbolic Link`); rel stores `..\targets\file_a.txt` with flags `0x00000001` | `isSymbolicLink()=true`, `isDirectory()=false`, `isFile()=false`, `nlink=1` | `readlinkSync` = `..\targets\file_a.txt` (rel); `realpathSync` = `<abs>\targets\file_a.txt` |
| File Hardlink | `cmd /c mklink /H` / `fs.linkSync(target, link)` (Node, Bun) | `exit=0` / `OK` | Not a reparse point; `Attributes = Archive`; `fsutil hardlink list` shows all paths sharing the MFT record | `isSymbolicLink()=false`, `isFile()=true`, `nlink=4`, same `ino` across target + hardlinks | `readlinkSync` = `ERR:EINVAL`; `realpathSync` = link's own path |

Key inspection observations:
- `fsutil reparsepoint query <path>` and `fsutil hardlink list <path>` both succeeded (`exit=0`) without Administrator privileges.
- PowerShell `Get-Item -Force | Select-Object Name, LinkType, Target, Attributes` reported:
  - Junction: `LinkType = Junction`, `Attributes = Directory, ReparsePoint`, `Target = {<abs>}`
  - Dir Symlink: `LinkType = SymbolicLink`, `Attributes = Directory, ReparsePoint`, `Target = {..\targets\dir_a}` (or abs)
  - File Symlink: `LinkType = SymbolicLink`, `Attributes = Archive, ReparsePoint`, `Target = {..\targets\file_a.txt}` (or abs)
  - File Hardlink: `LinkType = HardLink`, `Attributes = Archive`, `Target = {<all sibling hardlink paths>}`
- Note on Bun `1.3.14` relative Junction creation: passing a bare filename `linkPath` (`"junc_bun_rel"`) with a relative `target` (`"..\\targets\\dir_a"`) resolved to `<cwd>\links\targets\dir_a` (broken), whereas Node `v26.4.0` and `cmd /c mklink /J` resolved it to `<cwd>\..\targets\dir_a` (valid). Passing an absolute `target` when creating a Junction avoids this discrepancy across runtimes.

---

## 2. Explorer, CLI, Python/pandas/openpyxl, and Archiving Behavior

### Microsoft Primary Documentation (Explorer & Common File Dialogs)

- **Win32 filesystem APIs & Explorer traversal:** By default, `CreateFile` transparently follows both `IO_REPARSE_TAG_MOUNT_POINT` and `IO_REPARSE_TAG_SYMLINK` reparse points unless `FILE_FLAG_OPEN_REPARSE_POINT` is passed; `FindFirstFile`/`FindNextFile` enumerate them with `FILE_ATTRIBUTE_REPARSE_POINT`, and `DeleteFile`/`RemoveDirectory` act on the link object itself without deleting the target ([Symbolic Link Effects on File Systems Functions](https://learn.microsoft.com/en-us/windows/win32/fileio/symbolic-link-effects-on-file-systems-functions), [Reparse Points](https://learn.microsoft.com/en-us/windows/win32/fileio/reparse-points)).
- **Common File Picker (`IFileOpenDialog`, e.g., WeChat / Win32 apps):** `FOS_NODEREFERENCELINKS` (`0x100000`) in `FILEOPENDIALOGOPTIONS` applies specifically to `.lnk` Shell shortcuts ("Shortcuts should not be treated as their target items") ([_FILEOPENDIALOGOPTIONS](https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/ne-shobjidl_core-_fileopendialogoptions)). Because NTFS Junctions, Symlinks, and Hardlinks operate below the Shell at the filesystem/reparse-point/MFT layer, standard Win32 file-open dialogs read through them transparently via `CreateFile` (without `FILE_FLAG_OPEN_REPARSE_POINT`) as ordinary directories or files.
- **Hardlinks:** Indistinguishable from regular directory entries at open/read time because each hardlink points directly to the same NTFS file data and security descriptor ([Hard Links and Junctions](https://learn.microsoft.com/en-us/windows/win32/fileio/hard-links-and-junctions)).

### Observed on This Host

#### PowerShell (`5.1.26100.9818`)
- **`Get-ChildItem`** (non-recursive): Lists Junction (`Junction`), Dir Symlink (`SymbolicLink`), File Symlink (`SymbolicLink`, `Length = 0`), and File Hardlink (`HardLink`, `Length = 31` / `4872`).
- **`Get-ChildItem -Recurse`** (default): Does **not** descend into either `junc_dir` or `sdir_rel` (prints the link entries themselves and skips their children).
- **`Get-ChildItem -Recurse -FollowSymlink`**: Descends into `junc_dir` (listing `book.xlsx`, `data.csv`), and printed `WARNING: Skip already-visited directory ...\stage\sdir_rel` because `sdir_rel` pointed to the same target directory as `junc_dir` (cycle/duplicate target guard).
- **`Remove-Item`** (tested on disposable target dirs containing `keep.txt`):
  - `Remove-Item <junction>` and `Remove-Item <dir_symlink>` **without `-Recurse`** (even with `-Confirm:$false`): attempts an interactive confirmation prompt ("has children and the Recurse parameter was not specified"), failing in `-NonInteractive` mode with `PSInvalidOperationException: Windows PowerShell is in NonInteractive mode. Read and Prompt functionality is not available.`
  - `Remove-Item <junction> -Recurse -Force` and `Remove-Item <dir_symlink> -Recurse -Force`: deleted **only the link** (`linkGone=True`) and preserved target `keep.txt` (`targetKeepSurvives=True`).
  - `cmd /c rmdir <junction>` and Node `fs.rmSync(<junction>, {recursive: true, force: true})`: deleted **only the link**, target `keep.txt` survived.
  - `Remove-Item <file_symlink>` and `Remove-Item <hardlink>`: deleted only the link; target file survived with intact content.

#### Python (`3.15.1` system & `3.13.5` `jz-toolshed` with `pandas 3.0.1`, `openpyxl 3.1.5`)

| Link type | `os.path.exists` | `os.path.islink` | `os.path.isjunction` | `Path.is_symlink` | `Path.is_junction` | `os.readlink` | `Path.resolve()` | `open()`, `pd.read_csv()`, `pd.read_excel()`, `openpyxl.load_workbook()` |
|---|---|---|---|---|---|---|---|---|
| Junction (`junc_dir`) | `True` | `False` | `True` | `False` | `True` | `\\?\C:\...\targets\dir_a` | `C:\...\targets\dir_a` | All succeeded (`data.csv` shape `(2, 2)`; `book.xlsx` shape `(2, 2)`) |
| Dir Symlink (`sdir_rel`) | `True` | `True` | `False` | `True` | `False` | `..\targets\dir_a` | `C:\...\targets\dir_a` | All succeeded |
| File Symlink (`sfile_rel.*`) | `True` | `True` | `False` | `True` | `False` | `..\targets\dir_a\data.csv` | `C:\...\targets\dir_a\data.csv` | All succeeded |
| File Hardlink (`hard_file.*`) | `True` | `False` | `False` | `False` | `False` | `OSError` | `C:\...\stage\hard_file.csv` | All succeeded |

#### Archiving (`Compress-Archive`, `7z`, Python `zipfile`)

Tested on a staging directory containing `junc_dir` (Junction), `sdir_rel` (Dir Symlink), `sfile_rel.csv` / `sfile_rel.xlsx` (File Symlinks), `hard_file.csv` / `hard_file.xlsx` (File Hardlinks), and `real.txt` (`25` bytes):

| Archiver | Exit | `junc_dir` (Junction) | `sdir_rel` (Dir Symlink) | `sfile_rel.*` (File Symlinks) | `hard_file.*` (File Hardlinks) |
|---|---|---|---|---|---|
| `Compress-Archive` | `0` | Dereferenced (`junc_dir\book.xlsx` `4872` B, `junc_dir\data.csv` `31` B) | Dereferenced (`sdir_rel\book.xlsx` `4872` B, `sdir_rel\data.csv` `31` B) | Dereferenced (`31` B / `4872` B) | Dereferenced (`31` B / `4872` B) |
| `7z a` (default, `.7z` and `.zip`) | `0` | Dereferenced (`Attributes = D`, children stored at full size) | Dereferenced (`Attributes = D`, children stored at full size) | Dereferenced (`Attributes = A`, `31` B / `4872` B) | Dereferenced (`Attributes = A`, `31` B / `4872` B) |
| `7z a -snl` (`.7z` and `.zip`) | `0` | Stored as 0-byte link stub (`Attributes = DL`, children omitted) | Stored as 0-byte link stub (`Attributes = DL`, children omitted) | Stored as symlink stub (`Attributes = AL`, `Size = 120` / `124` B) | Dereferenced (`Attributes = A`, `31` B / `4872` B) |
| Python `zipfile` (`os.walk`, default `followlinks=False`) | `0` | **Followed** (`junc_dir/book.xlsx`, `junc_dir/data.csv` archived at full size; because `os.path.islink` is `False` for junctions) | **Skipped** (`sdir_rel` not traversed) | Dereferenced (`31` B / `4872` B) | Dereferenced (`31` B / `4872` B) |
| Python `zipfile` (`os.walk(..., followlinks=True)`) | `0` | Followed (full size) | Followed (`sdir_rel/book.xlsx`, `sdir_rel/data.csv` at full size) | Dereferenced (`31` B / `4872` B) | Dereferenced (`31` B / `4872` B) |

---

## 3. Portability When Moving Folders or Across Drives & Stale-Link Detection

### Microsoft Primary Documentation

- **Junctions:** Store an absolute local volume target path (`\??\<drive>:\...`); moving the enclosing parent directory or moving to another drive leaves the stored absolute path pointing to the old path/drive ([Hard Links and Junctions](https://learn.microsoft.com/en-us/windows/win32/fileio/hard-links-and-junctions)).
- **Relative Symlinks:** Store relative specifiers resolved from the link's location; if a symlink and its target are copied/moved together preserving relative layout (including to another volume with tools that preserve symlinks), relative links remain valid, whereas changing relative depth or cross-volume target mismatches break resolution ([Creating Symbolic Links](https://learn.microsoft.com/en-us/windows/win32/fileio/creating-symbolic-links)).
- **Hardlinks:** Cannot cross distinct NTFS volumes (`CreateHardLinkW` fails with `ERROR_NOT_SAME_DEVICE`) ([CreateHardLinkW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createhardlinkw)). Within the same volume, moving either link or target keeps the MFT reference intact.

### Observed on This Host

Simulated `<project>\<case>\store\pkg_abc123\report.csv` and `<project>\deliveries\d1\` with four links (`pkg_junc`, `pkg_dir_rel`, `report_sym_rel.csv`, `report_hard.csv`):

1. **Renaming/moving `<project>` (`projA` -> `projB` on `C:` via `Move-Item`):**
   - `pkg_junc` (Junction): **BROKE** — `readlinkSync` still returned `...\projA\2026-12-03-case1\store\pkg_abc123`; `fs.existsSync` = `false`, `fs.statSync` / `fs.realpathSync` / `fs.readFileSync` = `ERR:ENOENT`.
   - `pkg_dir_rel` (Dir Symlink rel): **SURVIVED** — `readlinkSync` = `..\..\2026-12-03-case1\store\pkg_abc123`, `realpathSync` = `...\projB\...\pkg_abc123`, read succeeded.
   - `report_sym_rel.csv` (File Symlink rel): **SURVIVED** — `realpathSync` = `...\projB\...\report.csv`, read succeeded.
   - `report_hard.csv` (File Hardlink): **SURVIVED** — PowerShell `Get-Item` `Target` updated dynamically to `...\projB\...\report.csv`; read succeeded.
2. **Drive-letter aliasing via `subst Z: <root>\projB` (and `subst Z: /D` cleanup):**
   - `Z:\deliveries\d1\pkg_dir_rel` and `Z:\deliveries\d1\report_sym_rel.csv` resolved cleanly to `Z:\2026-12-03-case1\store\pkg_abc123[\report.csv]`.
   - `Z:\deliveries\d1\pkg_junc` remained broken (`ENOENT`, still pointing to `C:\...\projA\...`).
   - Creating a hardlink across `C:` and `Z:` (`mklink /H Z:\...\cross_hard.csv C:\...\report.csv`) **succeeded** (`exit=0`) because `subst` is a DOS path alias on the same `C:` NTFS volume, not a separate physical/logical NTFS volume (only `C:` is mounted on this host; separate volumes such as `C:` vs `F:` could not be empirically tested here and follow `ERROR_NOT_SAME_DEVICE` per Microsoft docs).
3. **Stale-link detection (after moving `pkg_abc123` -> `pkg_abc123_moved`):**
   - **Node/Bun:** `fs.lstatSync(p)` **succeeded** (`isSymbolicLink() = true`); `fs.existsSync(p)` returned `false`; `fs.statSync(p)` and `fs.realpathSync(p)` threw `ENOENT`; `fs.readlinkSync(p)` still returned the stored target string.
   - **Python (`3.15.1` / `3.13.5`):** For a dangling symlink, `os.path.exists(p)` = `False` and `Path(p).exists()` = `False`, while `os.path.lexists(p)` = `True` and `os.path.islink(p)` = `True`.
   - **PowerShell (`5.1`):** `Test-Path $lp` returned **`True`** on dangling Junctions and Symlinks (it checks link entry existence, not target resolution). `Get-Item -Force` still returned `LinkType` and `Target`.
4. **Unlink & recreate from stored relative path:**
   - Both Node (`v26.4.0`) and Bun (`1.3.14`) `fs.unlinkSync(lp)` cleanly removed broken/live Junctions, Dir Symlinks, and File Symlinks (`OK`) without affecting target directories, and `fs.symlinkSync(...)` recreated valid links immediately.

---

## 4. Immutability / Read-Only Protection on Windows

### Microsoft Primary Documentation

- **`FILE_ATTRIBUTE_READONLY` (`0x1`)**: Prevents opening a **file** for write or normal deletion, but Windows/NTFS **ignores** `FILE_ATTRIBUTE_READONLY` on **directories** for access control (it is used by Explorer to trigger `desktop.ini` processing rather than to block file creation/deletion inside the folder) ([File Attribute Constants](https://learn.microsoft.com/en-us/windows/win32/fileio/file-attribute-constants)).
- **`icacls`**: Manages NTFS Discretionary Access Control Lists (DACLs) with inheritance flags `(OI)` Object Inherit and `(CI)` Container Inherit, e.g., `/inheritance:r /grant:r <user>:(OI)(CI)(RX)` and `/reset` ([icacls](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/icacls)).

### Observed on This Host

#### `attrib +R` and `fs.chmodSync`

- **Directory `attrib +R ro_dir`** (`Attributes = ReadOnly, Directory`):
  - Creating `ro_dir\created_inside.txt`: **SUCCEEDED** (`exists=True`).
  - Deleting `ro_dir\inside.txt`: **SUCCEEDED** (`gone=True`).
- **`fs.chmodSync(dir, 0o555)` (Node) and `fs.chmodSync(dir, 0o444)` (Bun)**:
  - Both set `Attributes = ReadOnly, Directory`.
  - Writing new files inside the `chmod`-ed directory **SUCCEEDED** in both Node and Bun.
- **File `attrib +R ro_file.txt`** (`Attributes = ReadOnly, Archive`):
  - Node `fs.writeFileSync`: **ERR `EPERM`**.
  - Python `open(..., "w")`: **ERR `PermissionError`**.
  - Writing via a hardlink (`ro_hard.txt`) whose target has `+R`: **ERR `EPERM`** (`ro_hard.txt` also reports `ReadOnly, Archive`).
  - Node `fs.unlinkSync(ro_file.txt)`: **SUCCEEDED** (deleted the `+R` file).
  - PowerShell `Remove-Item` (without `-Force`): **ERR `IOException: You do not have sufficient access rights to perform this operation.`**; `Remove-Item -Force`: **SUCCEEDED** (`gone=True`).

#### NTFS ACLs (`icacls "$pkgSealed" /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)(RX)"`)

Observed `icacls` output on `pkg_sealed` (non-empty directory containing `artifact.csv` and `sub\nested.txt`):
```text
icacls seal exit=0
...\store\pkg_sealed JZASUS\zhu_j:(OI)(CI)(RX)
                     jzasus\CodexSandboxUsers:(OI)(CI)(RX)
```

- **Read access:** Node `fs.readFileSync`, Bun `fs.readFileSync`, and Python `open()` all **SUCCEEDED**.
- **Write / modify / delete inside `pkg_sealed`:**
  - Create `new.txt` (`fs.writeFileSync`): **ERR `EPERM`**.
  - Modify `artifact.csv` (`fs.writeFileSync` / Python `open(..., "w")`): **ERR `EPERM`** / **`PermissionError`**.
  - Delete `artifact.csv` (`fs.unlinkSync` / PowerShell `Remove-Item -Force`): **ERR `EPERM`** / **`ArgumentException`**.
  - Delete non-empty `pkg_sealed`:
    - PowerShell `Remove-Item -Recurse -Force`: **ERR `ArgumentException: Access to the path is denied.`** (`pkg_sealed` and `artifact.csv` survived).
    - Node `fs.rmSync(..., {recursive: true, force: true})`: **ERR `EPERM`** (`pkg_sealed` and `artifact.csv` survived).
    - `cmd /c rd /s /q`: printed `...\f.txt - Access is denied.` (returned `exit=0`, `exists=True`, sealed dir survived).
  - **Edge case — EMPTY `(RX)` directory:** `cmd /c rd` on an **empty** `(RX)` directory **SUCCEEDED** (`exit=0`, `exists=False`) because the parent directory still granted `FILE_DELETE_CHILD`.
  - **Edge case — Renaming top-level `pkg_sealed`:** PowerShell `Rename-Item` on `pkg_sealed` **SUCCEEDED** (`pkg_sealed` -> `pkg_sealed_renamed`) under `(OI)(CI)(RX)` alone when the parent `store\` directory retained normal user write/delete-child permissions.
- **Creating links pointing TO ACL-locked `(RX)` targets:**
  - `mklink /J` (Junction to `pkg_sealed`): **SUCCEEDED (`exit=0`)**. Reading `link_junc\artifact.csv` succeeded; writing `link_junc\bypass.txt` failed (`ERR EPERM`).
  - `mklink /D` (Dir Symlink to `pkg_sealed`): **SUCCEEDED (`exit=0`)**.
  - `mklink` (File Symlink to `pkg_sealed\artifact.csv`): **SUCCEEDED (`exit=0`)**.
  - `mklink /H` (File Hardlink to `pkg_sealed\artifact.csv`): **FAILED (`exit=1`, `Access is denied.`)** — `CreateHardLinkW` requires write-attribute/link-modification permission on the target file.
- **Clean unseal & removal:** Running `icacls "$pkgSealed" /grant "${env:USERNAME}:(OI)(CI)F" /T /C /Q` followed by `icacls "$pkgSealed" /reset /T /C /Q` cleanly restored inherited permissions and allowed `rd /s /q` to delete the directory (`exit=0`).
