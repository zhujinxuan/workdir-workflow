/**
 * Shared CLI contract (spec §8): every v4 command reports human output by
 * default, one stable JSON document under `--json`, and the shared exit codes.
 *
 *   0  committed / successful read
 *   1  doctor / managed-gate blocker (gate refusal exits 1 without commit)
 *   2  usage, selection or validation refusal
 *   3  lock timeout, source drift or stale-precondition non-commit
 *   4  filesystem/platform failure, corrupt workflow state, internal error
 */

/** Usage/selection/validation refusal (exit 2). Nothing was written. */
export class UsageRefusedError extends Error {}

export const EXIT_OK = 0;
export const EXIT_BLOCKER = 1;
export const EXIT_REFUSED = 2;
export const EXIT_NONCOMMIT = 3;
export const EXIT_PLATFORM = 4;
