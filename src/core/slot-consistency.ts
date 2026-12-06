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

type FindingPackage = z.infer<typeof FindingPackageSchema>;
interface ClosureMember {
  readonly manifest: PackageManifest;
  readonly names: Set<string>;
}

function compareIds(a: Sha256Prefixed, b: Sha256Prefixed): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function addToGroup(groups: Map<string, FindingPackage[]>, key: string, member: FindingPackage): void {
  const group = groups.get(key);
  if (group === undefined) groups.set(key, [member]);
  else group.push(member);
}

export function analyzeSlotConsistency(
  roots: readonly SlotConsistencyRoot[],
  lookup: (id: Sha256Prefixed) => PackageManifest | undefined,
): SlotConsistencyFinding[] {
  const closure = new Map<Sha256Prefixed, ClosureMember>();
  const missing = new Set<Sha256Prefixed>();
  for (const root of roots) {
    const pending = [root.pkgId];
    while (pending.length > 0) {
      const id = pending.pop()!;
      let member = closure.get(id);
      if (member === undefined) {
        if (missing.has(id)) continue;
        const manifest = lookup(id);
        if (manifest === undefined) {
          missing.add(id);
          continue;
        }
        member = { manifest, names: new Set() };
        closure.set(id, member);
      }
      if (member.names.has(root.name)) continue;
      member.names.add(root.name);
      for (const input of Object.values(member.manifest.identity.inputs)) pending.push(input.pkg);
    }
  }

  const revisions = new Map<string, FindingPackage[]>();
  const origins = new Map<string, FindingPackage[]>();
  const revisionFamilies = new Map<Sha256Prefixed, Sha256Prefixed>();
  for (const id of [...closure.keys()].sort(compareIds)) {
    const { manifest, names } = closure.get(id)!;
    const member = { pkgId: id, roots: [...names].sort() };
    // Follow trial ancestry to identify a family, without adding trial ancestors
    // to the input closure. A missing ancestor ID can still join known siblings.
    const traversed: Sha256Prefixed[] = [];
    let ancestor = id;
    while (!revisionFamilies.has(ancestor)) {
      revisionFamilies.set(ancestor, ancestor); // terminates malformed cycles too
      traversed.push(ancestor);
      const stored = closure.get(ancestor)?.manifest ?? (missing.has(ancestor) ? undefined : lookup(ancestor));
      const parent = stored?.meta.revised_from;
      if (parent === undefined) break;
      ancestor = parent;
    }
    const family = revisionFamilies.get(ancestor)!;
    for (const trial of traversed) revisionFamilies.set(trial, family);
    addToGroup(revisions, family, member);
    addToGroup(origins, `${manifest.meta.origin_case}\0${manifest.meta.slug}`, member);
  }

  const pairs = new Map<string, { left: FindingPackage; right: FindingPackage; signals: DivergenceSignal[] }>();
  function collectPairs(groups: Map<string, FindingPackage[]>, signal: DivergenceSignal): void {
    for (const group of groups.values()) {
      for (const [index, left] of group.entries()) {
        for (let j = index + 1; j < group.length; j++) {
          const right = group[j]!;
          const key = `${left.pkgId}/${right.pkgId}`;
          const known = pairs.get(key);
          if (known === undefined) pairs.set(key, { left, right, signals: [signal] });
          else known.signals.push(signal);
        }
      }
    }
  }
  collectPairs(revisions, "revised_from_chain");
  collectPairs(origins, "origin_case_slug");

  const outputIndexes = new Map<Sha256Prefixed, Map<string, Sha256Prefixed>>();
  function outputs(id: Sha256Prefixed): ReadonlyMap<string, Sha256Prefixed> {
    let index = outputIndexes.get(id);
    if (index === undefined) {
      index = new Map();
      for (const output of closure.get(id)!.manifest.outputs) index.set(output.path, output.sha256);
      outputIndexes.set(id, index);
    }
    return index;
  }

  return [...pairs.values()]
    .sort((a, b) => compareIds(a.left.pkgId, b.left.pkgId) || compareIds(a.right.pkgId, b.right.pkgId))
    .map(({ left, right, signals }) => {
      const leftOutputs = outputs(left.pkgId);
      const rightOutputs = outputs(right.pkgId);
      const onlyInLeft: string[] = [];
      const onlyInRight: string[] = [];
      const modified: string[] = [];
      for (const [file, hash] of leftOutputs) {
        const other = rightOutputs.get(file);
        if (other === undefined) onlyInLeft.push(file);
        else if (other !== hash) modified.push(file);
      }
      for (const file of rightOutputs.keys()) if (!leftOutputs.has(file)) onlyInRight.push(file);
      return {
        left,
        right,
        signals,
        outputsEqual: onlyInLeft.length + onlyInRight.length + modified.length === 0,
        diffSummary: { onlyInLeft: onlyInLeft.sort(), onlyInRight: onlyInRight.sort(), modified: modified.sort() },
      };
    });
}
