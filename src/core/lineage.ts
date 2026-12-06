import { EXIT_IO_OR_CORRUPT, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import type { PackageRole, Sha256Prefixed } from "../schemas/package.ts";
import { WpkgError } from "./exit.ts";
import {
  locatePackageCase,
  resolvePkgRef,
  type CrossCasePackageMatch,
} from "./store-ref.ts";

interface LineageNode {
  readonly pkg: CrossCasePackageMatch;
  readonly depth: number;
}

export function lineageDepth(role: PackageRole, inputDepth: number): number {
  return role === "source" ? 0 : inputDepth + (role === "build" ? 1 : 0);
}

/** Nodes are emitted once, with inputs before the packages that consume them. */
export function walkPackageLineage(
  roots: Iterable<CrossCasePackageMatch>,
  resolveInput = (caseDir: string, pkgId: Sha256Prefixed) =>
    locatePackageCase(resolvePkgRef(caseDir, pkgId)),
): ReadonlyMap<Sha256Prefixed, LineageNode> {
  const visiting = new Set<Sha256Prefixed>();
  const nodes = new Map<Sha256Prefixed, LineageNode>();

  function visit(pkg: CrossCasePackageMatch): number {
    const prior = nodes.get(pkg.pkgId);
    if (prior !== undefined) return prior.depth;
    if (visiting.has(pkg.pkgId)) {
      throw new WpkgError(
        EXIT_IO_OR_CORRUPT,
        "LINEAGE_CYCLE",
        `Cycle detected in input lineage at ${pkg.pkgId} (${pkg.dirName}).`,
        { pkgId: pkg.pkgId, dirName: pkg.dirName },
      );
    }
    visiting.add(pkg.pkgId);
    let max = 0;
    const { identity } = pkg.manifest;
    for (const [slotName, slot] of Object.entries(identity.inputs).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      const cached = nodes.get(slot.pkg);
      const input = cached?.pkg ?? resolveInput(pkg.caseDir, slot.pkg);
      if (input.manifest.identity.role === "verify") {
        throw new WpkgError(
          EXIT_USAGE_OR_FREEZE,
          "VERIFY_TERMINAL_LEAF_VIOLATION",
          `Refused: Verify packages are strict terminal leaves. Package ${pkg.pkgId} slot "${slotName}" references Verify package ${input.pkgId}.`,
          { pkgId: pkg.pkgId, slotName, upstreamPkgId: input.pkgId },
        );
      }
      max = Math.max(max, cached?.depth ?? visit(input));
    }
    visiting.delete(pkg.pkgId);
    const depth = lineageDepth(identity.role, max);
    nodes.set(pkg.pkgId, { pkg, depth });
    return depth;
  }

  for (const pkg of roots) visit(pkg);
  return nodes;
}
