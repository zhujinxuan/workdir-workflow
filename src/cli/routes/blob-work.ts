import { buildCommand } from "@stricli/core";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { blobWorkHandlers } from "../../core/blob-work.ts";
import { drainBlobWork } from "../../core/blob-work-queue.ts";
import { resolveWorkdirsRoot } from "../../core/blobs.ts";
import { loadWpkgConfig } from "../../core/config.ts";
import { WpkgError } from "../../core/exit.ts";
import { EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../../schemas/exit-code.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

const CLI_ENTRY = fileURLToPath(new URL("../wpkg.ts", import.meta.url));
const EXPECTED_ROOT_ENV = "WPKG_BLOB_WORK_EXPECTED_ROOT";
const EXPECTED_TASK_ENV = "WPKG_BLOB_WORK_EXPECTED_PRUNE_TASK";

type Env = Readonly<Record<string, string | undefined>>;
interface BlobWorkFlags extends GlobalFlags {
  readonly retry?: string | undefined;
  readonly background: boolean;
}

/** Launch one drain without inheriting foreground handles or waiting for worker I/O. */
export function startBlobWorkInBackground(configPath: string, root: string, cwd: string, env: Env, onlyTask?: string) {
  const { promise, resolve, reject } = Promise.withResolvers<{ state: "started"; pid: number }>();
  const child = spawn(process.execPath, [CLI_ENTRY, "blob", "work", "--config", configPath], {
    cwd, env: { ...env, [EXPECTED_ROOT_ENV]: root, [EXPECTED_TASK_ENV]: onlyTask },
    detached: true, stdio: "ignore", windowsHide: true,
  });
  child.once("error", reject);
  child.once("spawn", () => {
    child.unref();
    resolve({ state: "started", pid: child.pid! });
  });
  return promise;
}

export function buildBlobWorkCommand(
  runCommand: (ctx: WpkgContext, name: string, run: () => Promise<CommandSuccess>) => Promise<void>,
) {
  return buildCommand<BlobWorkFlags, [], WpkgContext>({
    docs: { brief: "Drain durable Source Blob Cache work on demand" },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        retry: { kind: "parsed", parse: (value: string) => value, optional: true, brief: "Run only this task ID; explicitly read back a prior upload" },
        background: { kind: "boolean", default: false, brief: "Start one detached drain without waiting for it" },
      },
      positional: { kind: "tuple", parameters: [] },
    },
    async func(this: WpkgContext, flags) {
      await runCommand(this, "blob work", async () => {
        if (flags.background && flags.retry !== undefined) {
          throw new WpkgError(EXIT_USAGE_OR_FREEZE, "BLOB_WORK_FLAG_CONFLICT", "Use --retry in a foreground worker to report whether the task can be retried.");
        }
        const { config, configPath } = loadWpkgConfig(this.configPath, this.env);
        const root = resolveWorkdirsRoot(config, this.cwd);
        const expectedRoot = this.env[EXPECTED_ROOT_ENV];
        if (expectedRoot !== undefined && path.relative(expectedRoot, root) !== "") {
          throw new WpkgError(EXIT_PRECONDITION, "BLOB_WORK_ROOT_CHANGED", "The Workdirs root changed before the worker started. Start work from the original root.");
        }
        if (flags.background) {
          const data = await startBlobWorkInBackground(configPath, root, this.cwd, this.env);
          return { data, humanText: `Started a one-shot blob worker (PID ${data.pid}).` };
        }
        const data = await drainBlobWork(root, blobWorkHandlers(config, this.env, this.cwd, root), flags.retry, this.env[EXPECTED_TASK_ENV]);
        if (data.state === "busy") return { data, humanText: "A worker is already active for this Workdirs root." };
        const lines = data.tasks.map(task => `  ${task.taskId} ${task.kind} ${task.sha256 ?? task.key}: ${task.state}${task.error === null ? "" : ` (${task.error.code}: ${task.error.message})`}`);
        return { data, humanText: [`Blob work drained (${data.tasks.length} task(s)).`, ...lines].join("\n") };
      });
    },
  });
}
