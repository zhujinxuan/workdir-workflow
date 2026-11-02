/**
 * Notify the index service that a workdir changed. Fire-and-forget:
 * never throws, never blocks the mutation — service down loses liveness, not state.
 *
 * Known wart (pre-existing; containment chosen over redesign in ticket 03): callers
 * pass the plain dir basename as `workdirId`, but the scanner suffixes `-<rootName>`
 * onto dir names that collide across roots — a suffixed card's touch events land
 * under the unsuffixed id. Fixed only if id hygiene gets its own ticket.
 */
export async function touch(
  port: number,
  workdirId: string,
  kind: string,
  detail?: { step?: string; detail?: string },
): Promise<void> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 300);
    await fetch(`http://127.0.0.1:${port}/api/workdirs/${encodeURIComponent(workdirId)}/touch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, ...detail }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
  } catch {
    // service down — acceptable by design
  }
}
