# 01 — Confirm the multi-project Viewer contract

Type: grilling
Status: resolved

Confirm how one loopback Viewer serves multiple active v5 Projects, with `/` as the index, `/p/<project>/` for project pages and scoped artifact paths, an optional fixed port, and the existing `wpkg project view [project]` entry point retained. Settle the contract before publishing the implementation spec and tickets. Frozen trees remain untouched.

## Answer

Each invocation starts one foreground loopback Viewer. An explicit port must bind or fail; the default is ephemeral. Refresh discovers new Projects. Project pages link to the index and offer a project switcher that opens the target's home. A legacy selection outside the scan is browsable in isolation. Both commands print URLs without launching a browser. Browser acceptance covers same-Package relative images without removing the HTML sandbox.
