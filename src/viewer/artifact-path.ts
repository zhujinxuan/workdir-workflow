import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getBlobPath, getBlobStoreRoot, getMirrorBlobPath } from "../core/blobs.ts";
import { pathContains } from "../core/path-containment.ts";
import { PackageManifestSchema, type PackageRole, type TreeEntry } from "../schemas/package.ts";
import { resolveViewerPath, ViewerPathError } from "./paths.ts";
import { runPreviewWorker } from "./preview-worker.ts";

interface StoreOutput {
  output: TreeEntry;
  pkgRef: string;
  role: PackageRole;
  packagePath: string;
  caseName: string;
  packageName: string;
}

interface ResolvedArtifact {
  absolute: string;
  size: number;
  sha256?: string;
  storeOutput?: StoreOutput;
}

export class ArtifactUnavailable extends Error {
  constructor(readonly code: "SOURCE_OFFLINE" | "SOURCE_CORRUPT", pkgRef: string) {
    const reason = code === "SOURCE_CORRUPT"
      ? "At least one replica of this Dehydrated Source output failed verification. Restore a valid replica"
      : "This Dehydrated Source output is unavailable in the local cache and online mirrors. Reconnect a mirror that has it";
    super(`${reason}, then run \`wpkg blob pull ${pkgRef}\` from the Case directory outside the Viewer.`);
  }
}

export const ArtifactMirrorRootsSchema = z.array(z.object({
  root: z.string().min(1),
  mountRoot: z.string().min(1).optional(),
}).strict());

async function readStoreOutput(projectDir: string, relative: string): Promise<StoreOutput | undefined> {
  const [, caseName, packageName, member] = /^([^/]+)\/store\/([^/]+)\/out\/(.+)$/s.exec(relative) ?? [];
  if (!caseName || !packageName || !member || caseName === "deliveries" || caseName === "registry" ||
      caseName.startsWith(".") || packageName.startsWith(".")) return undefined;
  const packagePath = `${caseName}/store/${packageName}`;
  const pkg = resolveViewerPath(projectDir, packagePath);
  if (!pkg.stat.isDirectory() || path.join(projectDir, packagePath) !== pkg.absolute ||
      !resolveViewerPath(projectDir, `${caseName}/drafts`).stat.isDirectory()) return undefined;
  const metadata = resolveViewerPath(projectDir, `${packagePath}/manifest.json`);
  if (!metadata.stat.isFile() || path.join(pkg.absolute, "manifest.json") !== metadata.absolute) {
    return undefined;
  }
  const manifest = PackageManifestSchema.parse(JSON.parse(await readFile(metadata.absolute, "utf8")));
  let output: TreeEntry | undefined;
  for (const entry of manifest.outputs) {
    if (entry.path !== member) continue;
    if (output !== undefined) throw new Error("Store manifest declares the same output more than once");
    output = entry;
  }
  return output === undefined ? undefined : {
    output, pkgRef: manifest.pkg_id, role: manifest.identity.role, packagePath, caseName, packageName,
  };
}

async function assertMissingMember(projectDir: string, relative: string, packagePath: string): Promise<boolean> {
  // The full path did not resolve. Check the nearest existing parent for frozen trees
  // and escapes, and do not treat broken links or a non-directory parent as dehydration.
  // Return whether the missing output still has a canonical parent path.
  let child = relative;
  while (child !== packagePath) {
    const parent = path.posix.dirname(child);
    let resolved;
    try {
      resolved = resolveViewerPath(projectDir, parent);
    } catch (error) {
      if (!(error instanceof ViewerPathError) || error.status !== 404) throw error;
      child = parent;
      continue;
    }
    if (!resolved.stat.isDirectory()) break;
    try {
      await lstat(path.join(resolved.absolute, path.posix.basename(child)));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return path.join(projectDir, parent) === resolved.absolute;
      }
      throw error;
    }
    break;
  }
  throw new ViewerPathError(404, "The target does not exist");
}

async function inspectBlob(
  root: string, candidate: string, output: TreeEntry, signal: AbortSignal | undefined, parentRoot?: string,
): Promise<ResolvedArtifact | "missing" | "corrupt"> {
  try {
    signal?.throwIfAborted();
    const canonicalRoot = await realpath(root);
    if (parentRoot !== undefined && !pathContains(await realpath(parentRoot), canonicalRoot)) return "corrupt";
    const absolute = await realpath(path.join(canonicalRoot, path.relative(root, candidate)));
    if (!pathContains(canonicalRoot, absolute)) return "corrupt";
    const before = await stat(absolute);
    if (!before.isFile() || before.size !== output.size) return "corrupt";

    const hash = createHash("sha256");
    const chunks: AsyncIterable<unknown> = createReadStream(absolute, signal === undefined ? undefined : { signal });
    let size = 0;
    for await (const chunk of chunks) {
      if (!Buffer.isBuffer(chunk)) return "corrupt";
      size += chunk.length;
      if (size > output.size) return "corrupt";
      hash.update(chunk);
    }
    if (size !== output.size || `sha256:${hash.digest("hex")}` !== output.sha256) return "corrupt";
    const after = await stat(absolute);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
        path.relative(absolute, await realpath(absolute)) !== "") return "corrupt";
    return { absolute, size, sha256: output.sha256 };
  } catch (error) {
    signal?.throwIfAborted();
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? "missing" : "corrupt";
  }
}

async function findBlob(projectDir: string, output: TreeEntry, pkgRef: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  // A validated Case is a direct child of the Project; the CLI derives the pool
  // from its grandparent rather than defaultRoot for Case-scoped operations.
  const workdirsRoot = path.dirname(projectDir);
  const local = await inspectBlob(getBlobStoreRoot(workdirsRoot), getBlobPath(workdirsRoot, output.sha256), output, signal, workdirsRoot);
  if (typeof local !== "string") return local;
  let corrupt = local === "corrupt";

  // Discovery may invoke Windows volume enumeration and touch offline mounts.
  let json: string | undefined;
  try {
    json = await runPreviewWorker(new URL("./artifact-mirrors.worker.ts", import.meta.url), {
      WPKG_CONFIG: env.WPKG_CONFIG,
      WPKG_MIRROR_SCAN_DIRS: env.WPKG_MIRROR_SCAN_DIRS,
    }, signal);
  } catch {
    signal?.throwIfAborted();
  }
  if (json !== undefined) {
    for (const { root, mountRoot } of ArtifactMirrorRootsSchema.parse(JSON.parse(json))) {
      const replica = await inspectBlob(root, getMirrorBlobPath(root, output.sha256), output, signal, mountRoot);
      if (typeof replica !== "string") return replica;
      if (replica === "corrupt") corrupt = true;
    }
  }

  throw new ArtifactUnavailable(corrupt ? "SOURCE_CORRUPT" : "SOURCE_OFFLINE", pkgRef);
}

/** `projectDir` is the canonical Project root. Supplying an ID requires an exact Store output. */
export async function resolveArtifact(
  projectDir: string, relative: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, expectedPkgId?: string,
): Promise<ResolvedArtifact> {
  signal?.throwIfAborted();
  let result: StoreOutput | undefined;
  if (expectedPkgId !== undefined) {
    result = await readStoreOutput(projectDir, relative);
    if (result?.pkgRef !== expectedPkgId) throw new ViewerPathError(404, "No matching Package output was found");
  }
  let missing: ViewerPathError;
  try {
    const { absolute, stat: info } = resolveViewerPath(projectDir, relative);
    if (!info.isFile()) throw new ViewerPathError(403, "Expected a regular artifact file");
    if (path.join(projectDir, relative) === absolute) {
      if (result === undefined) {
        try {
          result = await readStoreOutput(projectDir, relative);
        } catch {
          // Sealed metadata is optional for an existing file on the generic route.
        }
      }
      if (result !== undefined) return {
        absolute, size: info.size, storeOutput: result,
        ...(result.output.size === info.size && { sha256: result.output.sha256 }),
      };
    } else if (expectedPkgId !== undefined) {
      throw new ViewerPathError(403, "Expected a canonical Store output path");
    }
    return { absolute, size: info.size };
  } catch (error) {
    if (!(error instanceof ViewerPathError) || error.status !== 404) throw error;
    missing = error;
  }

  if (result === undefined) {
    try {
      result = await readStoreOutput(projectDir, relative);
    } catch (error) {
      if (error instanceof ViewerPathError && error.status === 404) throw missing;
      throw error;
    }
  }
  if (result?.role !== "source") throw missing;
  const canonical = await assertMissingMember(projectDir, relative, result.packagePath);
  if (!canonical && expectedPkgId !== undefined) throw new ViewerPathError(403, "Expected a canonical Store output path");
  const artifact = await findBlob(projectDir, result.output, result.pkgRef, env, signal);
  if (canonical) artifact.storeOutput = result;
  return artifact;
}
