import fs from "node:fs";
import path from "node:path";
import { DoctorReportSchema, type DoctorFinding, type DoctorReport } from "../schemas/doctor.ts";
import type { DeliveryDispatch } from "../schemas/delivery.ts";
import {
  parseSpecYaml,
  type PackageHashes,
  type PackageIdentity,
  type PackageManifest,
  type PackageRole,
  type Sha256Prefixed,
  type SpecImpl,
  type TreeEntry,
} from "../schemas/package.ts";
import { readSlotSnapshot } from "./current-slot.ts";
import { readDeliveryYaml, toPosixRelPath } from "./delivery.ts";
import { assertNotFrozenLegacy, LEGACY_DAG_FILENAME } from "./freeze.ts";
import { computePackageHashesAndId, hashFileBytes, sha256Prefixed, shouldIgnoreScriptEntry } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { lineageDepth } from "./lineage.ts";
import { treesEqual } from "./store.ts";
import { readStoreManifest } from "./store-ref.ts";

const storeNamePattern = /^[a-z0-9][a-z0-9-]{0,23}-([0-9a-f]{8}|[0-9a-f]{12}|[0-9a-f]{16}|[0-9a-f]{64})$/;
const caseNamePattern = /^\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*$/;

type Finding = Omit<DoctorFinding, "path" | "severity"> & { severity?: DoctorFinding["severity"] };
type ReportFinding = (entryPath: string, finding: Finding) => void;

interface StorePackage {
  readonly dir: string;
  readonly manifest: PackageManifest;
  readonly computedId: Sha256Prefixed;
}

function lstat(entry: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(entry);
  } catch (error) {
    if ((error instanceof Error) && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function directory(entry: string, report: ReportFinding, required = false): boolean {
  const stat = lstat(entry);
  if (stat?.isDirectory()) return true;
  if (stat || required) report(entry, { code: "UNSAFE_ENTRY", message: "Expected an ordinary directory (not a link)." });
  return false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jsonHash(value: unknown): Sha256Prefixed {
  return sha256Prefixed(jcsStringify(value));
}

/** Compare authored fields only: resolved commits and lockfiles are evidence, not live dependencies. */
function comparableImpl(spec: SpecImpl, resolved: PackageIdentity["impl"]) {
  const raw = spec.runtime;
  const sealed = resolved.runtime;
  const runtime = sealed.kind === "system"
    ? { kind: sealed.kind, name: sealed.name, version: sealed.version }
    : {
        kind: sealed.kind,
        repo_id: sealed.repo_id,
        ...(raw.kind !== "system" && raw.commit !== undefined
          ? { commit: sealed.git_commit.startsWith(raw.commit) ? raw.commit : sealed.git_commit }
          : {}),
        ...(sealed.kind === "repo" && sealed.binary_sha256 !== undefined ? { binary_sha256: sealed.binary_sha256 } : {}),
      };
  if (resolved.mode === "scripted") {
    const { scripts_tree: _tree, ...recipe } = resolved;
    return { ...recipe, runtime };
  }
  return { ...resolved, runtime };
}

function checkSpec(pkg: StorePackage, report: ReportFinding): void {
  const specPath = path.join(pkg.dir, "spec.yaml");
  const identity = pkg.manifest.identity;
  try {
    if (!lstat(specPath)?.isFile()) throw new Error("Expected an ordinary spec.yaml file (not a link).");
    const spec = parseSpecYaml(fs.readFileSync(specPath, "utf8"));
    const expected = jsonHash({ schema: identity.schema, role: identity.role, inputs: identity.inputs, params: identity.params,
      impl: comparableImpl(spec.impl, identity.impl) });
    const raw = spec.impl.runtime;
    const actual = jsonHash({ ...spec, impl: {
      ...spec.impl,
      runtime: raw.kind === "system" ? { ...raw, version: raw.version ?? "unknown" } : raw,
    } });
    if (expected !== actual) report(specPath, { code: "SPEC_MISMATCH", expected, actual, message: "Recipe in spec.yaml differs from the sealed identity." });
  } catch (error) {
    report(specPath, { code: "SPEC_MISMATCH", message: errorMessage(error) });
  }
}

/** Hash only ordinary files reached through ordinary directories. Never follow tree links. */
function checkTree(
  root: string,
  expected: readonly TreeEntry[],
  report: ReportFinding,
  options: { readonly required?: boolean; readonly scripts?: boolean; readonly allowMissing?: boolean } = {},
): void {
  const remaining = new Map<string, TreeEntry>();
  for (const file of expected) {
    if (remaining.has(file.path)) report(root, { code: "INVALID_MANIFEST", message: `Duplicate tree entry: ${file.path}.` });
    remaining.set(file.path, file);
  }
  let intact = true;
  function visit(dir: string, prefix: string): void {
    for (const name of fs.readdirSync(dir).sort()) {
      const filePath = path.join(dir, name);
      const rel = `${prefix}${name}`;
      const stat = lstat(filePath);
      if (options.scripts && shouldIgnoreScriptEntry(name, stat?.isDirectory() === true) && !stat?.isSymbolicLink()) continue;
      if (stat?.isDirectory()) {
        visit(filePath, `${rel}/`);
        continue;
      }
      const entry = remaining.get(rel);
      remaining.delete(rel);
      if (!stat?.isFile()) {
        intact = false;
        report(filePath, { code: "UNSAFE_ENTRY", message: "Tree contains a link or non-regular file; it was not followed." });
      } else if (entry === undefined) {
        intact = false;
        report(filePath, { code: "TREE_FILE_UNEXPECTED", message: "File is not present in the sealed tree." });
      } else {
        const actual = hashFileBytes(filePath);
        if (actual.sha256 !== entry.sha256 || actual.size !== entry.size) {
          intact = false;
          report(filePath, { code: "TREE_FILE_MISMATCH", expected: entry.sha256, actual: actual.sha256,
            message: `File differs from the sealed tree (expected ${entry.size} bytes, found ${actual.size}).` });
        }
      }
    }
  }
  const stat = lstat(root);
  if (stat?.isDirectory()) visit(root, "");
  else if (stat || options.required) {
    report(root, { code: "UNSAFE_ENTRY", message: "Expected an ordinary tree directory (not a link)." });
    return;
  }
  if (remaining.size === 0) return;
  if (options.allowMissing && intact) {
    const files = [...remaining.keys()].sort();
    report(root, { code: "SOURCE_DEHYDRATED", severity: "info",
      message: `Source is dehydrated (pullable): ${files.join(", ")}.`, actual: files.length });
  } else if (!options.allowMissing) {
    for (const [file, entry] of remaining) {
      report(path.join(root, file), { code: "TREE_FILE_MISSING", expected: entry.sha256, actual: null, message: "Sealed file is missing." });
    }
  }
}

function inspectPackage(dir: string, report: ReportFinding): StorePackage | undefined {
  const manifestPath = path.join(dir, "manifest.json");
  let manifest: PackageManifest;
  let recomputed: { readonly pkg_id: Sha256Prefixed; readonly hashes: PackageHashes };
  try {
    if (!lstat(manifestPath)?.isFile()) throw new Error("Expected an ordinary manifest.json file (not a link).");
    manifest = readStoreManifest(dir);
    recomputed = computePackageHashesAndId(manifest.identity);
  } catch (error) {
    report(manifestPath, { code: "INVALID_MANIFEST", message: errorMessage(error) });
    return undefined;
  }
  const { pkg_id: pkgId, identity, hashes, outputs, self_check: check } = manifest;
  const pkgReport: ReportFinding = (entry, finding) => report(entry, { ...finding, pkgId });
  let intact = true;
  for (const key of ["inputs", "spec", "impl"] as const) {
    if (recomputed.hashes[key] === hashes[key]) continue;
    intact = false;
    pkgReport(manifestPath, { code: "MANIFEST_HASH_MISMATCH", expected: recomputed.hashes[key], actual: hashes[key], message: `identity does not match hashes.${key}.` });
  }
  if (recomputed.pkg_id !== pkgId) {
    intact = false;
    pkgReport(manifestPath, { code: "MANIFEST_HASH_MISMATCH", expected: recomputed.pkg_id, actual: pkgId, message: "identity does not match pkg_id." });
  }
  const dirName = path.basename(dir);
  const hex = recomputed.pkg_id.slice(7);
  const suffix = storeNamePattern.exec(dirName)?.[1];
  if (suffix === undefined || !hex.startsWith(suffix) || dirName !== `${manifest.meta.slug}-${suffix}`) {
    pkgReport(dir, { code: "STORE_NAME_MISMATCH", expected: `${manifest.meta.slug}-${hex.slice(0, suffix?.length ?? 8)}`, actual: dirName,
      message: "Store directory name does not match the package slug and identity." });
  }
  const source = identity.role === "source";
  if ((source && identity.source_tree === undefined) || (!source && identity.source_tree !== undefined) || outputs.length === 0 ||
      (identity.source_tree !== undefined && !treesEqual(identity.source_tree, outputs)) ||
      (identity.out_tree !== undefined && !treesEqual(identity.out_tree, outputs)) ||
      (manifest.meta.hermeticity === "impure" && identity.out_tree === undefined)) {
    intact = false;
    pkgReport(manifestPath, { code: "INVALID_MANIFEST", message: "Output records do not match the role or the sealed identity tree." });
  }
  const pkg = { dir, manifest, computedId: recomputed.pkg_id };
  checkSpec(pkg, pkgReport);
  checkTree(path.join(dir, "config"), identity.config_tree, pkgReport);
  checkTree(path.join(dir, "scripts"), identity.impl.mode === "scripted" ? identity.impl.scripts_tree : [], pkgReport,
    { scripts: identity.impl.mode === "scripted" });
  checkTree(path.join(dir, "out"), outputs, pkgReport, { required: !source, allowMissing: source && intact });

  const checkPath = path.join(dir, "check.py");
  const checkStat = lstat(checkPath);
  if (check || checkStat) {
    const actual = checkStat?.isFile() ? hashFileBytes(checkPath).sha256 : null;
    if (!check || check.exit_code !== 0 || actual !== check.script_sha256) {
      pkgReport(checkPath, { code: "SELF_CHECK_MISMATCH", expected: check?.script_sha256 ?? null, actual,
        message: "check.py must be an ordinary file matching a successful self_check receipt." });
    }
  }
  return pkg;
}

function inspectClosure(
  packages: readonly StorePackage[],
  dirByPrefix: ReadonlyMap<string, string>,
  report: ReportFinding,
): void {
  const byId = new Map<Sha256Prefixed, StorePackage>();
  const byDir = new Map<string, StorePackage>();
  for (const pkg of packages) {
    byDir.set(pkg.dir, pkg);
    const id = pkg.manifest.pkg_id;
    const previous = byId.get(id);
    if (previous !== undefined) {
      report(pkg.dir, { code: "DUPLICATE_PACKAGE", pkgId: id, message: `Package ID also occurs in ${path.basename(previous.dir)} in this Store.` });
      if (previous.computedId === id) continue;
    }
    byId.set(id, pkg);
  }
  const visiting = new Set<StorePackage>();
  const depths = new Map<StorePackage, number | null>();
  function depth(pkg: StorePackage): number | null {
    const known = depths.get(pkg);
    if (known !== undefined) return known;
    visiting.add(pkg);
    let maxDepth = 0;
    let complete = true;
    const pkgId = pkg.manifest.pkg_id;
    const manifestPath = path.join(pkg.dir, "manifest.json");
    const { identity } = pkg.manifest;
    for (const slot of Object.keys(identity.inputs).sort()) {
      const input = identity.inputs[slot];
      if (input === undefined) continue;
      let parent = byId.get(input.pkg);
      if (parent === undefined) {
        const hex = input.pkg.slice(7);
        for (const length of [64, 16, 12, 8]) {
          const dir = dirByPrefix.get(hex.slice(0, length));
          if (dir !== undefined) parent = byDir.get(dir);
          if (parent !== undefined) break;
        }
      }
      const edge = { pkgId, slot, expected: input.pkg };
      if (parent === undefined) {
        complete = false;
        report(manifestPath, { ...edge, code: "CLOSURE_PARENT_MISSING", actual: null,
          message: `Input ${slot} has no readable parent manifest in this Case Store.` });
        continue;
      }
      const actualId = parent.manifest.pkg_id !== input.pkg ? parent.manifest.pkg_id : parent.computedId;
      if (actualId !== input.pkg) {
        complete = false;
        report(manifestPath, { ...edge, code: "CLOSURE_PARENT_MISMATCH", actual: actualId,
          message: `Input ${slot} points to a different package identity at ${path.basename(parent.dir)}.` });
        continue;
      }
      if (parent.manifest.identity.role === "verify") {
        complete = false;
        report(manifestPath, { ...edge, code: "CLOSURE_VERIFY_INPUT", actual: actualId,
          message: `Input ${slot} consumes a Verify package, which must be terminal.` });
        continue;
      }
      const subpath = input.path;
      if (subpath !== undefined && !parent.manifest.outputs.some(out => out.path === subpath || out.path.startsWith(`${subpath}/`))) {
        report(manifestPath, { ...edge, code: "CLOSURE_INPUT_PATH_MISSING", actual: actualId,
          message: `Input ${slot} subpath ${subpath} is not present in the parent's output tree.` });
      }
      if (visiting.has(parent)) {
        complete = false;
        report(manifestPath, { ...edge, code: "CLOSURE_CYCLE", actual: actualId, message: `Input ${slot} creates a lineage cycle.` });
        continue;
      }
      const parentDepth = depth(parent);
      if (parentDepth === null) complete = false;
      else maxDepth = Math.max(maxDepth, parentDepth);
    }
    visiting.delete(pkg);
    const result = complete ? lineageDepth(identity.role, maxDepth) : null;
    depths.set(pkg, result);
    if (identity.role === "build" && result !== null && result > 4) {
      report(pkg.dir, { code: "LINEAGE_TOO_DEEP", severity: "advisory", pkgId, expected: 4, actual: result,
        message: `Build depth ${result} exceeds the recommended limit of 4.` });
    }
    return result;
  }
  for (const pkg of packages) depth(pkg);
}

function inspectCase(caseDir: string, report: ReportFinding): StorePackage[] {
  const packages: StorePackage[] = [];
  const store = path.join(caseDir, "store");
  if (directory(store, report, true)) {
    const byPrefix = new Map<string, string>();
    for (const name of fs.readdirSync(store).sort()) {
      const dir = path.join(store, name);
      if (name.startsWith(".staging-")) {
        report(dir, { code: "LEFTOVER_STAGING", message: "Uncommitted Store staging entry remains." });
        continue;
      }
      if (!directory(dir, report, true)) continue;
      const suffix = storeNamePattern.exec(name)?.[1];
      if (suffix !== undefined && !byPrefix.has(suffix)) byPrefix.set(suffix, dir);
      const pkg = inspectPackage(dir, report);
      if (pkg !== undefined) packages.push(pkg);
    }
    inspectClosure(packages, byPrefix, report);
  }
  const drafts = path.join(caseDir, "drafts");
  if (directory(drafts, report, true)) {
    for (const name of fs.readdirSync(drafts).sort()) {
      const draft = path.join(drafts, name);
      if (!directory(draft, report, true)) continue;
      report(draft, { code: "ACTIVE_DRAFT", severity: "advisory", message: "Active unsealed Draft remains; review, seal, or discard it explicitly." });
    }
  }
  return packages;
}

function pathKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function resolveLinkTarget(link: string): string | undefined {
  let raw = fs.readlinkSync(link);
  if (process.platform === "win32") {
    // Junctions may expose the NT namespace prefix; compare their ordinary paths.
    raw = raw.replace(/^(?:\\\\\?\\|\\\?\?\\)UNC\\/i, "\\\\").replace(/^(?:\\\\\?\\|\\\?\?\\)/, "");
  }
  // Do not normalize away intermediate hops that might be nonexistent or links.
  if (path.normalize(raw) !== raw) return undefined;
  return path.resolve(path.dirname(link), raw);
}

interface ProjectLink {
  readonly link: string;
  readonly physicalLink?: string;
  readonly declaredTarget: string;
  readonly pkgId: Sha256Prefixed;
  readonly roles: readonly PackageRole[];
}

function inspectLink(ref: ProjectLink, targets: ReadonlyMap<string, StorePackage>, report: ReportFinding): void {
  const { link, pkgId, declaredTarget } = ref;
  const physicalLink = ref.physicalLink ?? link;
  const expected = { pkgId, expected: pkgId };
  function validTarget(target: string): boolean {
    const pkg = targets.get(pathKey(target));
    if (pkg === undefined || !lstat(path.join(pkg.dir, "out"))?.isDirectory()) {
      report(link, { ...expected, code: "LINK_TARGET_UNREACHABLE", actual: null,
        message: `Target is not a reachable ordinary Store out/ directory with a readable manifest: ${target}.` });
      return false;
    }
    const actual = pkg.manifest.pkg_id === pkgId ? pkg.computedId : pkg.manifest.pkg_id;
    if (actual !== pkgId) {
      report(link, { ...expected, code: "LINK_TARGET_PKG_ID_MISMATCH", actual, message: `Target package identity does not match the link record: ${target}.` });
      return false;
    }
    if (!ref.roles.includes(pkg.manifest.identity.role)) {
      report(link, { pkgId, code: "LINK_TARGET_ROLE_MISMATCH", expected: ref.roles.join(" or "), actual: pkg.manifest.identity.role,
        message: `Target package has the wrong role: ${target}.` });
      return false;
    }
    return true;
  }
  const declaredValid = validTarget(declaredTarget);
  const stat = lstat(physicalLink);
  if (stat === undefined) {
    report(link, { ...expected, code: "LINK_MISSING", actual: null, message: "Recorded directory link is missing." });
  } else if (!stat.isSymbolicLink()) {
    report(link, { ...expected, code: "LINK_NOT_DIRECTORY_LINK", message: "Expected a directory symlink or junction, not a real file or directory." });
  } else {
    const actualTarget = resolveLinkTarget(physicalLink);
    if (actualTarget === undefined) {
      report(link, { ...expected, code: "LINK_TARGET_UNREACHABLE", actual: null,
        message: "Link target contains noncanonical traversal components; it was not followed." });
    } else if (pathKey(actualTarget) !== pathKey(declaredTarget) && validTarget(actualTarget) && declaredValid) {
      report(link, { pkgId, code: "LINK_TARGET_PATH_MISMATCH", expected: declaredTarget, actual: actualTarget,
        message: "The link resolves to a different Store copy than recorded." });
    }
  }
}

function inspectBundles(delivery: string, dispatches: readonly DeliveryDispatch[], report: ReportFinding): void {
  const outbound = path.join(delivery, "outbound");
  const outboundStat = lstat(outbound);
  if (outboundStat && !outboundStat.isDirectory()) {
    report(outbound, { code: "UNSAFE_ENTRY", message: "Expected an ordinary outbound/ directory (not a link)." });
    return;
  }
  dispatch: for (const { id, bundle_file: file, bundle_sha256: expected } of dispatches) {
    if (file === undefined && expected === undefined) continue;
    if (file === undefined || expected === undefined) {
      report(path.join(delivery, "delivery.yaml"), { code: "INVALID_LINK_RECORD", message: `Dispatch ${id} needs both bundle_file and bundle_sha256.` });
      continue;
    }
    const archive = path.resolve(delivery, file);
    // Exports to arbitrary --dest locations are not managed by outbound/ Doctor.
    const rel = path.relative(outbound, archive);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    if (!rel) {
      report(archive, { code: "INVALID_LINK_RECORD", message: `Dispatch ${id} must name an archive inside outbound/.` });
      continue;
    }
    let stat: fs.Stats | undefined;
    let entryPath = outbound;
    const lastDir = path.dirname(archive);
    for (const part of rel.split(path.sep)) {
      const leaf = pathKey(entryPath) === pathKey(lastDir);
      entryPath = path.join(entryPath, part);
      stat = lstat(entryPath);
      if (stat === undefined) break;
      if (!leaf && !stat.isDirectory()) {
        report(entryPath, { code: "UNSAFE_ENTRY", message: `Dispatch ${id} passes through a non-directory or link; it was not followed.` });
        continue dispatch;
      }
    }
    if (!stat) {
      report(archive, { code: "BUNDLE_PRUNED", severity: "info", expected, actual: null, message: `Dispatch ${id} outbound bundle is pruned.` });
    } else if (!stat.isFile()) {
      report(archive, { code: "UNSAFE_ENTRY", message: `Dispatch ${id} bundle is not an ordinary file (links are not followed).` });
    } else {
      const actual = hashFileBytes(archive).sha256;
      if (actual !== expected) report(archive, { code: "BUNDLE_HASH_MISMATCH", expected, actual, message: `Dispatch ${id} archive differs from its recorded SHA-256.` });
    }
  }
}

function inspectProjectLinks(projectDir: string, targets: ReadonlyMap<string, StorePackage>, report: ReportFinding): void {
  const deliveries = path.join(projectDir, "deliveries");
  if (directory(deliveries, report)) {
    for (const name of fs.readdirSync(deliveries).sort()) {
      if (name.startsWith(".")) continue;
      const dir = path.join(deliveries, name);
      if (!directory(dir, report, true)) continue;
      const record = path.join(dir, "delivery.yaml");
      try {
        if (!lstat(record)?.isFile()) throw new Error("Expected an ordinary delivery.yaml file (not a link).");
        const delivery = readDeliveryYaml(record);
        inspectLink({ link: path.join(dir, "deliverable"), declaredTarget: path.resolve(dir, delivery.build.relpath),
          pkgId: delivery.build.pkg_id, roles: ["build"] }, targets, report);
        const verification = path.join(dir, "verification");
        const recorded = new Set<string>();
        if (directory(verification, report) || lstat(verification) === undefined) {
          for (const v of delivery.verifications) {
            if (/^[.]|[<>:"/\\|?*\x00-\x1f]/.test(v.name) || v.name.trim() !== v.name || recorded.has(pathKey(v.name))) {
              report(record, { code: "INVALID_LINK_RECORD", message: `Invalid or duplicate verification link name: ${v.name}.` });
              continue;
            }
            recorded.add(pathKey(v.name));
            // Current writers use Delivery-relative paths; repair-links also accepts verification-relative paths.
            const fromDelivery = path.resolve(dir, v.relpath);
            const declaredTarget = targets.has(pathKey(fromDelivery)) ? fromDelivery : path.resolve(verification, v.relpath);
            inspectLink({ link: path.join(verification, v.name), declaredTarget, pkgId: v.pkg_id, roles: ["verify"] }, targets, report);
          }
          if (lstat(verification)?.isDirectory()) {
            for (const child of fs.readdirSync(verification).sort()) {
              if (!recorded.has(pathKey(child))) report(path.join(verification, child), { code: "INVALID_LINK_RECORD", message: "Verification has no delivery record." });
            }
          }
        }
        inspectBundles(dir, delivery.dispatches, report);
      } catch (error) {
        report(record, { code: "INVALID_LINK_RECORD", message: errorMessage(error) });
      }
    }
  }
  const registry = path.join(projectDir, "registry");
  if (!directory(registry, report)) return;
  const current = path.join(registry, "current");
  if (!directory(current, report)) return;
  for (const name of fs.readdirSync(current).sort()) {
    if (name.startsWith(".")) continue;
    const dir = path.join(current, name);
    const record = path.join(dir, "slot.yaml");
    try {
      const snapshot = readSlotSnapshot(dir);
      if (snapshot === undefined) throw new Error("Expected an ordinary Current Slot or managed generation pointer.");
      const { storage, slotData: slot } = snapshot;
      const out = path.join(dir, "out");
      if (storage.moved) report(out, { code: "LINK_TARGET_PATH_MISMATCH", message: "The Current Slot's junction is stale after a Project move. Run project repair-links." });
      inspectLink({ link: out, physicalLink: path.join(storage.dir, "out"), declaredTarget: path.resolve(dir, slot.pkg_relpath), pkgId: slot.pkg_id, roles: ["build", "source"] }, targets, report);
    } catch (error) {
      report(record, { code: "INVALID_LINK_RECORD", message: errorMessage(error) });
    }
  }
}

export function diagnose(scope: DoctorReport["scope"], scopeDir: string, cwd: string): DoctorReport {
  const findings: DoctorFinding[] = [];
  const report: ReportFinding = (entry, { severity = "blocker", ...finding }) => {
    findings.push({ ...finding, severity, path: toPosixRelPath(scopeDir, entry) || "." });
  };
  if (directory(scopeDir, report, true)) {
    assertNotFrozenLegacy([fs.realpathSync(scopeDir)], cwd);
    if (scope === "case") inspectCase(scopeDir, report);
    else {
      const targets = new Map<string, StorePackage>();
      for (const name of fs.readdirSync(scopeDir).sort()) {
        if (name.startsWith(".") || name === "deliveries" || name === "registry") continue;
        const dir = path.join(scopeDir, name);
        const stat = lstat(dir);
        if (!stat?.isDirectory()) {
          if (caseNamePattern.test(name)) directory(dir, report, true);
          continue;
        }
        if (lstat(path.join(dir, LEGACY_DAG_FILENAME))) continue;
        if (!caseNamePattern.test(name) && !lstat(path.join(dir, "store")) && !lstat(path.join(dir, "drafts"))) continue;
        for (const pkg of inspectCase(dir, report)) targets.set(pathKey(path.join(pkg.dir, "out")), pkg);
      }
      inspectProjectLinks(scopeDir, targets, report);
    }
  }
  return DoctorReportSchema.parse({ scope, scopeDir, readOnly: true, findings });
}
