import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import {
  PackageManifestSchema,
  type PackageIdentity,
  type PackageManifest,
  type Sha256Prefixed,
  type SpecYaml,
  type TreeEntry,
} from "../schemas/package.ts";
import {
  materializeBlobHardlink,
  storeBlobFromFile,
  syncManifestBlobsToMirrors,
  type MirrorSyncSummary,
} from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import {
  allocateShortStoreDirName,
  computePackageHashesAndId,
  hashFileBytes,
} from "./hash.ts";
import {
  assertValidSlug,
  findAllProjectPkgMatches,
  isCaseDirectory,
  listProjectCases,
  readStoreManifest,
  resolveCaseDir,
  resolvePkgRef,
  resolveProjectPkgRef,
  type ResolvedPackageRef,
} from "./store-ref.ts";

export {
  assertValidSlug,
  findAllProjectPkgMatches,
  isCaseDirectory,
  listProjectCases,
  readStoreManifest,
  resolveCaseDir,
  resolvePkgRef,
  resolveProjectPkgRef,
  type ResolvedPackageRef,
};

export interface IngestSourceInput {
  readonly slug: string;
  readonly fromPath: string;
  readonly caseOption?: string;
  readonly title?: string;
  readonly cwd: string;
  readonly config?: WpkgConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface IngestSourceResult {
  readonly status: "ingested" | "reused";
  readonly pkgId: Sha256Prefixed;
  readonly dirName: string;
  readonly storeDir: string;
  readonly caseDir: string;
  readonly workdirsRoot: string;
  readonly blobCount: number;
  readonly newBlobCount: number;
  readonly manifest: PackageManifest;
  readonly mirrorSync?: MirrorSyncSummary;
  readonly advisories?: readonly string[];
}

interface SourceFileItem {
  readonly srcPath: string;
  readonly relPath: string;
}

function comparePosix(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function collectSourceFiles(fromAbs: string): SourceFileItem[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(fromAbs);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_PRECONDITION,
      "SOURCE_NOT_FOUND",
      `Source path "${fromAbs}" does not exist or cannot be read: ${reason}`,
      { fromPath: fromAbs },
    );
  }

  if (stat.isFile()) {
    return [{ srcPath: fromAbs, relPath: path.basename(fromAbs) }];
  }

  if (!stat.isDirectory()) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_SOURCE_PATH",
      `Source path "${fromAbs}" must be a regular file or directory.`,
      { fromPath: fromAbs },
    );
  }

  const collected: SourceFileItem[] = [];
  function walk(dir: string): void {
    const dirents = fs.readdirSync(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      const fullPath = path.join(dir, dirent.name);
      let isDir = dirent.isDirectory();
      let isFile = dirent.isFile();
      if (dirent.isSymbolicLink()) {
        const targetStat = fs.statSync(fullPath);
        isDir = targetStat.isDirectory();
        isFile = targetStat.isFile();
      }
      if (isDir) {
        walk(fullPath);
      } else if (isFile) {
        const relPosix = path.relative(fromAbs, fullPath).split(path.sep).join("/");
        collected.push({ srcPath: fullPath, relPath: relPosix });
      }
    }
  }

  walk(fromAbs);
  if (collected.length === 0) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "EMPTY_SOURCE_DIR",
      `Refused: source directory "${fromAbs}" contains no files.`,
      { fromPath: fromAbs },
    );
  }

  collected.sort((a, b) => comparePosix(a.relPath, b.relPath));
  return collected;
}

export function removeTreeForce(targetDir: string): void {
  if (!fs.existsSync(targetDir)) {
    return;
  }
  function makeWritableRecursive(dir: string): void {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        makeWritableRecursive(full);
      } else {
        try {
          fs.chmodSync(full, 0o666);
        } catch {
          // ignore
        }
      }
    }
  }
  try {
    makeWritableRecursive(targetDir);
  } catch {
    // ignore
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
}

export function ingestSourcePackage(input: IngestSourceInput): IngestSourceResult {
  const slug = assertValidSlug(input.slug);
  const fromAbs = path.resolve(input.cwd, input.fromPath);
  const frozenCheckTargets = [
    fromAbs,
    ...(input.caseOption !== undefined ? [path.resolve(input.cwd, input.caseOption)] : []),
  ];
  assertNotFrozenLegacy(frozenCheckTargets, input.cwd);

  const caseDir = resolveCaseDir(input.caseOption, input.cwd);
  const storeDir = path.join(caseDir, "store");
  const workdirsRoot = path.resolve(caseDir, "..", "..");

  const sourceFiles = collectSourceFiles(fromAbs);
  const sourceTree: TreeEntry[] = sourceFiles.map((item) => {
    const { size, sha256 } = hashFileBytes(item.srcPath);
    return {
      path: item.relPath,
      size,
      sha256,
    };
  });

  const spec: SpecYaml = {
    schema: "workdir-pkg-spec/v5",
    role: "source",
    inputs: {},
    params: {},
    impl: {
      mode: "hosted",
      runtime: {
        kind: "system",
        name: "ingest",
        version: "wpkg/v5",
      },
    },
  };

  const identity: PackageIdentity = {
    schema: "workdir-pkg-spec/v5",
    role: "source",
    inputs: {},
    params: {},
    config_tree: [],
    source_tree: sourceTree,
    impl: {
      mode: "hosted",
      runtime: {
        kind: "system",
        name: "ingest",
        version: "wpkg/v5",
      },
    },
  };

  const { pkg_id, hashes } = computePackageHashesAndId(identity);
  const alloc = allocateShortStoreDirName(storeDir, slug, pkg_id);

  if (alloc.existingMatchPath !== undefined) {
    const existingManifest = readStoreManifest(alloc.existingMatchPath);
    const mirrorSync =
      input.config !== undefined
        ? syncManifestBlobsToMirrors(workdirsRoot, existingManifest.outputs, input.config, input.env)
        : undefined;
    return {
      status: "reused",
      pkgId: pkg_id,
      dirName: alloc.dirName,
      storeDir: alloc.existingMatchPath,
      caseDir,
      workdirsRoot,
      blobCount: sourceTree.length,
      newBlobCount: 0,
      manifest: existingManifest,
      ...(mirrorSync !== undefined ? { mirrorSync, advisories: mirrorSync.advisories } : {}),
    };
  }

  const stagingDir = path.join(storeDir, `.staging-${slug}-${process.pid}`);
  removeTreeForce(stagingDir);

  let newBlobCount = 0;
  let finalStoreDir = path.join(storeDir, alloc.dirName);
  let manifest: PackageManifest;
  try {
    const stagingOutDir = path.join(stagingDir, "out");
    fs.mkdirSync(stagingOutDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, "spec.yaml"), YAML.stringify(spec), "utf8");

    for (const item of sourceFiles) {
      const blob = storeBlobFromFile(workdirsRoot, item.srcPath);
      if (!blob.alreadyExisted) {
        newBlobCount += 1;
      }
      const destFile = path.join(stagingOutDir, item.relPath);
      materializeBlobHardlink(blob.blobPath, destFile);
    }

    if (input.title !== undefined && input.title.trim().length > 0) {
      fs.writeFileSync(path.join(stagingDir, "README.md"), `# ${input.title.trim()}\n`, "utf8");
    }

    const rawManifest: PackageManifest = {
      schema: "workdir-pkg-manifest/v5",
      pkg_id,
      identity,
      hashes,
      meta: {
        slug,
        created_at: new Date().toISOString(),
        created_host: os.hostname().toLowerCase(),
        origin_workdirs_root: workdirsRoot,
        origin_case: path.basename(caseDir),
        ingested_from: fromAbs,
        hermeticity: "pure",
      },
      outputs: sourceTree,
    };
    manifest = PackageManifestSchema.parse(rawManifest);
    fs.writeFileSync(
      path.join(stagingDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );

    fs.renameSync(stagingDir, finalStoreDir);
  } catch (err) {
    removeTreeForce(stagingDir);
    if (err instanceof WpkgError) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "INGEST_FAILED",
      `Failed to ingest Source package "${slug}": ${reason}`,
      { slug, fromAbs, caseDir },
    );
  }

  const mirrorSync =
    input.config !== undefined
      ? syncManifestBlobsToMirrors(workdirsRoot, manifest.outputs, input.config, input.env)
      : undefined;

  return {
    status: "ingested",
    pkgId: pkg_id,
    dirName: alloc.dirName,
    storeDir: finalStoreDir,
    caseDir,
    workdirsRoot,
    blobCount: sourceTree.length,
    newBlobCount,
    manifest,
    ...(mirrorSync !== undefined ? { mirrorSync, advisories: mirrorSync.advisories } : {}),
  };
}
