# 01 — Configure a stable default Viewer port

Type: task
Status: resolved

Both entry points use the flag, command environment, config-adjacent `.env`, then ephemeral-port precedence. The local `.env` sets `WPKG_VIEWER_PORT=4321`; an isolated Project Viewer bound that port via dotenv without a port flag. Both focused CLI port tests passed.
