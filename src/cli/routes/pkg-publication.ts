import { buildCommand } from "@stricli/core";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { loadWpkgConfig } from "../../core/config.ts";
import { WpkgError } from "../../core/exit.ts";
import { checkPublication, type ClosureReport } from "../../core/publication-closure.ts";
import { acceptPush, checkPushTarget, pushStatus, runPush } from "../../core/publication-push.ts";
import { publicationRemote } from "../../core/publication-remote.ts";
import { resolveCaseDir } from "../../core/store-ref.ts";
import { EXIT_USAGE_OR_FREEZE } from "../../schemas/exit-code.ts";
import { Sha256PrefixedSchema } from "../../schemas/package.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

interface PushFlags extends GlobalFlags {
  readonly case?: string | undefined;
  readonly resume?: string | undefined;
  readonly status?: string | undefined;
  readonly background: boolean;
}

const START_ROUND = "WPKG_PUSH_START_ROUND";
async function launchPush(ctx: WpkgContext, config: string, roundId: string, first: boolean) {
  const entry = fileURLToPath(new URL("../wpkg.ts", import.meta.url));
  const child = spawn(process.execPath, [entry, "pkg", "push", "--resume", roundId, "--config", config], {
    cwd: ctx.cwd, env: { ...ctx.env, [START_ROUND]: first ? roundId : undefined },
    detached: true, stdio: "ignore", windowsHide: true,
  });
  await once(child, "spawn");
  child.unref();
  return child.pid!;
}
interface ExactFlags extends GlobalFlags { readonly host?: string | undefined }
interface CheckFlags extends ExactFlags { readonly metadataOnly: boolean }
interface FetchFlags extends ExactFlags { readonly path: string; readonly to: string }

const parse = (value: string) => value;
const exactFlags = { ...SHARED_GLOBAL_FLAGS,
  host: { kind: "parsed", parse, optional: true, brief: "Exact source host (otherwise probe allowed sources)" },
} as const;
const positional = { kind: "tuple", parameters: [
  { parse, brief: "Full sha256: Package ID" }, { parse, brief: "Full sha256: Record ID" },
] } as const;

function result(data: ClosureReport) {
  return { data, humanText: [
    ...data.records.map(item => {
      const display = item.display;
      const title = display?.title !== null ? JSON.stringify(display?.title) : display.reason ?? display.status;
      return `${item.role} ${item.hostId} ${item.pkgId} ${item.recordId}: ${item.history}, recovery ${item.current} at ${item.checkedAt}` +
        (display ? `; title: ${title}` : "");
    }),
    ...(data.destination ? [`Verified file: ${data.destination}`] : []),
    ...(data.outputs ?? []).map(entry => `${entry.sha256} ${entry.size} ${entry.path}`),
  ].join("\n") };
}

export function buildPkgPublicationCommands(
  runCommand: (ctx: WpkgContext, name: string, fn: () => Promise<CommandSuccess>) => Promise<void>,
) {
  const push = buildCommand<PushFlags, [pkgRef?: string], WpkgContext>({
    docs: { brief: "Publish the configured workdirs root once, or select one pinned Package and its actual inputs" },
    parameters: {
      flags: { ...SHARED_GLOBAL_FLAGS,
        case: { kind: "parsed", parse, optional: true, brief: "Case for an explicit Package only (defaults to cwd ancestor)" },
        background: { kind: "boolean", default: false, brief: "Accept this one round without waiting for completion" },
        resume: { kind: "parsed", parse, optional: true, brief: "Retry recorded selections only, by round ID" },
        status: { kind: "parsed", parse, optional: true, brief: "Read local progress by round ID or latest" },
      },
      positional: { kind: "tuple", parameters: [{ parse, optional: true, brief: "One Package ID, unique prefix or Store directory name" }] },
    },
    async func(this: WpkgContext, flags, pkgRef) {
      await runCommand(this, "pkg push", async () => {
        if ([flags.resume, flags.status, pkgRef].filter(value => value !== undefined).length > 1 ||
            (flags.case !== undefined && pkgRef === undefined) || (flags.status !== undefined && flags.background) ||
            [flags.resume, flags.status, pkgRef].some(value => value === "")) {
          throw new WpkgError(EXIT_USAGE_OR_FREEZE, "PUSH_SCOPE_CONFLICT", "Choose root, one Package [--case], --resume <id>, or --status <id|latest>.");
        }
        const { config, configPath } = loadWpkgConfig(this.configPath, this.env);
        const execute = async () => {
          if (flags.status !== undefined) return pushStatus(config, this.cwd, flags.status);
          const remote = publicationRemote(config, this.env, true);
          const first = flags.resume === undefined || this.env[START_ROUND] === flags.resume;
          const { intent, selected } = flags.resume === undefined
            ? acceptPush(remote, this.cwd, pkgRef === undefined ? undefined : { caseDir: resolveCaseDir(flags.case, this.cwd), pkgRef })
            : { intent: checkPushTarget(remote, this.cwd, flags.resume), selected: undefined };
          if (flags.background) {
            const pid = await launchPush(this, configPath, intent.roundId, first);
            return { roundId: intent.roundId, scope: intent.scope, root: intent.root, target: intent.target, state: "accepted", pid };
          }
          return runPush(remote, intent, first, selected);
        };
        const data = await execute();
        const lines = [`Push ${data.roundId} (${data.scope}): ${data.state}.`];
        if ("records" in data) {
          lines.push(...data.records.map(item => `${item.hostId} ${item.pkgId} ${item.recordId}: ${item.state}; recovery ${item.current ?? "unchecked"}${item.reason ? ` (${item.reason})` : ""}`),
            ...data.issues.map(item => `${item.path}: ${item.message}`), ...data.unscanned.map(dir => `Unscanned: ${dir}`),
            `Publication coverage: ${data.fullCoverage ? "complete" : "incomplete"}.`);
          for (const sync of [...(data.catalogs ?? []), ...(data.titleSync ?? [])]) {
            if (sync && typeof sync === "object" && "status" in sync && ["failed", "conflict", "stale"].includes(String(sync.status))) {
              lines.push(`Metadata sync: ${JSON.stringify(sync)}`);
            }
          }
        } else lines.push(`Inspect with wpkg pkg push --status ${data.roundId}.`);
        return { data, humanText: lines.join("\n") };
      });
    },
  });
  const read = async (ctx: WpkgContext, flags: CheckFlags | FetchFlags, pkgId: string, recordId: string) => {
    const { config } = loadWpkgConfig(ctx.configPath, ctx.env);
    if (!Sha256PrefixedSchema.safeParse(pkgId).success || !Sha256PrefixedSchema.safeParse(recordId).success || flags.host === "") {
      throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_EXACT_RECORD", "Supply full sha256: Package and Record IDs, and a non-empty host if specified.");
    }
    if (flags.host && config.packageRemote && !config.packageRemote.sources.includes(flags.host)) {
      throw new WpkgError(EXIT_USAGE_OR_FREEZE, "PACKAGE_HOST_NOT_ALLOWED", "Source not in packageRemote.sources.");
    }
    const selected = { pkgId, recordId, ...(flags.host ? { hostId: flags.host } : {}) };
    const options = "path" in flags ? { fetch: { path: flags.path, destination: flags.to, cwd: ctx.cwd } } : { metadataOnly: flags.metadataOnly };
    return result(await checkPublication(publicationRemote(config, ctx.env), selected, options));
  };
  const check = buildCommand<CheckFlags, [pkgId: string, recordId: string], WpkgContext>({
    docs: { brief: "Check publication history and independently verify the exact record" },
    parameters: { positional, flags: { ...exactFlags,
      metadataOnly: { kind: "boolean", default: false, brief: "List verified recovery metadata without reading outputs" },
    } },
    async func(this: WpkgContext, flags, pkgId, recordId) {
      await runCommand(this, "pkg check", () => read(this, flags, pkgId, recordId));
    },
  });
  const fetch = buildCommand<FetchFlags, [pkgId: string, recordId: string], WpkgContext>({
    docs: { brief: "Fetch one verified output file, not a Store entry" },
    parameters: { positional, flags: { ...exactFlags,
      path: { kind: "parsed", parse, brief: "Exact Manifest path relative to out/" },
      to: { kind: "parsed", parse, brief: "New destination file (parent must exist)" },
    } },
    async func(this: WpkgContext, flags, pkgId, recordId) {
      await runCommand(this, "pkg fetch", () => read(this, flags, pkgId, recordId));
    },
  });
  return { push, check, fetch };
}
