import { buildCommand, type Command } from "@stricli/core";
import { loadWpkgConfig } from "../../core/config.ts";
import { resolveProjectDir } from "../../core/delivery.ts";
import { ViewerSessionSchema } from "../../schemas/viewer.ts";
import { startViewer } from "../../viewer/server.ts";
import { SHARED_GLOBAL_FLAGS, type GlobalFlags, type WpkgContext } from "../context.ts";
import type { ProjectRouteDeps } from "./project.ts";

export function buildProjectViewCommand(runCommand: ProjectRouteDeps["runCommand"]): Command<WpkgContext> {
  return buildCommand<GlobalFlags, [project?: string], WpkgContext>({
    docs: { brief: "Launch the ephemeral read-only local HTTP Viewer" },
    parameters: {
      flags: SHARED_GLOBAL_FLAGS,
      positional: { kind: "tuple", parameters: [{
        brief: "Project name or path (defaults to searching upward from cwd)",
        parse: (value) => value,
        optional: true,
      }] },
    },
    async func(this: WpkgContext, _flags: GlobalFlags, project?: string) {
      const stopped = Promise.withResolvers<void>();
      const stop = () => stopped.resolve();
      let server: Bun.Server<undefined> | undefined;
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        await runCommand(this, "project view", () => {
          const { config, configPath } = loadWpkgConfig(this.configPath, this.env);
          const projectDir = resolveProjectDir(project, this.cwd, config);
          server = startViewer({ projectDir, env: { ...this.env, WPKG_CONFIG: configPath } });
          const url = server.url.href;
          return { data: ViewerSessionSchema.parse({ url }), humanText: `Viewer listening at ${url}` };
        });
        await stopped.promise;
      } finally {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
        await server?.stop(true);
      }
    },
  });
}
