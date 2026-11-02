import { renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Write file atomically: tmp file in the same directory, then rename over the target. */
export function atomicWrite(path: string, content: string): void {
  const tmp = join(dirname(path), `.${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}
