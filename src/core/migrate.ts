import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDag } from './parse.ts';
import { serializeDag } from './serialize.ts';
import { atomicWrite } from './fsutil.ts';
import { DAG_FILENAME, type DagFormat } from './schema.ts';

export interface MigrateResult {
  workdir: string;
  /** Source format that was detected before rewriting (v1-list / v1-map / v2 / v3 / unknown). */
  format: DagFormat;
  /** True when workdir-dag.yaml was rewritten to canonical v3 in this call. */
  migrated: boolean;
  drift: string[];
}

/**
 * Rewrite a legacy workdir-dag.yaml (v1-list / v1-map) to canonical v3 in place.
 * Write-scope hard rule: only the workdir-root workdir-dag.yaml is touched — step
 * folders are never renamed/moved and no non-md file is read or written.
 * Step ids and every input/output path carry over verbatim (parseDag's
 * salvage preserves the raw strings, including absolute paths and
 * `(copied)` annotations); legacy inferred 'done' becomes explicit 'done'.
 * v2/v3 files are left untouched — v2→v3 upgrading happens on the next
 * mutation via serializeDag, not here.
 */
export function migrateWorkdir(workdirDir: string): MigrateResult {
  const dirName = workdirDir.split(/[\\/]/).pop()!;
  const dagFile = join(workdirDir, DAG_FILENAME);
  if (!existsSync(dagFile)) throw new Error(`no workdir-dag.yaml found in ${workdirDir}`);
  const parsed = parseDag(readFileSync(dagFile, 'utf8'), dirName);
  if (parsed.format === 'v2' || parsed.format === 'v3') {
    return { workdir: dirName, format: parsed.format, migrated: false, drift: parsed.drift };
  }
  if (!parsed.dag) {
    // Unparseable/unknown shape — do not touch the file; surface as a drift note.
    return { workdir: dirName, format: parsed.format, migrated: false, drift: parsed.drift };
  }
  atomicWrite(dagFile, serializeDag(parsed.dag));
  return { workdir: dirName, format: parsed.format, migrated: true, drift: parsed.drift };
}
