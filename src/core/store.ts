import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import { acquireBlobUseLease } from "./blob-in-use.ts";
import {
  assertRehydrationPaths,
  assertSourceCachePaths,
  getBlobPath,
  materializeBlobHardlink,
  rehydratePackage,
  resolveWorkdirsRoot,
  storeBlobFromFile,
  storeSourceBlobBatch,
  storeVerifiedBlobSnapshot,
  syncManifestBlobsToMirrors,
  unlinkReadOnlySafe,
  type MirrorSyncSummary,
  type OnlineHddMirror,
} from "./blobs.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import {
  allocateShortStoreDirName,
  computePackageHashesAndId,
  createStoreDirAllocator,
  hashDirectoryTree,
  hashFileBytes,
  shouldIgnoreScriptEntry,
} from "./hash.ts";
import { walkPackageLineage } from "./lineage.ts";
import { jcsStringify } from "./jcs.ts";
import { removeDirectoryLink } from "./links.ts";
import {
  assertValidSlug,
  findAllProjectPkgMatches,
  isMissingProjectPackageRef,
  isProjectPackageRef,
  isCaseDirectory,
  listProjectCases,
  locatePackageCase,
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
  SpecYamlSchema,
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

interface SourceIngestTarget {
  readonly slug: string;
  readonly caseOption?: string;
  readonly title?: string;
  readonly cwd: string;
}

export interface IngestSourceInput extends SourceIngestTarget {
  readonly fromPath: string;
  readonly localOnly?: boolean;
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

function assertNotStoreInput(fromPath: string, realPath: string): void {
  for (let dir = realPath; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (path.basename(dir).toLowerCase() === "store" && isCaseDirectory(path.dirname(dir))) {
      throw new WpkgError(
        EXIT_USAGE_OR_FREEZE,
        "INGEST_STORE_PACKAGE",
        `Cannot ingest Store content at ${fromPath} as a Source. Use \`wpkg case copy <pkg_ref>\` to preserve identity and lineage.`,
        { fromPath },
      );
    }
  }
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
  assertNotStoreInput(fromAbs, fs.realpathSync(fromAbs));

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
        assertNotStoreInput(fullPath, fs.realpathSync(fullPath));
        const targetStat = fs.statSync(fullPath);
        isDir = targetStat.isDirectory();
        isFile = targetStat.isFile();
      }
      if (isDir) {
        if (dirent.name.toLowerCase() === "store") assertNotStoreInput(fullPath, fullPath);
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

function unlinkSymlinkEntry(entry: string): void {
  try {
    fs.unlinkSync(entry);
  } catch (err) {
    if (process.platform !== "win32" || !(err instanceof Error && "code" in err && (err.code === "EPERM" || err.code === "EISDIR"))) throw err;
    // Win32 requires RemoveDirectoryW for reparse entries of directory kind.
    removeDirectoryLink(entry);
  }
}

export function removeTreeForce(targetDir: string): void {
  const stat = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (stat === undefined) {
    return;
  }
  if (!stat.isDirectory()) {
    if (stat.isSymbolicLink()) {
      unlinkSymlinkEntry(targetDir);
    } else {
      unlinkReadOnlySafe(targetDir);
    }
    return;
  }
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    const child = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      removeTreeForce(child);
    } else if (entry.isSymbolicLink()) {
      unlinkSymlinkEntry(child);
    } else {
      unlinkReadOnlySafe(child);
    }
  }
  try {
    fs.rmdirSync(targetDir);
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      throw err;
    }
  }
}

interface ResolvedSourceIngestTarget {
  readonly slug: string;
  readonly caseDir: string;
  readonly storeDir: string;
  readonly workdirsRoot: string;
}

function resolveSourceIngestTarget(input: SourceIngestTarget, fromAbs?: string): ResolvedSourceIngestTarget {
  const slug = assertValidSlug(input.slug);
  const frozenCheckTargets = [
    ...(fromAbs === undefined ? [] : [fromAbs]),
    ...(input.caseOption !== undefined ? [path.resolve(input.cwd, input.caseOption)] : []),
  ];
  assertNotFrozenLegacy(frozenCheckTargets, input.cwd);
  const caseDir = resolveCaseDir(input.caseOption, input.cwd);
  const storeDir = path.join(caseDir, "store");
  const workdirsRoot = path.resolve(caseDir, "..", "..");
  return { slug, caseDir, storeDir, workdirsRoot };
}

export function ingestSourcePackage(input: IngestSourceInput): IngestSourceResult {
  const fromAbs = path.resolve(input.cwd, input.fromPath);
  const target = resolveSourceIngestTarget(input, fromAbs);

  const sourceFiles = collectSourceFiles(fromAbs);
  const mirrorConfig = input.localOnly ? undefined : input.config;
  const blobs = storeSourceBlobBatch(target.workdirsRoot, sourceFiles, mirrorConfig, input.env);
  return finishSourceIngest(target, fromAbs, input.title, blobs, mirrorConfig !== undefined);
}

/** Ingest the verified stream into the local CAS without reopening the remote source or syncing mirrors. */
export async function ingestVerifiedSource<T extends Pick<TreeEntry, "sha256" | "size">>(
  input: SourceIngestTarget,
  outputName: string,
  source: string,
  fillSnapshot: (snapshot: string) => Promise<T>,
  expectedSha256: Sha256Prefixed | undefined,
) {
  if (!outputName || outputName === "." || outputName === ".." || /[\\/\x00-\x1f\x7f]/.test(outputName) ||
      (process.platform === "win32" && (/[<>:"|?*]|[ .]$/.test(outputName) || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(outputName)))) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_SOURCE_PATH", "The archive object's basename cannot be used as a local Source filename.", { fromPath: source });
  }
  const target = resolveSourceIngestTarget(input);
  const { verified, alreadyExisted } = await storeVerifiedBlobSnapshot(target.workdirsRoot, fillSnapshot, expectedSha256);
  const ingest = finishSourceIngest(target, source, input.title, {
    sourceTree: [{ path: outputName, sha256: verified.sha256, size: verified.size }],
    newBlobCount: alreadyExisted ? 0 : 1,
    onlineMirrors: [],
  }, false);
  return { verified, ingest };
}

function finishSourceIngest(
  { slug, caseDir, storeDir, workdirsRoot }: ResolvedSourceIngestTarget,
  fromAbs: string,
  title: string | undefined,
  { sourceTree, newBlobCount, onlineMirrors }: {
    readonly sourceTree: TreeEntry[];
    readonly newBlobCount: number;
    readonly onlineMirrors: readonly OnlineHddMirror[];
  },
  syncMirrors: boolean,
): IngestSourceResult {
  const spec = SpecYamlSchema.parse({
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
  });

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
      syncMirrors
        ? syncManifestBlobsToMirrors(workdirsRoot, sourceTree, onlineMirrors)
        : undefined;
    return {
      status: "reused",
      pkgId: pkg_id,
      dirName: alloc.dirName,
      storeDir: alloc.existingMatchPath,
      caseDir,
      workdirsRoot,
      blobCount: sourceTree.length,
      newBlobCount,
      manifest: existingManifest,
      ...(mirrorSync !== undefined ? { mirrorSync, advisories: mirrorSync.advisories } : {}),
    };
  }

  const stagingDir = fs.mkdtempSync(path.join(storeDir, ".staging-"));

  const finalStoreDir = path.join(storeDir, alloc.dirName);
  let manifest: PackageManifest;
  try {
    const stagingOutDir = path.join(stagingDir, "out");
    fs.mkdirSync(stagingOutDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, "spec.yaml"), YAML.stringify(spec), "utf8");

    for (const entry of sourceTree) {
      materializeBlobHardlink(getBlobPath(workdirsRoot, entry.sha256), path.join(stagingOutDir, entry.path));
    }

    if (title !== undefined && title.trim().length > 0) {
      fs.writeFileSync(path.join(stagingDir, "README.md"), `# ${title.trim()}\n`, "utf8");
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
    syncMirrors
      ? syncManifestBlobsToMirrors(workdirsRoot, manifest.outputs, onlineMirrors)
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

export function copyPackageRecipeFiles(srcDir: string, destDir: string): void {
  fs.copyFileSync(path.join(srcDir, "spec.yaml"), path.join(destDir, "spec.yaml"));
  for (const dir of ["config", "scripts"]) {
    const src = path.join(srcDir, dir);
    if (fs.existsSync(src)) copyDirectoryTree(src, path.join(destDir, dir));
  }
  const check = path.join(srcDir, "check.py");
  if (fs.existsSync(check)) fs.copyFileSync(check, path.join(destDir, "check.py"));
}

function specImplMatchesIdentity(spec: SpecYaml["impl"], impl: PackageIdentity["impl"]): boolean {
  const { runtime: declared, ...recipe } = spec;
  const { runtime: resolved, ...execution } = impl;
  if (declared.kind === "system") {
    if (resolved.kind !== "system" || declared.name !== resolved.name ||
        (declared.version ?? "unknown") !== resolved.version) return false;
  } else {
    if (resolved.kind === "system" || resolved.kind !== declared.kind ||
        resolved.repo_id !== declared.repo_id ||
        (declared.commit !== undefined && !resolved.git_commit.startsWith(declared.commit))) return false;
    if (declared.kind === "repo" && resolved.kind === "repo" &&
        declared.binary_sha256 !== resolved.binary_sha256) return false;
  }
  if (execution.mode === "scripted") {
    const { scripts_tree: _, ...scripted } = execution;
    return jcsStringify(recipe) === jcsStringify(scripted);
  }
  return jcsStringify(recipe) === jcsStringify(execution);
}

export function verifySealedPackageIntegrity(pkgDir: string, manifest: PackageManifest): void {
  const recomputed = computePackageHashesAndId(manifest.identity);
  if (
    recomputed.pkg_id !== manifest.pkg_id ||
    recomputed.hashes.inputs !== manifest.hashes.inputs ||
    recomputed.hashes.spec !== manifest.hashes.spec ||
    recomputed.hashes.impl !== manifest.hashes.impl
  ) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CORRUPT_MANIFEST",
      `Package ${manifest.pkg_id} at ${pkgDir} failed manifest identity integrity check.`,
      { pkgId: manifest.pkg_id, pkgDir },
    );
  }

  if (manifest.identity.role !== "source") {
    for (const entry of fs.readdirSync(pkgDir, { withFileTypes: true })) {
      const permitted = entry.isFile()
        ? ["spec.yaml", "manifest.json", "README.md", "check.py"].includes(entry.name)
        : entry.isDirectory() && (entry.name === "config" || entry.name === "out" ||
          (entry.name === "scripts" && manifest.identity.impl.mode === "scripted"));
      if (!permitted) {
        throw new WpkgError(
          EXIT_IO_OR_CORRUPT,
          "CORRUPT_STORE_ENTRY",
          `Unexpected or non-regular package entry ${path.join(pkgDir, entry.name)}.`,
        );
      }
    }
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
  let spec: SpecYaml;
  try {
    spec = parseSpecYaml(fs.readFileSync(specPath, "utf8"));
  } catch (err) {
    if (err instanceof WpkgError) {
      throw new WpkgError(EXIT_IO_OR_CORRUPT, err.code, `Invalid ${specPath}: ${err.message}`, err.details);
    }
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "CORRUPT_STORE_ENTRY", `Invalid ${specPath}: ${reason}`);
  }
  if (
    spec.role !== manifest.identity.role ||
    jcsStringify(spec.inputs) !== jcsStringify(manifest.identity.inputs) ||
    jcsStringify(spec.params) !== jcsStringify(manifest.identity.params) ||
    !specImplMatchesIdentity(spec.impl, manifest.identity.impl)
  ) {
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CORRUPT_MANIFEST",
      `Package ${manifest.pkg_id} at ${pkgDir} has spec.yaml diverging from manifest.json identity.`,
      { pkgId: manifest.pkg_id, pkgDir },
    );
  }

  const configTree = hashDirectoryTree(path.join(pkgDir, "config"), { regularFilesOnly: true });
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
      regularFilesOnly: true,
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

  if (manifest.identity.role === "source") {
    if (manifest.identity.source_tree === undefined || !treesEqual(manifest.outputs, manifest.identity.source_tree)) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_MANIFEST",
        `Source ${manifest.pkg_id} at ${pkgDir} has outputs diverging from its identity tree.`,
        { pkgId: manifest.pkg_id, pkgDir },
      );
    }
  } else {
    const outDir = path.join(pkgDir, "out");
    if (!fs.existsSync(outDir) || !fs.statSync(outDir).isDirectory()) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_STORE_OUTPUT",
        `Package ${manifest.pkg_id} at ${pkgDir} is missing out/ directory.`,
        { pkgId: manifest.pkg_id, pkgDir, outDir },
      );
    }
    const actualOutTree = hashDirectoryTree(outDir, { regularFilesOnly: true });
    if (actualOutTree.length === 0 || !treesEqual(actualOutTree, manifest.outputs) ||
        (manifest.meta.hermeticity === "impure") !== (manifest.identity.out_tree !== undefined) ||
        (manifest.identity.out_tree !== undefined && !treesEqual(actualOutTree, manifest.identity.out_tree))) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_STORE_OUTPUT",
        `Package ${manifest.pkg_id} at ${pkgDir} out/ failed integrity check against manifest.outputs.`,
        { pkgId: manifest.pkg_id, pkgDir },
      );
    }
    const checkPyPath = path.join(pkgDir, "check.py");
    const check = manifest.self_check;
    if (check === undefined ? fs.existsSync(checkPyPath) : (
      check.exit_code !== 0 ||
      !fs.existsSync(checkPyPath) ||
      hashFileBytes(checkPyPath).sha256 !== check.script_sha256
    )) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "CORRUPT_STORE_ENTRY",
        `Package ${manifest.pkg_id} at ${pkgDir} check.py failed self_check sha256 verification.`,
        { pkgId: manifest.pkg_id, pkgDir },
      );
    }
  }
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

export function resolveReusablePackageRef(
  pkgRef: string,
  config: WpkgConfig,
  cwd: string,
  caseDir?: string,
  project?: string,
): CrossCasePackageMatch {
  if (caseDir !== undefined && project === undefined) {
    try {
      return locatePackageCase(resolvePkgRef(caseDir, pkgRef));
    } catch (err) {
      if (!isMissingProjectPackageRef(err)) throw err;
    }
  }
  return resolveAcrossReuseRoots(pkgRef, config, cwd, caseDir, project);
}

function resolveAcrossReuseRoots(
  pkgRef: string,
  config: WpkgConfig,
  cwd: string,
  caseDir?: string,
  project?: string,
): CrossCasePackageMatch {
  const defaultRoot = resolveWorkdirsRoot(config, cwd);
  const caseRoot = caseDir === undefined ? undefined : path.resolve(caseDir, "..", "..");
  try {
    return resolvePkgRefAcrossRoot(defaultRoot, pkgRef, project);
  } catch (err) {
    if (isMissingProjectPackageRef(err) && caseRoot !== undefined && caseRoot !== defaultRoot) {
      return resolvePkgRefAcrossRoot(caseRoot, pkgRef, project);
    }
    throw err;
  }
}

function resolveClosureTarget(input: CopyPackageClosureInput, targetCaseDir: string): CrossCasePackageMatch {
  if (input.fromCaseOption !== undefined) {
    const fromCaseDir = resolveCaseDir(input.fromCaseOption, input.cwd);
    return locatePackageCase(resolvePkgRef(fromCaseDir, input.pkgRef));
  }
  if (input.project === undefined && isProjectPackageRef(input.pkgRef)) {
    return resolveReusablePackageRef(input.pkgRef, input.config, input.cwd, targetCaseDir);
  }
  return resolveAcrossReuseRoots(input.pkgRef, input.config, input.cwd, targetCaseDir, input.project);
}

export function copyPackageClosure(input: CopyPackageClosureInput): CaseCopyResult {
  const env = input.env ?? process.env;
  const targetCaseDir = resolveCaseDir(input.caseOption, input.cwd);
  const targetStoreDir = path.join(targetCaseDir, "store");
  const targetWorkdirsRoot = path.resolve(targetCaseDir, "..", "..");

  const targetMatch = resolveClosureTarget(input, targetCaseDir);
  const topoOrder = walkPackageLineage([targetMatch], (caseDir, pkgId) => {
    try {
      return locatePackageCase(resolvePkgRef(caseDir, pkgId));
    } catch (err) {
      if (!(err instanceof WpkgError && err.code === "PKG_NOT_FOUND")) throw err;
      return resolvePkgRefAcrossRoot(path.resolve(caseDir, "..", ".."), pkgId);
    }
  });

  const allocate = createStoreDirAllocator(targetStoreDir);
  const destinationDigests = new Set<Sha256Prefixed>();
  const plan = [];
  for (const { pkg: node } of topoOrder.values()) {
    const alloc = allocate(node.manifest.meta.slug, node.pkgId);
    const reused = alloc.existingMatchPath !== undefined;
    const finalStoreDir = alloc.existingMatchPath ?? path.join(targetStoreDir, alloc.dirName);
    assertNotFrozenLegacy([finalStoreDir], input.cwd);

    const pkgDir = alloc.existingMatchPath ?? node.pkgDir;
    const manifest = pkgDir === node.pkgDir ? node.manifest : readStoreManifest(pkgDir);
    let hydrationRoot: string | undefined;
    if (manifest.identity.role === "source") {
      hydrationRoot = reused ? targetWorkdirsRoot : path.resolve(node.caseDir, "..", "..");
      assertRehydrationPaths(hydrationRoot, { pkgDir, manifest });
      if (!reused) {
        for (const output of manifest.outputs) destinationDigests.add(output.sha256);
      }
    }
    plan.push({ node, pkgDir, manifest, hydrationRoot, reused, finalStoreDir, dirName: alloc.dirName });
  }
  assertSourceCachePaths(targetWorkdirsRoot, destinationDigests);

  // Keep the hydrated source and destination CAS bytes out of prune until
  // each copy's staging links become visible in the destination Store.
  const digestsByRoot = new Map([[targetWorkdirsRoot, destinationDigests]]);
  for (const { manifest, hydrationRoot } of plan) {
    if (hydrationRoot === undefined) continue;
    let digests = digestsByRoot.get(hydrationRoot);
    if (digests === undefined) digestsByRoot.set(hydrationRoot, digests = new Set());
    for (const { sha256 } of manifest.outputs) digests.add(sha256);
  }
  using sourceUses = new DisposableStack();
  for (const [root, digests] of digestsByRoot) sourceUses.use(acquireBlobUseLease(root, input.cwd, digests));

  const packages: CaseCopyPackage[] = [];
  let copiedCount = 0;
  let reusedCount = 0;

  for (const { node, pkgDir, manifest, hydrationRoot, reused, finalStoreDir, dirName } of plan) {
    verifySealedPackageIntegrity(pkgDir, manifest);
    if (hydrationRoot !== undefined) {
      rehydratePackage(hydrationRoot, { pkgDir, manifest }, input.config, env);
    }
    if (reused) {
      reusedCount += 1;
      packages.push({
        pkgId: node.pkgId,
        dirName,
        role: node.manifest.identity.role,
        status: "reused",
        storeDir: finalStoreDir,
        sourceCaseDir: node.caseDir,
      });
      continue;
    }

    const stagingDir = fs.mkdtempSync(path.join(targetStoreDir, `.staging-${node.manifest.meta.slug}-${process.pid}-`));
    try {
      copyPackageRecipeFiles(node.pkgDir, stagingDir);
      fs.copyFileSync(path.join(node.pkgDir, "manifest.json"), path.join(stagingDir, "manifest.json"));
      const readmeSrc = path.join(node.pkgDir, "README.md");
      if (fs.existsSync(readmeSrc)) fs.copyFileSync(readmeSrc, path.join(stagingDir, "README.md"));
      const sourceOutDir = path.join(node.pkgDir, "out");
      const stagingOutDir = path.join(stagingDir, "out");
      if (node.manifest.identity.role === "source") {
        fs.mkdirSync(stagingOutDir);
        for (const outEntry of node.manifest.outputs) {
          const sourceFile = path.join(sourceOutDir, outEntry.path);
          const blobPath = getBlobPath(targetWorkdirsRoot, outEntry.sha256);
          const targetStat = fs.statSync(blobPath, { throwIfNoEntry: false, bigint: true });
          const sourceStat = targetStat === undefined ? undefined : fs.statSync(sourceFile, { bigint: true });
          if (sourceStat === undefined || sourceStat.ino === 0n ||
              sourceStat.dev !== targetStat?.dev || sourceStat.ino !== targetStat.ino) {
            const stored = storeBlobFromFile(targetWorkdirsRoot, sourceFile);
            if (stored.sha256 !== outEntry.sha256 || stored.size !== outEntry.size) {
              throw new WpkgError(
                EXIT_IO_OR_CORRUPT, "CORRUPT_STORE_OUTPUT", `Source file changed during copy: ${sourceFile}.`,
              );
            }
          }
          materializeBlobHardlink(blobPath, path.join(stagingOutDir, outEntry.path));
        }
      } else {
        copyDirectoryTree(sourceOutDir, stagingOutDir);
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
      dirName,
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
