import fs from "node:fs";
import path from "node:path";
import type { PackageManifest, Sha256Prefixed } from "../schemas/package.ts";
import { listSlotNames, readSlotSnapshot, withCurrentSlotPublicationLock } from "./current-slot.ts";
import { isFrozenLegacyDir } from "./freeze.ts";
import { computePackageHashesAndId } from "./hash.ts";
import { relativeWithin } from "./path-containment.ts";
import { readStoreManifest } from "./store-ref.ts";

export type CurrentSlotBlobProtection =
  | { readonly state: "known"; readonly protectedDigests: ReadonlySet<Sha256Prefixed> }
  | { readonly state: "unknown"; readonly reason: string };

function localDirectory(dir: string): boolean {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (!stat.isDirectory()) throw new Error(`Expected an ordinary directory at '${dir}', not a Link or file.`);
  return true;
}

const storeDigestSuffix = /-([0-9a-f]{64}|[0-9a-f]{16}|[0-9a-f]{12}|[0-9a-f]{8})$/;

/** A read-only, local snapshot for planning. Deletion requires the guarded fresh snapshot below. */
export function readCurrentSlotBlobProtection(workdirsRoot: string): CurrentSlotBlobProtection {
  const protectedDigests = new Set<Sha256Prefixed>();
  try {
    const projects: string[] = [];
    const rootStat = fs.statSync(workdirsRoot, { throwIfNoEntry: false });
    if (rootStat === undefined) return { state: "known", protectedDigests };
    if (!rootStat.isDirectory()) throw new Error(`Expected a Workdirs root directory at '${workdirsRoot}'.`);
    for (const entry of fs.readdirSync(workdirsRoot, { withFileTypes: true })) {
      if (entry.name.toLowerCase() === ".wpkg-blobs") continue;
      const project = path.join(workdirsRoot, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Cannot inspect linked Project path '${project}'.`);
      if (entry.isDirectory() && !isFrozenLegacyDir(project)) projects.push(project);
    }

    const manifests = new Map<string, PackageManifest>();
    const storeNames = new Map<string, string[]>();
    const visited = new Set<string>();
    const visiting = new Set<Sha256Prefixed>();
    let storesAcrossRoot: string[] | undefined;

    function readPackage(pkgDir: string): PackageManifest {
      const cached = manifests.get(pkgDir);
      if (cached !== undefined) return cached;
      if (!localDirectory(pkgDir) || isFrozenLegacyDir(pkgDir) ||
          !fs.lstatSync(path.join(pkgDir, "manifest.json"), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Expected a sealed local Package at '${pkgDir}'.`);
      }
      const manifest = readStoreManifest(pkgDir);
      const { identity, hashes, outputs } = manifest;
      const verified = computePackageHashesAndId(identity);
      const suffix = storeDigestSuffix.exec(path.basename(pkgDir))?.[1];
      if (verified.pkg_id !== manifest.pkg_id || verified.hashes.inputs !== hashes.inputs ||
          verified.hashes.spec !== hashes.spec || verified.hashes.impl !== hashes.impl || suffix === undefined ||
          path.basename(pkgDir) !== `${manifest.meta.slug}-${suffix}` || !manifest.pkg_id.slice(7).startsWith(suffix)) {
        throw new Error(`Package manifest identity mismatch at '${pkgDir}'.`);
      }
      const source = identity.role === "source";
      if (outputs.length === 0 || source !== (identity.source_tree !== undefined) ||
          (source && Object.keys(identity.inputs).length !== 0) ||
          (manifest.meta.hermeticity === "impure" && identity.out_tree === undefined)) {
        throw new Error(`Invalid role or output tree in '${pkgDir}'.`);
      }
      for (const tree of [identity.source_tree, identity.out_tree]) {
        if (tree !== undefined && (tree.length !== outputs.length || tree.some((entry, i) => {
          const out = outputs[i];
          return out === undefined || entry.path !== out.path || entry.sha256 !== out.sha256 || entry.size !== out.size;
        }))) throw new Error(`Sealed output records disagree at '${pkgDir}'.`);
      }
      manifests.set(pkgDir, manifest);
      return manifest;
    }

    function findInStore(store: string, id: Sha256Prefixed): string | undefined {
      let names = storeNames.get(store);
      if (names === undefined) {
        names = fs.readdirSync(store);
        storeNames.set(store, names);
      }
      const hex = id.slice(7);
      let match: string | undefined;
      for (const name of names) {
        const prefix = storeDigestSuffix.exec(name)?.[1];
        if (name.startsWith(".staging-") || prefix === undefined || !hex.startsWith(prefix)) continue;
        const pkgDir = path.join(store, name);
        if (readPackage(pkgDir).pkg_id !== id) continue;
        if (match !== undefined) throw new Error(`Ambiguous Input Package ${id} in '${store}'.`);
        match = pkgDir;
      }
      return match;
    }

    function findInput(store: string, id: Sha256Prefixed): string {
      const local = findInStore(store, id);
      if (local !== undefined) return local;
      // A legitimate Closure Copy in another Case is not ambiguous merely because its ID is shared.
      if (storesAcrossRoot === undefined) {
        storesAcrossRoot = [];
        for (const project of projects) {
          for (const entry of fs.readdirSync(project, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "registry" || entry.name === "deliveries") continue;
            const caseDir = path.join(project, entry.name);
            const candidate = path.join(caseDir, "store");
            if (!isFrozenLegacyDir(caseDir) && localDirectory(candidate) && !isFrozenLegacyDir(candidate)) {
              storesAcrossRoot.push(candidate);
            }
          }
        }
      }
      let match: string | undefined;
      for (const candidate of storesAcrossRoot) {
        if (candidate === store) continue;
        const copy = findInStore(candidate, id);
        if (copy !== undefined && match === undefined) match = copy;
      }
      if (match === undefined) throw new Error(`Missing Input Package ${id} referenced from '${store}'.`);
      return match;
    }

    function visit(pkgDir: string, pkg: PackageManifest): void {
      if (visited.has(pkgDir)) return;
      if (pkg.identity.role === "verify" || visiting.has(pkg.pkg_id)) {
        throw new Error(`Invalid Current Slot lineage at '${pkgDir}'.`);
      }
      visiting.add(pkg.pkg_id);
      if (pkg.identity.role === "source") {
        for (const output of pkg.outputs) protectedDigests.add(output.sha256);
      }
      for (const [name, input] of Object.entries(pkg.identity.inputs)) {
        const inputDir = findInput(path.dirname(pkgDir), input.pkg);
        const dependency = readPackage(inputDir);
        const subpath = input.path;
        if (subpath !== undefined && !dependency.outputs.some((out) => out.path === subpath || out.path.startsWith(`${subpath}/`))) {
          throw new Error(`Missing Input Slot '${name}' path '${subpath}' in '${inputDir}'.`);
        }
        visit(inputDir, dependency);
      }
      visiting.delete(pkg.pkg_id);
      visited.add(pkgDir);
    }

    for (const project of projects) {
      const registry = path.join(project, "registry");
      const current = path.join(registry, "current");
      if (!localDirectory(registry) || !localDirectory(current)) continue;
      if (isFrozenLegacyDir(registry) || isFrozenLegacyDir(current)) {
        throw new Error(`Current Slot container '${current}' is frozen.`);
      }
      for (const name of listSlotNames(current, true)) {
        const slotDir = path.join(current, name);
        const snapshot = readSlotSnapshot(slotDir);
        if (snapshot === undefined) throw new Error(`No exact published Current Slot selection is established at '${slotDir}'.`);
        if (isFrozenLegacyDir(snapshot.storage.dir)) {
          throw new Error(`Current Slot '${slotDir}' is in a frozen directory.`);
        }
        const target = path.resolve(slotDir, snapshot.slotData.pkg_relpath);
        const parts = relativeWithin(project, target)?.split(path.sep);
        if (parts?.length !== 4 || parts[1] !== "store" || parts[3] !== "out") {
          throw new Error(`Current Slot '${slotDir}' has an invalid Project Store target '${target}'.`);
        }
        const pkgDir = path.dirname(target);
        const store = path.dirname(pkgDir);
        const caseDir = path.dirname(store);
        if (!localDirectory(caseDir) || isFrozenLegacyDir(caseDir) || !localDirectory(store) || isFrozenLegacyDir(store)) {
          throw new Error(`Missing or frozen Case Store target '${store}' for Current Slot '${slotDir}'.`);
        }
        const pkg = readPackage(pkgDir);
        if (pkg.pkg_id !== snapshot.slotData.pkg_id || !localDirectory(target) || findInStore(store, pkg.pkg_id) !== pkgDir) {
          throw new Error(`Current Slot '${slotDir}' does not point to its recorded Package ${snapshot.slotData.pkg_id}.`);
        }
        visit(pkgDir, pkg);
      }
    }
    return { state: "known", protectedDigests };
  } catch (error) {
    return { state: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** A digest's synchronous unlink group uses one fresh check while no writer can change any active Slot. */
export function withCurrentSlotBlobPruneGuard(
  workdirsRoot: string, cwd: string, digest: Sha256Prefixed, unlink: () => void,
): { readonly state: "allowed" | "protected" } | { readonly state: "unknown"; readonly reason: string } {
  let acquired = false;
  try {
    return withCurrentSlotPublicationLock(workdirsRoot, cwd, () => {
      acquired = true;
      const protection = readCurrentSlotBlobProtection(workdirsRoot);
      if (protection.state === "unknown") return protection;
      if (protection.protectedDigests.has(digest)) return { state: "protected" };
      unlink();
      return { state: "allowed" };
    });
  } catch (error) {
    if (acquired) throw error;
    return { state: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}
