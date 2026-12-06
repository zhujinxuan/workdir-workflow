import fs from "node:fs";
import path from "node:path";
import { EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import { WpkgError } from "./exit.ts";

export const LEGACY_DAG_FILENAME = "workdir-dag.yaml";

export function isFrozenLegacyDir(dir: string): boolean {
  const candidate = path.join(dir, LEGACY_DAG_FILENAME);
  try {
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
}

export function findFrozenLegacyAncestor(startPath: string): string | undefined {
  const seen = new Set<string>();
  let current = path.resolve(startPath);
  while (true) {
    // Check the lexical path as well as every resolved ancestor. Resolving
    // just the leaf misses a frozen ancestor when that leaf does not exist.
    if (isFrozenLegacyDir(current)) return current;
    let canonical: string | undefined;
    try {
      canonical = fs.realpathSync.native(current);
    } catch {
      // Continue upward through a missing or inaccessible descendant.
    }
    while (canonical !== undefined && !seen.has(canonical)) {
      seen.add(canonical);
      if (isFrozenLegacyDir(canonical)) return canonical;
      const parent = path.dirname(canonical);
      canonical = parent === canonical ? undefined : parent;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function assertNotFrozenLegacy(
  targetPaths: readonly string[],
  cwd: string,
): void {
  const candidates = [cwd, ...targetPaths];
  for (const candidate of candidates) {
    const frozenDir = findFrozenLegacyAncestor(candidate);
    if (frozenDir !== undefined) {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "FROZEN_V1_V4_WORKTREE",
        `Refused: "${frozenDir}" contains a frozen v1–v4 ${LEGACY_DAG_FILENAME}. Prior-major workdir trees are permanently read-only (no migrate/convert/writes). Start a fresh v5 Case instead: run \`wpkg case new <slug> --project <project>\` and re-ingest raw inputs with \`wpkg pkg ingest <slug> --from <path>\`.`,
        {
          frozenDir,
          dagFile: path.join(frozenDir, LEGACY_DAG_FILENAME),
          guidance: [
            "wpkg case new <slug> --project <project>",
            "wpkg pkg ingest <slug> --from <path>",
          ],
        },
      );
    }
  }
}
