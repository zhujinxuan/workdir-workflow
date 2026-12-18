import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/cli.ts";
import type { LinkKind } from "../schemas/delivery.ts";
import { WpkgError } from "./exit.ts";
import { publishDirectoryPointer } from "./native-filesystem.ts";

export interface CreateLinkOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface CreateLinkResult {
  readonly kind: LinkKind;
  readonly usedFallback: boolean;
}

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = err.code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function lstatOrUndefined(targetPath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (getErrnoCode(err) === "ENOENT") {
      return undefined;
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "LINK_STAT_ERROR",
      `Failed to inspect path "${targetPath}": ${reason}`,
      { path: targetPath },
    );
  }
}

export function assertTargetDirExists(targetPath: string): string {
  const resolvedTarget = path.resolve(targetPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedTarget);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_PRECONDITION,
      "LINK_TARGET_MISSING",
      `Link target directory does not exist: "${resolvedTarget}" (${reason})`,
      { targetPath: resolvedTarget },
    );
  }
  if (!stat.isDirectory()) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "LINK_TARGET_NOT_DIR",
      `Link target "${resolvedTarget}" exists but is not a directory.`,
      { targetPath: resolvedTarget },
    );
  }
  return resolvedTarget;
}

export function isDirectoryLink(linkPath: string): boolean {
  const stat = lstatOrUndefined(path.resolve(linkPath));
  return stat !== undefined && stat.isSymbolicLink();
}

/** Read stored Link text without following the target, normalizing Win32 namespace prefixes. */
export function readDirectoryLinkTarget(linkPath: string): string {
  const target = fs.readlinkSync(linkPath);
  return process.platform === "win32"
    ? target.replace(/^(?:\\\\\?\\|\\\?\?\\)UNC\\/i, "\\\\").replace(/^(?:\\\\\?\\|\\\?\?\\)/, "")
    : target;
}

export function assertNotRealPathConflict(linkPath: string): void {
  const resolved = path.resolve(linkPath);
  const stat = lstatOrUndefined(resolved);
  if (stat !== undefined && !stat.isSymbolicLink()) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "REAL_PATH_CONFLICT",
      `Refused: "${resolved}" already exists as a real non-link ${stat.isDirectory() ? "directory" : "file"} and will not be overwritten.`,
      { linkPath: resolved, isDirectory: stat.isDirectory(), isFile: stat.isFile() },
    );
  }
}

export function removeDirectoryLink(linkPath: string): void {
  const resolved = path.resolve(linkPath);
  const stat = lstatOrUndefined(resolved);
  if (stat === undefined) {
    return;
  }
  if (!stat.isSymbolicLink()) {
    throw new WpkgError(
      EXIT_PRECONDITION,
      "REAL_PATH_CONFLICT",
      `Refused: "${resolved}" is a real non-link ${stat.isDirectory() ? "directory" : "file"} and will not be removed.`,
      { linkPath: resolved, isDirectory: stat.isDirectory(), isFile: stat.isFile() },
    );
  }
  try {
    if (process.platform === "win32") {
      fs.rmdirSync(resolved);
    } else {
      fs.unlinkSync(resolved);
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "LINK_REMOVE_ERROR",
      `Failed to remove directory link "${resolved}": ${reason}`,
      { linkPath: resolved },
    );
  }
}

export function createDirectoryLink(
  targetPath: string,
  linkPath: string,
  options: CreateLinkOptions = {},
): CreateLinkResult {
  const resolvedTarget = assertTargetDirExists(targetPath);
  const resolvedLink = path.resolve(linkPath);
  const existingStat = lstatOrUndefined(resolvedLink);
  if (existingStat !== undefined) {
    if (!existingStat.isSymbolicLink()) {
      throw new WpkgError(
        EXIT_PRECONDITION,
        "REAL_PATH_CONFLICT",
        `Refused: "${resolvedLink}" already exists as a real non-link ${existingStat.isDirectory() ? "directory" : "file"} and will not be overwritten.`,
        { linkPath: resolvedLink },
      );
    }
    throw new WpkgError(
      EXIT_PRECONDITION,
      "LINK_ALREADY_EXISTS",
      `Directory link already exists at "${resolvedLink}".`,
      { linkPath: resolvedLink },
    );
  }

  fs.mkdirSync(path.dirname(resolvedLink), { recursive: true });
  const env = options.env ?? process.env;
  const forceJunction = env.WPKG_FORCE_JUNCTION === "1";

  if (!forceJunction) {
    const relTarget = path.relative(path.dirname(resolvedLink), resolvedTarget) || ".";
    try {
      fs.symlinkSync(relTarget, resolvedLink, "dir");
      return { kind: "symlink", usedFallback: false };
    } catch (err) {
      if (getErrnoCode(err) !== "EPERM") {
        const reason = err instanceof Error ? err.message : String(err);
        throw new WpkgError(
          EXIT_IO_OR_CORRUPT,
          "LINK_CREATE_ERROR",
          `Failed to create directory symlink "${resolvedLink}" -> "${relTarget}": ${reason}`,
          { linkPath: resolvedLink, targetPath: resolvedTarget },
        );
      }
    }
  }

  try {
    fs.symlinkSync(resolvedTarget, resolvedLink, "junction");
    return { kind: "junction", usedFallback: true };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "LINK_CREATE_ERROR",
      `Failed to create directory junction "${resolvedLink}" -> "${resolvedTarget}": ${reason}`,
      { linkPath: resolvedLink, targetPath: resolvedTarget },
    );
  }
}

export function replaceDirectoryLink(
  targetPath: string,
  linkPath: string,
  options: CreateLinkOptions = {},
): CreateLinkResult {
  const resolvedTarget = assertTargetDirExists(targetPath);
  const resolvedLink = path.resolve(linkPath);
  assertNotRealPathConflict(resolvedLink);
  const staged = path.join(path.dirname(resolvedLink), `.wpkg-link-${randomUUID()}`);
  // Reparse-point replacement on Windows requires the same tag. A managed
  // junction is absolute and a managed directory symlink is relative.
  const env = process.platform === "win32" && path.isAbsolute(readDirectoryLinkTarget(resolvedLink))
    ? { WPKG_FORCE_JUNCTION: "1" } : options.env;
  const created = createDirectoryLink(resolvedTarget, staged, env ? { env } : {});
  try {
    assertNotRealPathConflict(resolvedLink);
    publishDirectoryPointer(staged, resolvedLink);
    return created;
  } finally {
    removeDirectoryLink(staged);
  }
}
