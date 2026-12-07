# 04 — Verify Viewer port precedence and Dispatch interaction

Type: task
Status: resolved
Blocked by: 01, 02, 03

Use isolated CLI/HTTP fixtures for stable-port precedence and real browser interaction for the new Dispatch hit area and Collapse behavior. Do not target production workdirs.

Verification: two focused CLI port tests, 17 Viewer state tests, and TypeScript typecheck passed. Chromium exercised the verified local dotenv port, badge-only hover, pointer transfer, Collapse, re-entry, and keyboard pin/Escape behavior.
