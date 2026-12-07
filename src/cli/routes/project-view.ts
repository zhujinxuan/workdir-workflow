import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { buildCommand } from "@stricli/core";
import { loadWpkgConfig } from "../../core/config.ts";
import { resolveProjectDir } from "../../core/delivery.ts";
import { WpkgError } from "../../core/exit.ts";
import { EXIT_USAGE_OR_FREEZE } from "../../schemas/cli.ts";
import { ViewerSessionSchema } from "../../schemas/viewer.ts";
import { startViewer } from "../../viewer/server.ts";
import { SHARED_GLOBAL_FLAGS, type GlobalFlags, type WpkgContext } from "../context.ts";
import type { ProjectRouteDeps } from "./project.ts";

interface ViewerFlags extends GlobalFlags {
  readonly port?: number | undefined;
}

const VIEWER_PORT_ENV = "WPKG_VIEWER_PORT";

function parseViewerPort(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : undefined;
}

function parseConfiguredViewerPort(value: string, source: string): number {
  const port = parseViewerPort(value);
  if (port === undefined) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_VIEWER_PORT",
      `${source} must be an integer between 1 and 65535.`,
    );
  }
  return port;
}

function resolveConfiguredViewerPort(configPath: string, env: WpkgContext["env"]): number | undefined {
  const envValue = env[VIEWER_PORT_ENV];
  if (envValue !== undefined) return parseConfiguredViewerPort(envValue, VIEWER_PORT_ENV);

  const dotenvPath = path.join(path.dirname(configPath), ".env");
  let dotenvValue: string | undefined;
  try {
    dotenvValue = parseEnv(fs.readFileSync(dotenvPath, "utf8"))[VIEWER_PORT_ENV];
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_VIEWER_PORT",
      `Failed to read ${VIEWER_PORT_ENV} from ${dotenvPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return dotenvValue === undefined
    ? undefined
    : parseConfiguredViewerPort(dotenvValue, `${VIEWER_PORT_ENV} in ${dotenvPath}`);
}

const viewerFlags = {
  ...SHARED_GLOBAL_FLAGS,
  port: {
    kind: "parsed",
    brief: "Loopback port (1–65535); default: WPKG_VIEWER_PORT in the environment, then config-adjacent .env, then ephemeral",
    optional: true,
    parse: (value: string) => {
      const port = parseViewerPort(value);
      if (port === undefined) throw new Error("--port must be an integer between 1 and 65535.");
      return port;
    },
  },
} as const;

export function buildViewerCommands(runCommand: ProjectRouteDeps["runCommand"]) {
  async function launch(
    ctx: WpkgContext,
    command: "view" | "project view",
    explicitPort: number | undefined,
    project?: string,
  ): Promise<void> {
    const stopped = Promise.withResolvers<void>();
    const stop = () => stopped.resolve();
    let server: Bun.Server<undefined> | undefined;
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await runCommand(ctx, command, () => {
        const { config, configPath } = loadWpkgConfig(ctx.configPath, ctx.env);
        const port = explicitPort ?? resolveConfiguredViewerPort(configPath, ctx.env);
        const defaultRoot = path.resolve(ctx.cwd, config.defaultRoot);
        const { server: activeServer, entryUrl } = startViewer({
          defaultRoot,
          ...(command === "project view"
            ? { projectDir: resolveProjectDir(project, ctx.cwd, { ...config, defaultRoot }) }
            : {}),
          ...(port === undefined ? {} : { port }),
          env: { ...ctx.env, WPKG_CONFIG: configPath },
        });
        server = activeServer;
        const url = entryUrl.href;
        return { data: ViewerSessionSchema.parse({ url }), humanText: `Viewer listening at ${url}` };
      });
      await stopped.promise;
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      await server?.stop(true);
    }
  }

  const view = buildCommand<ViewerFlags, [], WpkgContext>({
    docs: { brief: "Launch the read-only local Viewer at the configured Project index" },
    parameters: {
      flags: viewerFlags,
      positional: { kind: "tuple", parameters: [] },
    },
    func(this: WpkgContext, flags: ViewerFlags) {
      return launch(this, "view", flags.port);
    },
  });

  const projectView = buildCommand<ViewerFlags, [project?: string], WpkgContext>({
    docs: { brief: "Launch the read-only local Viewer at the selected Project" },
    parameters: {
      flags: viewerFlags,
      positional: { kind: "tuple", parameters: [{
        brief: "Project name or path (defaults to searching upward from cwd)",
        parse: (value) => value,
        optional: true,
      }] },
    },
    func(this: WpkgContext, flags: ViewerFlags, project?: string) {
      return launch(this, "project view", flags.port, project);
    },
  });

  return { view, projectView };
}
