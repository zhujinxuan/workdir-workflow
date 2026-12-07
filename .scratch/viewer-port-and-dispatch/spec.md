# Stable Viewer port and Dispatch bubble

## 01 — Port

Both Viewer entry points resolve the port in this order: `--port`, `WPKG_VIEWER_PORT` from their command environment, `WPKG_VIEWER_PORT` from `.env` beside the resolved `wpkg.config.json` (or selected `--config`/`WPKG_CONFIG` filename), then an ephemeral port. Resolve that file independently of cwd and do not import its other values into the command environment. Only a missing dotenv file/key permits fallback; malformed selected port values fail as usage errors. Ports are decimal integers 1–65535. A requested port binds exactly on `127.0.0.1` or fails. Install a Git-ignored local `.env` with `WPKG_VIEWER_PORT=4321`, verified bindable at setup. There is no reservation across Viewer sessions.

## 02–03 — Dispatch bubble

Only non-touch pointer entry on the small Dispatch button opens a hover bubble. Hovering the Delivery title, status, or rest of the card must still highlight the linked lineage as before, but must not open the bubble. Preserve touch and keyboard button activation. Place the bubble by its trigger and keep it open on transfer from the button into the bubble; after leaving both, an unpinned bubble expires.

Provide a visible, focusable Collapse control in the bubble. Dismiss instantly even when pinned, cancel pending expiry, and do not reopen from stationary pointer or programmatic focus restoration. Leaving and entering the Dispatch button again permits another hover open; clicking or keyboard-activating the button still opens/pins. Preserve Escape, selection, filtering, jump, and unrelated card behavior.

## Acceptance

Exercise CLI precedence and configured binding on isolated configurations without modifying global environment or workdirs. In Chromium, verify whole-card hover does not open, the small badge opens, the pointer can enter the bubble, Collapse dismisses it, and re-entry allows reopening. Verify keyboard activation and restoration, and retain existing popover state and CLI contract coverage.
