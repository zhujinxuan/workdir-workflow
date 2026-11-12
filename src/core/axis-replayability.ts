/** Explicit acknowledgement of repaired working-tree replayability after an
 * axis move. This records caller evidence; it never executes or proves a replay. */
import { join } from 'node:path';
import { UsageRefusedError } from './contract.ts';
import { atomicWrite } from './fsutil.ts';
import { withWorkdirLock } from './lock.ts';
import { parseDagV4 } from './parse-v4.ts';
import { findAxisOrRefuse } from './refusals.ts';
import { DAG_FILENAME, type AxisSpec } from './schema.ts';
import { serializeDagV4 } from './serialize-v4.ts';
import { readDagV4OrThrow } from './v4.ts';

export interface AxisReplayableResult {
  operation: string;
  axis: string;
  replayability: NonNullable<AxisSpec['replayability']>;
}

/** Clear only a previously recorded move requirement, with explicit evidence.
 * Other mutations preserve the marker through the shared schema/serializer. */
export function markAxisReplayableV4(
  workdirDir: string,
  axisId: string,
  note: string,
): AxisReplayableResult {
  const verificationNote = note.trim();
  if (!verificationNote) {
    throw new UsageRefusedError('axis replayable requires a nonblank --note describing replay/verification evidence');
  }
  return withWorkdirLock(workdirDir, 'axis-replayable', (lock) => {
    const dag = readDagV4OrThrow(workdirDir);
    const axis = findAxisOrRefuse(dag, axisId);
    if (axis.replayability === undefined) {
      throw new UsageRefusedError(
        `axis ${axis.id} has no recorded move-repair requirement; replayable cannot invent verification history`,
      );
    }
    axis.replayability = {
      dirty: false,
      reason: axis.replayability.reason,
      updated_at: new Date().toISOString(),
      verification_note: verificationNote,
    };
    const candidate = serializeDagV4(dag);
    const parsed = parseDagV4(candidate);
    if (!parsed.dag) {
      throw new UsageRefusedError(`replayability candidate is invalid: ${parsed.drift.join('; ')}`);
    }
    atomicWrite(join(workdirDir, DAG_FILENAME), candidate);
    return { operation: lock.operation_uuid, axis: axis.id, replayability: axis.replayability };
  });
}
