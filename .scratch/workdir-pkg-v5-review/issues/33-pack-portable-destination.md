# Publish archives on filesystems without hardlinks without clobbering existing files.

Type: bug
Status: resolved

Review base: `0e9832f52e`.

Acceptance: Prove the behavior at the applicable public CLI, HTTP, UI-state, or temporary filesystem seam.

## Evidence

Pack publishes complete bytes with native same-volume exclusive rename where supported; it no longer needs hardlinks on Windows. On a platform without an exclusive rename primitive, hardlink publication is safe or Pack refuses without exposing partial contents. The Delivery CLI regressions disable hardlinks and check publication and no clobber when a destination appears concurrently. No real FAT/exFAT filesystem was needed or accessed.
