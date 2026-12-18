import { buildCommand } from "@stricli/core";
import { loadWpkgConfig } from "../../core/config.ts";
import { discoverPackages, type DiscoveryFilters } from "../../core/publication-discovery.ts";
import { publicationRemote } from "../../core/publication-remote.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

const parse = (value: string) => value;
const optional = { kind: "parsed", parse, optional: true } as const;

export function buildPkgDiscoverCommand(runCommand: (ctx: WpkgContext, name: string, fn: () => Promise<CommandSuccess>) => Promise<void>) {
  return buildCommand<GlobalFlags & DiscoveryFilters, [prefix?: string], WpkgContext>({
    docs: { brief: "Browse published metadata and compare historical results without fetching outputs" },
    parameters: {
      flags: { ...SHARED_GLOBAL_FLAGS,
        host: { ...optional, brief: "One configured source Host (default: all)" },
        record: { ...optional, brief: "Record ID or hexadecimal prefix" },
        project: { ...optional, brief: "Exact original Project" },
        case: { ...optional, brief: "Exact dated Case directory name" },
        role: { ...optional, brief: "source, build or verify" },
        location: { ...optional, brief: "Exact Project/Case/store/directory origin" },
        since: { ...optional, brief: "Sealed at or after this ISO timestamp (include zone)" },
        until: { ...optional, brief: "Sealed at or before this ISO timestamp (include zone)" },
        expand: { kind: "boolean", default: false, brief: "Show all equivalent records, original inputs, output manifests and display titles" },
        offline: { kind: "boolean", default: false, brief: "Use only the last local observations; no network or writes" },
      },
      positional: { kind: "tuple", parameters: [{ parse, optional: true, brief: "Package ID or hexadecimal prefix" }] },
    },
    async func(this: WpkgContext, flags, prefix) {
      await runCommand(this, "pkg discover", async () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const data = await discoverPackages(publicationRemote(config, this.env), this.cwd, flags, prefix);
        const lines = [`${data.target.origin}/${data.target.bucket}/${data.target.prefix}: ${data.matches} record(s) in searched metadata.`];
        for (const source of data.sources) {
          lines.push(`${source.hostId}: ${source.status}, last complete sync ${source.syncedAt ?? "never"}` +
            (source.stale ? `; stale (${source.reason})` : ""));
        }
        if (data.unchecked.length) lines.push(`Not refreshed: ${data.unchecked.join(", ")}`);
        for (const group of data.groups) {
          lines.push(`${group.pkgId}: ${group.results.length} result group(s)`);
          for (const result of group.results) {
            lines.push(`  ${result.resultId ?? "incomplete evidence"}: ${result.count} record(s)`);
            if (result.missing.length) lines.push(`  Missing bindings: ${JSON.stringify(result.missing)}`);
            for (const difference of result.differences) lines.push(`  Difference: ${JSON.stringify(difference)}`);
            for (const item of result.records) {
              lines.push(`  ${item.hostId} ${item.role} ${item.location} ${item.sealedAt} ${item.recordId}`);
              if (flags.expand) lines.push(`  ${JSON.stringify({ display: item.display, inputs: item.inputs, outputs: item.outputs })}`);
            }
          }
        }
        if (data.choiceRequired) lines.push("Choose an exact Host and both IDs; --expand shows all records. Never substitute a different record for a bound reference.");
        lines.push(data.scope);
        return { data, humanText: lines.join("\n") };
      });
    },
  });
}
