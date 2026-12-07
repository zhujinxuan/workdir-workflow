import fs from "node:fs";
import path from "node:path";
import { assertNotFrozenLegacy, findFrozenLegacyAncestor, isFrozenLegacyDir } from "../core/freeze.ts";
import { isCaseDirectory } from "../core/store-ref.ts";

function missingPath(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function realpathIfPresent(dir: string): string | undefined {
  try {
    return fs.realpathSync.native(dir);
  } catch (error) {
    if (missingPath(error)) return undefined;
    throw error;
  }
}

function entries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (missingPath(error)) return [];
    throw error;
  }
}

function isRealDirectory(dir: string): boolean {
  try {
    return fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch (error) {
    if (missingPath(error)) return false;
    throw error;
  }
}

function isExactDirectory(dir: string): boolean {
  // Native realpath checks the spelling on case-insensitive filesystems and
  // also rejects paths redirected by a replaced ancestor.
  return isRealDirectory(dir) && realpathIfPresent(dir) === dir;
}

function isProjectName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !name.includes("\0") && path.basename(name) === name;
}

function isActiveProject(dir: string): boolean {
  if (isFrozenLegacyDir(dir)) return false;
  for (const name of ["deliveries", "registry"]) {
    const marker = path.join(dir, name);
    if (isRealDirectory(marker) && !isFrozenLegacyDir(marker)) return true;
  }
  for (const entry of entries(dir)) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "deliveries" || entry.name === "registry") continue;
    const caseDir = path.join(dir, entry.name);
    if (!isFrozenLegacyDir(caseDir) && isCaseDirectory(caseDir)) return true;
  }
  return false;
}

function discover(root: string, name: string): string | undefined {
  if (!isProjectName(name) || name.startsWith(".")) return undefined;
  const candidate = path.join(root, name);
  if (!isExactDirectory(candidate)) return undefined;
  return isActiveProject(candidate) ? candidate : undefined;
}

export function createProjectCatalog(defaultRoot: string | undefined, projectDir: string | undefined) {
  const configured = defaultRoot === undefined ? undefined : path.resolve(defaultRoot);
  let canonicalRoot = configured === undefined ? undefined : realpathIfPresent(configured);
  function activeRoot(): string | undefined {
    if (configured === undefined) return undefined;
    // A root missing at startup can be created before a later refresh. Once
    // found, keep its canonical location and refuse a replacement directory link.
    canonicalRoot ??= realpathIfPresent(configured);
    return canonicalRoot !== undefined && isExactDirectory(canonicalRoot) && findFrozenLegacyAncestor(canonicalRoot) === undefined
      ? canonicalRoot : undefined;
  }

  let selected: string | undefined;
  if (projectDir !== undefined) {
    assertNotFrozenLegacy([], projectDir);
    const canonical = fs.realpathSync.native(projectDir);
    const name = path.basename(canonical);
    if (!isRealDirectory(canonical) || !isProjectName(name)) throw new Error("The Viewer requires a Project directory");
    selected = name;
    const root = activeRoot();
    if (root === undefined || path.dirname(canonical) !== root || discover(root, name) !== canonical) {
      function resolve(requested: string): string | undefined {
        return requested === name && isExactDirectory(canonical) &&
          findFrozenLegacyAncestor(canonical) === undefined ? canonical : undefined;
      }
      return { selected, resolve, list: () => resolve(name) === undefined ? [] : [name] };
    }
  }

  return {
    selected,
    resolve(name: string): string | undefined {
      const root = activeRoot();
      return root === undefined ? undefined : discover(root, name);
    },
    list(): string[] {
      const root = activeRoot();
      if (root === undefined) return [];
      const projects: string[] = [];
      for (const entry of entries(root)) {
        if (entry.isDirectory() && discover(root, entry.name) !== undefined) projects.push(entry.name);
      }
      return projects.sort();
    },
  };
}
