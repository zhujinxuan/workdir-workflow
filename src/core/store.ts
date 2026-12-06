import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import {
  expandHomePath,
  materializeBlobHardlink,
  rehydratePackageIfNeeded,
  resolveWorkdirsRoot,
  storeBlobFromFile,
  syncManifestBlobsToMirrors,
  type MirrorSyncSummary,
} from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import {
  allocateShortStoreDirName,
  computePackageHashesAndId,
  hashDirectoryTree,
  hashFileBytes,
  shouldIgnoreScriptEntry,
} from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import {
  assertValidSlug,
  findAllProjectPkgMatches,
  isCaseDirectory,
  listProjectCases,
  readStoreManifest,
  resolvePkgRefAcrossRoot,
  type CrossCasePackageMatch,
  resolveCaseDir,
  resolvePkgRef,
  resolveProjectPkgRef,
  type ResolvedPackageRef,
} from "./store-ref.ts";
import {
  CaseCopyResultSchema,
  PackageManifestSchema,
  parseSpecYaml,
  type CaseCopyPackage,
  type CaseCopyResult,
  type PackageIdentity,
  type PackageManifest,
  type Sha256Prefixed,
  type SpecYaml,
  type TreeEntry,
} from "../schemas/package.ts";

export {
  assertValidSlug,
  findAllProjectPkgMatches,
  isCaseDirectory,
  listProjectCases,
  readStoreManifest,
  resolvePkgRefAcrossRoot,
  type CrossCasePackageMatch,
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

export function treesEqual(a: readonly TreeEntry[], b: readonly TreeEntry[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined) {
      return false;
    }
    if (left.path !== right.path || left.size !== right.size || left.sha256 !== right.sha256) {
      return false;
    }
  }
  return true;
}

export function copyDirectoryTree(
  srcDir: string,
  destDir: string,
  options: { readonly ignoreScriptsJunk?: boolean } = {},
): void {
  fs.mkdirSync(destDir, { recursive: true });
  const ignoreScripts = options.ignoreScriptsJunk === true;
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      const stat = fs.statSync(srcPath);
      isDir = stat.isDirectory();
      isFile = stat.isFile();
    }
    if (ignoreScripts && shouldIgnoreScriptEntry(entry.name, isDir)) {
      continue;
    }
    if (isDir) {
      copyDirectoryTree(srcPath, destPath, options);
    } else if (isFile) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function verifySealedPackageIntegrity(pkgDir: string): PackageManifest {
  const manifest = readStoreManifest(pkgDir);
  const recomputed = computePackageHashesAndId(manifest.identity);
  if (recomputed.pkg_id !== manifest.pkg_id) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CORRUPT_MANIFEST",
      `Package ${manifest.pkg_id} at ${pkgDir} failed manifest identity integrity check.`,
      { pkgId: manifest.pkg_id, pkgDir },
    );
  }

  const specPath = path.join(pkgDir, "spec.yaml");
  if (!fs.existsSync(specPath) || !fs.statSync(specPath).isFile()) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CORRUPT_STORE_ENTRY",
      `Package ${manifest.pkg_id} at ${pkgDir} is missing spec.yaml.`,
      { pkgId: manifest.pkg_id, pkgDir, specPath },
    );
  }
  const spec = parseSpecYaml(fs.readFileSync(specPath, "utf8"));
  if (
    spec.role !== manifest.identity.role ||
    jcsStringify(spec.inputs) !== jcsStringify(manifest.identity.inputs) ||
    jcsStringify(spec.params) !== jcsStringify(manifest.identity.params)
  ) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CORRUPT_MANIFEST",
      `Package ${manifest.pkg_id} at ${pkgDir} has spec.yaml diverging from manifest.json identity.`,
      { pkgId: manifest.pkg_id, pkgDir },
    );
  }

  const configTree = hashDirectoryTree(path.join(pkgDir, "config"));
  if (!treesEqual(configTree, manifest.identity.config_tree)) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CORRUPT_STORE_ENTRY",
      `Package ${manifest.pkg_id} at ${pkgDir} config/ tree failed integrity check.`,
      { pkgId: manifest.pkg_id, pkgDir },
    );
  }

  if (manifest.identity.impl.mode === "scripted") {
    const scriptsTree = hashDirectoryTree(path.join(pkgDir, "scripts"), {
      ignoreScriptsJunk: true,
    });
    if (!treesEqual(scriptsTree, manifest.identity.impl.scripts_tree)) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_STORE_ENTRY",
        `Package ${manifest.pkg_id} at ${pkgDir} scripts/ tree failed integrity check.`,
        { pkgId: manifest.pkg_id, pkgDir },
      );
    }
  }

  if (manifest.identity.role !== "source") {
    const outDir = path.join(pkgDir, "out");
    if (!fs.existsSync(outDir) || !fs.statSync(outDir).isDirectory()) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_STORE_OUTPUT",
        `Package ${manifest.pkg_id} at ${pkgDir} is missing out/ directory.`,
        { pkgId: manifest.pkg_id, pkgDir, outDir },
      );
    }
    const actualOutTree = hashDirectoryTree(outDir);
    if (actualOutTree.length === 0 || !treesEqual(actualOutTree, manifest.outputs)) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_STORE_OUTPUT",
        `Package ${manifest.pkg_id} at ${pkgDir} out/ failed integrity check against manifest.outputs.`,
        { pkgId: manifest.pkg_id, pkgDir },
      );
    }
    if (manifest.self_check !== undefined) {
      const checkPyPath = path.join(pkgDir, "check.py");
      if (
        !fs.existsSync(checkPyPath) ||
        !fs.statSync(checkPyPath).isFile() ||
        hashFileBytes(checkPyPath).sha256 !== manifest.self_check.script_sha256
      ) {
        throw new WpkgError(
          EXIT_IO_OR_CORRUPT,
          "CORRUPT_STORE_ENTRY",
          `Package ${manifest.pkg_id} at ${pkgDir} check.py failed self_check sha256 verification.`,
          { pkgId: manifest.pkg_id, pkgDir },
        );
      }
    }
  }

  return manifest;
}

export interface CopyPackageClosureInput {
  readonly pkgRef: string;
  readonly fromCaseOption?: string;
  readonly caseOption?: string;
  readonly project?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function resolveClosureTarget(
  input: CopyPackageClosureInput,
  targetWorkdirsRoot: string,
): CrossCasePackageMatch {
  if (input.fromCaseOption !== undefined) {
    const fromCaseDir = resolveCaseDir(input.fromCaseOption, input.cwd);
    const resolved = resolvePkgRef(fromCaseDir, input.pkgRef);
    return { ...resolved, caseDir: fromCaseDir };
  }

  const defaultRoot = resolveWorkdirsRoot(input.config, input.cwd);
  try {
    return resolvePkgRefAcrossRoot(defaultRoot, input.pkgRef, input.project);
  } catch (err) {
    if (
      err instanceof WpkgError &&
      err.code === "PKG_NOT_FOUND" &&
      targetWorkdirsRoot !== defaultRoot
    ) {
      return resolvePkgRefAcrossRoot(targetWorkdirsRoot, input.pkgRef, input.project);
    }
    throw err;
  }
}

export function copyPackageClosure(input: CopyPackageClosureInput): CaseCopyResult {
  const env = input.env ?? process.env;
  const targetCaseDir = resolveCaseDir(input.caseOption, input.cwd);
  const targetStoreDir = path.join(targetCaseDir, "store");
  const targetWorkdirsRoot = path.resolve(targetCaseDir, "..", "..");

  const targetMatch = resolveClosureTarget(input, targetWorkdirsRoot);

  const visiting = new Set<Sha256Prefixed>();
  const visited = new Set<Sha256Prefixed>();
  const topoOrder: CrossCasePackageMatch[] = [];

  function visit(node: CrossCasePackageMatch): void {
    if (visited.has(node.pkgId)) {
      return;
    }
    if (visiting.has(node.pkgId)) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "LINEAGE_CYCLE",
        `Cycle detected in package inputs lineage at ${node.pkgId} (${node.dirName}).`,
        { pkgId: node.pkgId, dirName: node.dirName },
      );
    }
    visiting.add(node.pkgId);

    const inputEntries = Object.entries(node.manifest.identity.inputs).sort(([a], [b]) =>
      comparePosix(a, b),
    );
    for (const [slotName, slot] of inputEntries) {
      let upstream: CrossCasePackageMatch;
      try {
        const local = resolvePkgRef(node.caseDir, slot.pkg);
        upstream = { ...local, caseDir: node.caseDir };
      } catch (err) {
        if (err instanceof WpkgError && err.code === "PKG_NOT_FOUND") {
          const nodeRoot = path.resolve(node.caseDir, "..", "..");
          upstream = resolvePkgRefAcrossRoot(nodeRoot, slot.pkg);
        } else {
          throw err;
        }
      }

      if (upstream.manifest.identity.role === "verify") {
        throw new WpkgError(
          EXIT_USAGE_OR_FREEZE,
          "VERIFY_TERMINAL_LEAF_VIOLATION",
          `Refused: Verify packages are strict terminal leaves. Package ${node.pkgId} slot "${slotName}" references Verify package ${upstream.pkgId}.`,
          { pkgId: node.pkgId, slotName, upstreamPkgId: upstream.pkgId },
        );
      }

      visit(upstream);
    }

    visiting.delete(node.pkgId);
    visited.add(node.pkgId);
    topoOrder.push(node);
  }

  visit(targetMatch);

  const packages: CaseCopyPackage[] = [];
  let copiedCount = 0;
  let reusedCount = 0;

  for (const node of topoOrder) {
    const alloc = allocateShortStoreDirName(targetStoreDir, node.manifest.meta.slug, node.pkgId);
    if (alloc.existingMatchPath !== undefined) {
      verifySealedPackageIntegrity(alloc.existingMatchPath);
      if (node.manifest.identity.role === "source") {
        rehydratePackageIfNeeded(targetWorkdirsRoot, alloc.existingMatchPath, input.config, env);
      }
      reusedCount += 1;
      packages.push({
        pkgId: node.pkgId,
        dirName: alloc.dirName,
        role: node.manifest.identity.role,
        status: "reused",
        storeDir: alloc.existingMatchPath,
        sourceCaseDir: node.caseDir,
      });
      continue;
    }

    verifySealedPackageIntegrity(node.pkgDir);
    const nodeWorkdirsRoot = path.resolve(node.caseDir, "..", "..");
    if (node.manifest.identity.role === "source") {
      rehydratePackageIfNeeded(nodeWorkdirsRoot, node.pkgDir, input.config, env);
    }

    const stagingDir = path.join(targetStoreDir, `.staging-${node.manifest.meta.slug}-${process.pid}`);
    removeTreeForce(stagingDir);
    const finalStoreDir = path.join(targetStoreDir, alloc.dirName);

    try {
      if (node.manifest.identity.role === "source") {
        const stagingOutDir = path.join(stagingDir, "out");
        fs.mkdirSync(stagingOutDir, { recursive: true });
        for (const outEntry of node.manifest.outputs) {
          const srcOutFile = path.join(node.pkgDir, "out", outEntry.path);
          const blob = storeBlobFromFile(targetWorkdirsRoot, srcOutFile);
          materializeBlobHardlink(blob.blobPath, path.join(stagingOutDir, outEntry.path));
        }
        fs.copyFileSync(path.join(node.pkgDir, "spec.yaml"), path.join(stagingDir, "spec.yaml"));
        fs.copyFileSync(
          path.join(node.pkgDir, "manifest.json"),
          path.join(stagingDir, "manifest.json"),
        );
        const readmeSrc = path.join(node.pkgDir, "README.md");
        if (fs.existsSync(readmeSrc)) {
          fs.copyFileSync(readmeSrc, path.join(stagingDir, "README.md"));
        }
      } else {
        fs.mkdirSync(stagingDir, { recursive: true });
        fs.copyFileSync(path.join(node.pkgDir, "spec.yaml"), path.join(stagingDir, "spec.yaml"));
        fs.copyFileSync(
          path.join(node.pkgDir, "manifest.json"),
          path.join(stagingDir, "manifest.json"),
        );
        const configSrc = path.join(node.pkgDir, "config");
        if (fs.existsSync(configSrc)) {
          copyDirectoryTree(configSrc, path.join(stagingDir, "config"));
        }
        const scriptsSrc = path.join(node.pkgDir, "scripts");
        if (node.manifest.identity.impl.mode === "scripted" && fs.existsSync(scriptsSrc)) {
          copyDirectoryTree(scriptsSrc, path.join(stagingDir, "scripts"), {
            ignoreScriptsJunk: true,
          });
        }
        copyDirectoryTree(path.join(node.pkgDir, "out"), path.join(stagingDir, "out"));
        const readmeSrc = path.join(node.pkgDir, "README.md");
        if (fs.existsSync(readmeSrc)) {
          fs.copyFileSync(readmeSrc, path.join(stagingDir, "README.md"));
        }
        const checkSrc = path.join(node.pkgDir, "check.py");
        if (fs.existsSync(checkSrc)) {
          fs.copyFileSync(checkSrc, path.join(stagingDir, "check.py"));
        }
      }

      fs.renameSync(stagingDir, finalStoreDir);
    } catch (err) {
      removeTreeForce(stagingDir);
      if (err instanceof WpkgError) {
        throw err;
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CLOSURE_COPY_FAILED",
        `Failed to copy package ${node.pkgId} (${node.dirName}) into ${finalStoreDir}: ${reason}`,
        { pkgId: node.pkgId, finalStoreDir },
      );
    }

    copiedCount += 1;
    packages.push({
      pkgId: node.pkgId,
      dirName: alloc.dirName,
      role: node.manifest.identity.role,
      status: "copied",
      storeDir: finalStoreDir,
      sourceCaseDir: node.caseDir,
    });
  }

  return CaseCopyResultSchema.parse({
    targetCaseDir,
    targetPkgId: targetMatch.pkgId,
    copiedCount,
    reusedCount,
    packages,
  });
}
