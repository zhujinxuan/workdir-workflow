import { closeSync, openSync, renameSync, unlinkSync, writeFileSync, readdirSync, type Dirent } from 'node:fs';
import { dirname, join } from 'node:path';

/** Write atomically; ordinary failures remove only this call's private temp. */
export function atomicWrite(path: string, content: string): void {
  const tmp = join(dirname(path), `.${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  const fd = openSync(tmp, 'wx');
  let open = true;
  try {
    writeFileSync(fd, content, 'utf8');
    closeSync(fd);
    open = false;
    renameSync(tmp, path);
  } catch (error) {
    if (open) {
      try { closeSync(fd); } catch { /* preserve the original failure */ }
    }
    try { unlinkSync(tmp); } catch { /* preserve the original failure */ }
    throw error;
  }
}

/** One file under dir: dir-relative posix path plus absolute path. */
export interface WalkedFile {
  rel: string;
  abs: string;
}

/**
 * The one recursive filesystem walker (shared by verification, reviews,
 * recovery and publication integrity — previously duplicated per module).
 * Every regular file under dir as {rel, abs} with dir-relative posix paths,
 * sorted by rel. Missing or unreadable directory yields [].
 */
export function walkFiles(dir: string): WalkedFile[] {
  const out: WalkedFile[] = [];
  const visit = (cur: string, prefix: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) visit(join(cur, e.name), rel);
      else if (e.isFile()) out.push({ rel, abs: join(cur, e.name) });
    }
  };
  visit(dir, '');
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}
