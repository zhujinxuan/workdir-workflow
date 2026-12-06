import { z } from "zod";
import { Sha256PrefixedSchema, type PackageManifest, type Sha256Prefixed } from "../schemas/package.ts";

const FindingPackageSchema = z.object({
  pkgId: Sha256PrefixedSchema,
  roots: z.array(z.string()),
}).strict();
const DivergenceSignalSchema = z.enum(["revised_from_chain", "origin_case_slug"]);
type DivergenceSignal = z.infer<typeof DivergenceSignalSchema>;

export const SlotConsistencyFindingSchema = z.object({
  left: FindingPackageSchema,
  right: FindingPackageSchema,
  signals: z.array(DivergenceSignalSchema),
  outputsEqual: z.boolean(),
  diffSummary: z.object({
    onlyInLeft: z.array(z.string()),
    onlyInRight: z.array(z.string()),
    modified: z.array(z.string()),
  }).strict(),
}).strict();
export type SlotConsistencyFinding = z.infer<typeof SlotConsistencyFindingSchema>;

export interface SlotConsistencyRoot {
  readonly name: string;
  readonly pkgId: Sha256Prefixed;
}

type ProvenanceGroup = Map<Sha256Prefixed, { roots: Set<string>; manifests: Set<PackageManifest> }>;
type ProvenanceGroups = Map<string, ProvenanceGroup>;

interface FindingPair {
  readonly leftId: Sha256Prefixed;
  readonly rightId: Sha256Prefixed;
  readonly leftRoots: Set<string>;
  readonly rightRoots: Set<string>;
  readonly signals: Set<DivergenceSignal>;
  readonly onlyInLeft: Set<string>;
  readonly onlyInRight: Set<string>;
  readonly modified: Set<string>;
}

export function preferredConsistencyCopy<T extends { caseName: string; manifest: PackageManifest }>(
  copies: readonly T[],
  caseName: string,
): T | undefined {
  let origin: T | undefined;
  for (const copy of copies) {
    if (copy.caseName === caseName) return copy;
    if (origin === undefined && copy.caseName === copy.manifest.meta.origin_case) origin = copy;
  }
  return origin ?? copies[0];
}

function compareIds(a: Sha256Prefixed, b: Sha256Prefixed): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function addToGroup(groups: ProvenanceGroups, key: string, name: string, manifest: PackageManifest): void {
  let group = groups.get(key);
  if (group === undefined) groups.set(key, group = new Map());
  const id = manifest.pkg_id;
  const member = group.get(id);
  if (member === undefined) group.set(id, { roots: new Set([name]), manifests: new Set([manifest]) });
  else {
    member.roots.add(name);
    member.manifests.add(manifest);
  }
}

export function analyzeSlotConsistency<Root extends SlotConsistencyRoot>(
  roots: readonly Root[],
  lookup: (id: Sha256Prefixed, root: Root) => PackageManifest | undefined,
): SlotConsistencyFinding[] {
  const revisions: ProvenanceGroups = new Map();
  const origins: ProvenanceGroups = new Map();
  for (const root of roots) {
    // An independently ingested copy can retain the same ID but different
    // provenance. Package and revision lookups both use this root's Case.
    const manifests = new Map<Sha256Prefixed, PackageManifest | undefined>();
    const revisionFamilies = new Map<Sha256Prefixed, Sha256Prefixed>();
    const visited = new Set<Sha256Prefixed>();
    function manifestFor(id: Sha256Prefixed): PackageManifest | undefined {
      if (!manifests.has(id)) manifests.set(id, lookup(id, root));
      return manifests.get(id);
    }
    function revisionFamily(id: Sha256Prefixed): Sha256Prefixed {
      // Trial ancestors identify the family but are not input-closure members.
      // A missing ancestor ID can still link known siblings.
      const traversed: Sha256Prefixed[] = [];
      let ancestor = id;
      while (!revisionFamilies.has(ancestor)) {
        revisionFamilies.set(ancestor, ancestor); // Terminates malformed cycles too.
        traversed.push(ancestor);
        const parent = manifestFor(ancestor)?.meta.revised_from;
        if (parent === undefined) break;
        ancestor = parent;
      }
      const family = revisionFamilies.get(ancestor)!;
      for (const trial of traversed) revisionFamilies.set(trial, family);
      return family;
    }

    const pending = [root.pkgId];
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const manifest = manifestFor(id);
      if (manifest === undefined) continue;
      addToGroup(revisions, revisionFamily(id), root.name, manifest);
      addToGroup(origins, `${manifest.meta.origin_case}\0${manifest.meta.slug}`, root.name, manifest);
      for (const input of Object.values(manifest.identity.inputs)) pending.push(input.pkg);
    }
  }

  const pairs = new Map<string, FindingPair>();
  const outputIndexes = new Map<PackageManifest, Map<string, Sha256Prefixed>>();
  function outputs(manifest: PackageManifest): ReadonlyMap<string, Sha256Prefixed> {
    let index = outputIndexes.get(manifest);
    if (index === undefined) {
      index = new Map();
      for (const output of manifest.outputs) index.set(output.path, output.sha256);
      outputIndexes.set(manifest, index);
    }
    return index;
  }
  function collectPairs(groups: ProvenanceGroups, signal: DivergenceSignal): void {
    for (const group of groups.values()) {
      if (group.size < 2) continue;
      const members = [...group].sort(([a], [b]) => compareIds(a, b));
      for (const [index, [leftId, left]] of members.entries()) {
        for (let j = index + 1; j < members.length; j++) {
          const [rightId, right] = members[j]!;
          const key = `${leftId}/${rightId}`;
          let pair = pairs.get(key);
          if (pair === undefined) {
            pair = {
              leftId, rightId, leftRoots: new Set(), rightRoots: new Set(), signals: new Set(),
              onlyInLeft: new Set(), onlyInRight: new Set(), modified: new Set(),
            };
            pairs.set(key, pair);
          }
          pair.signals.add(signal);
          for (const name of left.roots) pair.leftRoots.add(name);
          for (const name of right.roots) pair.rightRoots.add(name);
          // Compare the snapshots that supplied the signal, not an unrelated
          // copy of either ID. A path differs if any matching snapshots differ.
          for (const leftManifest of left.manifests) {
            const leftOutputs = outputs(leftManifest);
            for (const rightManifest of right.manifests) {
              const rightOutputs = outputs(rightManifest);
              for (const [file, hash] of leftOutputs) {
                const other = rightOutputs.get(file);
                if (other === undefined) pair.onlyInLeft.add(file);
                else if (other !== hash) pair.modified.add(file);
              }
              for (const file of rightOutputs.keys()) if (!leftOutputs.has(file)) pair.onlyInRight.add(file);
            }
          }
        }
      }
    }
  }
  collectPairs(revisions, "revised_from_chain");
  collectPairs(origins, "origin_case_slug");

  return [...pairs.values()]
    .sort((a, b) => compareIds(a.leftId, b.leftId) || compareIds(a.rightId, b.rightId))
    .map(pair => ({
      left: { pkgId: pair.leftId, roots: [...pair.leftRoots].sort() },
      right: { pkgId: pair.rightId, roots: [...pair.rightRoots].sort() },
      signals: [...pair.signals],
      outputsEqual: pair.onlyInLeft.size + pair.onlyInRight.size + pair.modified.size === 0,
      diffSummary: {
        onlyInLeft: [...pair.onlyInLeft].sort(),
        onlyInRight: [...pair.onlyInRight].sort(),
        modified: [...pair.modified].sort(),
      },
    }));
}
