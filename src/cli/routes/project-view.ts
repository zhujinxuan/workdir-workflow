import path from "node:path";
import { buildCommand } from "@stricli/core";
import { loadWpkgConfig } from "../../core/config.ts";
import { resolveProjectDir } from "../../core/delivery.ts";
import { ViewerSessionSchema } from "../../schemas/viewer.ts";
import { startViewer } from "../../viewer/server.ts";
import { SHARED_GLOBAL_FLAGS, type GlobalFlags, type WpkgContext } from "../context.ts";
import type { ProjectRouteDeps } from "./project.ts";

interface ViewerFlags extends GlobalFlags {
  readonly port?: number | undefined;
}

const viewerFlags = {
  ...SHARED_GLOBAL_FLAGS,
  port: {
    kind: "parsed",
    brief: "Loopback port (1–65535; defaults to an ephemeral port)",
    optional: true,
    parse: (value: string) => {
      const port = Number(value);
      if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
        throw new Error("--port must be an integer between 1 and 65535.");
      }
      return port;
    },
  },
} as const;

export function buildViewerCommands(runCommand: ProjectRouteDeps["runCommand"]) {
  async function launch(
    ctx: WpkgContext,
    command: "view" | "project view",
    port: number | undefined,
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
