# The live frontend retires; the CLI and filesystem are the only interface

---
Status: accepted (2026-11-02, axis-workflow v4 decision record `.scratch/workdir-axis-v2` ticket 07 Q4, implemented as ticket 12; supersedes ADR-0001's service/touch liveness mechanism)
---

The unused live frontend added a second mutation path and an operational service dependency without contributing to the delivery-first model. It is retired completely: browser assets/routes (`src/web/`, `vendor/`), deliverable feeds, SSE/event routes, touch ingestion, file-serving and reveal/open (teleport) actions, server metadata mutations, the `workdir-index` bin / `serve` entry (`src/server/serve.ts`), the SQLite event reader with its ~90-day pruning (`src/server/events.ts`), the obsolete `port` configuration, and the CLI's fire-and-forget touch notifications (`src/core/touch.ts` and every call site).

One authoritative mutation path remains: the `workdir` CLI over the filesystem. Every management, doctor and delivery operation works with no listening service; mutations hold the soft workdir lock (ADR-0007) instead of posting notifications.

## Retained seams (not deleted with the server)

Reusable filesystem behavior moved out of server-named modules so a future generated-HTML overview can reuse filesystem facts without reviving live routes:

- **Scanning / project identification** → `src/core/scanner.ts` (`scanRoots`, `projectFor`), behavioral tests kept in `tests/scanner.test.ts`.
- **Derivation / output classification** → `src/core/derive.ts` (`deriveWorkdir`, `classifyOutput`, `assignBatches` + `BATCH_GAP_MS`); server-era derivation tests preserved as `tests/derive.test.ts` and `tests/batches.test.ts`, exercised against the retained module's public behavior.
- Workdir activity now derives from recorded step dates alone; the event-based liveness input is gone with the event store.

## Archived event history

`data/events.db` is left byte-untouched as archived liveness/activity history. Its pruning and runtime reads stopped with the server; no maintained runtime reader exists, and nothing imports events into v4 provenance, freshness or readiness. Events never become authoritative workflow evidence.

> **Supersession — checkout retention only:** The maintainer's checkout no longer contains `data/events.db`; the file remains in earlier Git revisions. The original retirement decision stands: the archived activity is neither authoritative workflow evidence nor a runtime dependency.

## Evidence limits — a deliberately breaking cutover

Absence of external consumers is not provable and was not proven. External clients, bookmarks, other machines and uninspected startup mechanisms remain **unknown**; this retirement must not be described as proven consumer-free. Only actually discovered running instances and startup entries were addressed: at cutover nothing listened on the configured port (12721) and no Startup-folder, Run-key or shell-profile entry referenced the server, so nothing had to be stopped or disabled — and no claim is made about undiscovered mechanisms elsewhere. Any consumer relying on the old HTTP surface breaks by design.

## Consequences

- `workdir.config.json` and `ConfigSchema` lose the `port` field; existing configs carrying it simply stop using it.
- The package has no daemon, no SSE feed and no HTTP surface; `bun test` and normal operation never open a socket.
- Obsolete server/web/touch tests are removed with their surface rather than re-pinned; retirement tests assert CLI-only management works with no listening service.
- No replacement live frontend or generated-HTML implementation is introduced (out of scope by spec); the retained seams are the only forward path.
