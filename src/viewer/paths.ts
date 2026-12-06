import fs from "node:fs";
import path from "node:path";
import { isFrozenLegacyDir } from "../core/freeze.ts";
import { ViewerPathSchema } from "../schemas/viewer.ts";

export class ViewerPathError extends Error {
  constructor(readonly status: 400 | 403 | 404, message: string) {
    super(message);
  }
}

export function projectRelativePath(projectDir: string, absolute: string): string | undefined {
  const relative = path.relative(projectDir, absolute);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    return undefined;
  }
  const posix = relative.length === 0 ? "." : relative.split(path.sep).join("/");
  return ViewerPathSchema.safeParse(posix).success ? posix : undefined;
}

function hasFrozenFolder(projectDir: string, dir: string): boolean {
  while (path.relative(projectDir, dir) !== "") {
    if (isFrozenLegacyDir(dir)) return true;
    dir = path.dirname(dir);
  }
  return false;
}

/** `projectDir` is the canonical root established when the Viewer starts. */
export function resolveViewerPath(projectDir: string, relative: string): { absolute: string; stat: fs.Stats } {
  if (!ViewerPathSchema.safeParse(relative).success) {
    throw new ViewerPathError(400, "Expected a confined project-relative POSIX path");
  }
  const lexical = path.resolve(projectDir, relative);
  try {
    const absolute = fs.realpathSync(lexical);
    if (projectRelativePath(projectDir, absolute) === undefined) {
      throw new ViewerPathError(403, "The target resolves outside the active Project");
    }
    const stat = fs.statSync(absolute);
    if (relative !== "." && (
      hasFrozenFolder(projectDir, stat.isDirectory() ? lexical : path.dirname(lexical)) ||
      (lexical !== absolute && hasFrozenFolder(projectDir, stat.isDirectory() ? absolute : path.dirname(absolute)))
    )) {
      throw new ViewerPathError(403, "Frozen workdirs are not available in the Viewer");
    }
    return { absolute, stat };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      throw new ViewerPathError(404, "The target does not exist");
    }
    throw error;
  }
}
