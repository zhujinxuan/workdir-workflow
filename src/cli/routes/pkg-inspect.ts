import { buildCommand } from "@stricli/core";
import { loadWpkgConfig } from "../../core/config.ts";
import { walkPackageLineage } from "../../core/lineage.ts";
import { verifyPackageRecords } from "../../core/record-project.ts";
import { resolveReusablePackageRef } from "../../core/store.ts";
import { findCaseAncestor, resolveCaseDir } from "../../core/store-ref.ts";
import {
  PackageDiffResultSchema,
  PackageTraceResultSchema,
  type PackageDiffResult,
  type PackageManifest,
} from "../../schemas/package.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

interface InspectionFlags extends GlobalFlags {
  readonly case?: string | undefined;
  readonly project?: string | undefined;
}

interface VerifyFlags extends GlobalFlags {
  readonly case?: string | undefined;
  readonly writersStopped: boolean;
  readonly writebackDrained: boolean;
  readonly directVerified: boolean;
}

const inspectionFlags = {
  ...SHARED_GLOBAL_FLAGS,
  case: {
    kind: "parsed",
    parse: (value: string) => value,
    brief: "Prefer package references from this Case (defaults to searching upward from cwd)",
    optional: true,
  },
  project: {
    kind: "parsed",
    parse: (value: string) => value,
    brief: "Restrict package references to this project under the workdirs root",
    optional: true,
  },
} as const;

function packageResolver(ctx: WpkgContext, flags: InspectionFlags) {
  const { config } = loadWpkgConfig(ctx.configPath, ctx.env);
  const caseDir = flags.case === undefined ? findCaseAncestor(ctx.cwd) : resolveCaseDir(flags.case, ctx.cwd);
  return (ref: string) => resolveReusablePackageRef(ref, config, ctx.cwd, caseDir, flags.project);
}

function diffManifests(a: PackageManifest, b: PackageManifest): PackageDiffResult {
  const sections: PackageDiffResult["sections"] = {};
  if (a.hashes.inputs !== b.hashes.inputs) {
    const inputs = ({ identity }: PackageManifest) => ({
      inputs: identity.inputs,
      ...(identity.source_tree !== undefined ? { source_tree: identity.source_tree } : {}),
    });
    sections.inputs = { a: inputs(a), b: inputs(b) };
  }
  if (a.hashes.spec !== b.hashes.spec) {
    const spec = ({ identity }: PackageManifest) => ({ params: identity.params, config_tree: identity.config_tree });
    sections.spec = { a: spec(a), b: spec(b) };
  }
  if (a.hashes.impl !== b.hashes.impl) {
    sections.impl = { a: a.identity.impl, b: b.identity.impl };
  }
  return PackageDiffResultSchema.parse({ pkgA: a.pkg_id, pkgB: b.pkg_id, sections });
}

export function buildPkgInspectionCommands(
  runCommand: (ctx: WpkgContext, commandName: string, fn: () => CommandSuccess) => Promise<void>,
) {
  const diff = buildCommand<InspectionFlags, [pkgA: string, pkgB: string], WpkgContext>({
    docs: { brief: "Compare package inputs, spec, and implementation using manifest hashes" },
    parameters: {
      flags: inspectionFlags,
      positional: {
        kind: "tuple",
        parameters: [
          { brief: "First Package reference", parse: (value: string) => value },
          { brief: "Second Package reference", parse: (value: string) => value },
        ],
      },
    },
    async func(this: WpkgContext, flags: InspectionFlags, pkgA: string, pkgB: string) {
      await runCommand(this, "pkg diff", () => {
        const resolve = packageResolver(this, flags);
        const data = diffManifests(resolve(pkgA).manifest, resolve(pkgB).manifest);
        const changes = Object.entries(data.sections).map(([section, comparison]) =>
          `${section}:\n${JSON.stringify(comparison, null, 2)}`);
        const summary = data.pkgA === data.pkgB
          ? "Same Package identity."
          : "Package identities differ outside inputs, spec, and implementation.";
        return {
          data,
          humanText: `${data.pkgA} vs ${data.pkgB}\n${changes.length > 0 ? changes.join("\n") : summary}`,
        };
      });
    },
  });

  const trace = buildCommand<InspectionFlags, [pkgRef: string], WpkgContext>({
    docs: { brief: "Trace a Package's upstream inputs, compute depth, and hermeticity" },
    parameters: {
      flags: inspectionFlags,
      positional: {
        kind: "tuple",
        parameters: [{ brief: "Package reference to trace", parse: (value: string) => value }],
      },
    },
    async func(this: WpkgContext, flags: InspectionFlags, pkgRef: string) {
      await runCommand(this, "pkg trace", () => {
        const root = packageResolver(this, flags)(pkgRef);
        const lineage = walkPackageLineage([root]);
        const data = PackageTraceResultSchema.parse({
          rootPkgId: root.pkgId,
          nodes: Array.from(lineage.values(), ({ pkg, depth }) => ({
            pkgId: pkg.pkgId,
            dirName: pkg.dirName,
            role: pkg.manifest.identity.role,
            depth,
            hermeticity: pkg.manifest.meta.hermeticity,
            inputs: pkg.manifest.identity.inputs,
          })).reverse(),
        });
        return {
          data,
          humanText: data.nodes.map((node) => [
            `${node.dirName} ${node.pkgId} [${node.role}, depth ${node.depth}, ${node.hermeticity}]`,
            ...Object.entries(node.inputs).map(([slot, input]) => `  ${slot} <- ${input.pkg}`),
          ].join("\n")).join("\n"),
        };
      });
    },
  });

  const verify = buildCommand<VerifyFlags, [pkgRef: string], WpkgContext>({
    docs: { brief: "Verify the original local closure and record observed v5 bindings without running Recipes" },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        case: { ...inspectionFlags.case, brief: "Exact Case to inspect (default: search upward from cwd)" },
        writersStopped: { kind: "boolean", default: false, brief: "Confirm legacy writers are stopped across this Workdirs root" },
        writebackDrained: { kind: "boolean", default: false, brief: "Confirm pending legacy mount writes have drained" },
        directVerified: { kind: "boolean", default: false, brief: "Confirm the affected scope is known and all affected objects were checked directly, not through the mount" },
      },
      positional: {
        kind: "tuple",
        parameters: [{ brief: "Package ID, prefix, Store directory name, current:<slot>, or delivery:<folder>", parse: (value: string) => value }],
      },
    },
    async func(this: WpkgContext, flags: VerifyFlags, pkgRef: string) {
      await runCommand(this, "pkg verify", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const data = verifyPackageRecords({ ...flags, config, cwd: this.cwd, pkgRef });
        return {
          data,
          humanText: [
            `Observed local bindings at ${data.observedAt} (not proof of earlier history or publication).`,
            ...data.records.map(item => `${item.caseDir} / ${item.dirName}: ${item.pkgId} -> ${item.recordId}`),
            ...data.references.map(item => `${item.kind}:${item.name} -> ${item.recordId}`),
            ...data.issues.map(item => `Blocked ${item.chain.join(" -> ")}: ${item.message}`),
            ...data.unchecked.map(item => `Unchecked ${item.chain.join(" -> ")}: ${item.message}`),
            `Observation: ${data.observationPath}`,
          ].join("\n"),
        };
      });
    },
  });

  return { diff, trace, verify };
}
