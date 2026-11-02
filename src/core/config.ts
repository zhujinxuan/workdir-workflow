import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ConfigSchema, type WorkdirConfig } from './schema.ts';

const PKG_ROOT = join(dirname(import.meta.dir), '..');

/** Config path: WORKDIR_CONFIG env wins (tests, smoke runs), else the skill's own file. */
export function loadConfig(
  configPath = process.env.WORKDIR_CONFIG ?? join(PKG_ROOT, 'workdir.config.json'),
): WorkdirConfig {
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  return ConfigSchema.parse(raw);
}

/** Resolve a root given by config name or absolute/relative path. */
export function resolveRoot(cfg: WorkdirConfig, nameOrPath: string): string {
  return cfg.roots[nameOrPath] ?? nameOrPath;
}

/** Resolve cfg.defaultRoot (a roots-entry name or path); undefined when unset. */
export function resolveDefaultRoot(cfg: WorkdirConfig): string | undefined {
  return cfg.defaultRoot !== undefined ? resolveRoot(cfg, cfg.defaultRoot) : undefined;
}

/** True when `child` equals or sits under `parent` (case-insensitive on win32). */
export function isAtOrUnder(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  if (rel === '') return true;
  return rel.split(/[\\/]/)[0] !== '..' && !isAbsolute(rel);
}

/** The resolved archive root containing absPath, or undefined when absPath is under none. */
export function isUnderArchiveRoot(cfg: WorkdirConfig, absPath: string): string | undefined {
  for (const name of cfg.archiveRoots) {
    const root = resolveRoot(cfg, name);
    if (isAtOrUnder(root, absPath)) return root;
  }
  return undefined;
}
