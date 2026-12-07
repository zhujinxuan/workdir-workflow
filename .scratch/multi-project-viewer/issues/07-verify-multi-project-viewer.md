# 07 — Verify CLI, HTTP, and browser behavior

Type: task
Status: resolved
Blocked by: 03, 04, 05, 06

Move existing Viewer contracts to scoped routes and exercise discovery, route isolation, and invocation compatibility in isolated fixtures. Open the built Viewer in a browser and verify navigation and external relative image behavior. See ../spec.md.

Verification: TypeScript typecheck and 33 focused tests passed. Chromium exercised the index, Project switcher, refresh discovery, and the actual HTML iframe. The packaged relative PNG decoded; cross-Project and remote images did not. The isolated browser service and fixture were removed.
