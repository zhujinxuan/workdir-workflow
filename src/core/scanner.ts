/** Retained filesystem scanning seam (ticket 12): reads configured roots,
 *  identifies workdirs and derives project placement. Previously lived under
 *  src/server for the retired live frontend; kept for CLI scope inference and
 *  a future generated-HTML overview. No service, no events, no routes. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseDag } from './parse.ts';
import { DAG_FILENAME, type ParsedDag, type WorkdirConfig } from './schema.ts';

export interface ScannedWorkdir {
  id: string;
  dirName: string;
  rootName: string;
  dir: string;
  parsed: ParsedDag;
  /** v3 dag `project:` field wins; else the middle component under the default root; else undefined */
  project?: string;
}

/** Uniform scan depth for every root: workdirs nest at most one level under a
 *  project dir (`<root>/<project>/<workdir>`). Flat roots just pay one extra readdir. */
const SCAN_DEPTH = 2;

/** Resolve cfg.defaultRoot (a roots-entry name) to a path; optional field. */
function defaultRootPath(cfg: WorkdirConfig): string | undefined {
  return cfg.defaultRoot !== undefined ? cfg.roots[cfg.defaultRoot] : undefined;
}

/** Project for one scanned workdir. The dag field wins; else a dir sitting exactly
 *  two levels below the default root (`<defaultRoot>/<project>/<dirName>`) derives it
 *  from the middle component, so v2-era workdirs group correctly. Everything
 *  else (flat, deeper, other roots) → undefined. */
export function projectFor(dir: string, parsed: ParsedDag, cfg: WorkdirConfig): string | undefined {
  if (parsed.dag?.project !== undefined) return parsed.dag.project;
  const rootPath = defaultRootPath(cfg);
  if (rootPath === undefined) return undefined;
  const parent = dirname(resolve(dir));
  const samePath = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  return samePath(dirname(parent), resolve(rootPath)) ? basename(parent) : undefined;
}

/** Collect directories containing workdir-dag.yaml, up to `maxDepth` levels below `root`. */
function scanDir(root: string, maxDepth: number): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (existsSync(join(dir, DAG_FILENAME))) {
      found.push(dir);
      return;
    }
    if (depth >= maxDepth) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

export function scanRoots(cfg: WorkdirConfig): ScannedWorkdir[] {
  const out: ScannedWorkdir[] = [];
  const seen = new Map<string, string>(); // dirName -> rootName

  for (const [rootName, rootPath] of Object.entries(cfg.roots)) {
    for (const dir of scanDir(rootPath, SCAN_DEPTH)) {
      const dirName = basename(dir);
      const parsed = parseDag(readFileSync(join(dir, DAG_FILENAME), 'utf8'), dirName);

      let id = dirName;
      const prevRoot = seen.get(dirName);
      if (prevRoot !== undefined && prevRoot !== rootName) {
        // Retained id-collision handling (ticket 12): a bare basename seen under
        // two roots gets a `-<rootName>` suffix so scan ids stay unique; the
        // drift note keeps the collision visible instead of hiding it.
        id = `${dirName}-${rootName}`;
        parsed.drift.push(`workdir id collides with root '${prevRoot}' — suffixed '-${rootName}'`);
      } else {
        seen.set(dirName, rootName);
      }

      out.push({ id, dirName, rootName, dir, parsed, project: projectFor(dir, parsed, cfg) });
    }
  }

  return out;
}
