# Multi-project Viewer

## CLI and scope

- `bun-wpkg view [--port <port>]` prints the index URL at `/`. Discover active v5 Projects that are non-hidden direct directories of `defaultRoot`; recognize deliveries-only, registry-only, and Projects with active Cases. Exclude frozen trees and directory links from the scan. A missing or empty root yields an empty index. Refresh rescans; no watcher.
- `bun-wpkg project view [project] [--port <port>]` retains name, path, and cwd inference. Print `/p/<project>/`. If the selected directory is discoverable in `defaultRoot`, share that index; otherwise expose only the selected Project, even if its name collides with one in `defaultRoot`. Refuse a frozen selection. Recheck Project membership when serving a scoped route.
- Both commands run in the foreground, bind only `127.0.0.1`, print rather than open the URL, and preserve the JSON `{url}` envelope. Omit `--port` for an ephemeral port. A requested port is 1–65535 and must bind exactly or report failure; no auto-reuse, fallback, or discovery state.

## Routes and UI

- `/` shows the sorted Project index (including an empty state); `/api/projects` provides its names. `/p/<project>/` shows the existing Project Viewer with an All Projects link and project select. Selecting another Project navigates to its home without carrying selection state. Project names are exact directory names, encoded as single URL segments.
- Timeline, Star-Map, artifact metadata/worker previews and OS handoffs use `/api/p/<project>/…` only. `/assets/` and the basemap interface remain shared. Unknown or frozen Projects cannot dispatch a scoped request. Existing path confinement and handoff restrictions still apply.
- Sealed output bytes use `/p/<project>/artifacts/<pkg_id>/<case>/<store-dir>/<relative-output>`. The Case and Store segments identify the exact copy; the full identity and output membership must match its Manifest. Internal metadata can supply this canonical raw URL to the browser. Keep scoped raw access for other supported files. No change to Package contents or mirror recovery.
- HTML served on the sealed output route keeps its sandbox and existing offline restrictions; add only an image source confined to its exact Project and Package copy prefix. Relative file URLs (including nested `assets/…`) work without re-embedding images. Do not permit cross-Package/project or remote image requests or allow scripted network requests. The raw-query HTML route retains its original offline policy.

## Acceptance

Verify through the CLI and HTTP interfaces with an isolated config and workdirs, and open the UI in a browser. Use multiple active Projects (including colliding paths), a frozen tree, and a sealed HTML report with an external relative image. Exercise both entry points, refresh, switching, project scope, and the exact fixed port. Do not touch production or frozen trees.
