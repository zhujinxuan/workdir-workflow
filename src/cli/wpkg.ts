#!/usr/bin/env bun
import path from "node:path";
import {
  buildApplication,
  buildCommand,
  buildRouteMap,
  run,
  type StricliProcess,
} from "@stricli/core";
import { takeBlobCacheGrowthAdvisories } from "../core/blobs.ts";
import { loadWpkgConfig } from "../core/config.ts";
import { WpkgError, writeErrorOutput, writeSuccessOutput, type OutputStreams } from "../core/exit.ts";
import { assertNotFrozenLegacy } from "../core/freeze.ts";
import { ingestSourcePackage } from "../core/store.ts";
import {
  CliInformationalResultSchema,
  EXIT_IO_OR_CORRUPT,
  EXIT_USAGE_OR_FREEZE,
  type WpkgExitCode,
} from "../schemas/cli.ts";
import { IngestResultSchema } from "../schemas/ingest.ts";
import {
  SHARED_GLOBAL_FLAGS,
  type CommandSuccess,
  type GlobalFlags,
  type WpkgContext,
} from "./context.ts";
import { buildBlobRoutes } from "./routes/blob.ts";
import { buildCaseRoutes } from "./routes/case.ts";
import { buildDoctorCommands } from "./routes/doctor.ts";
import { buildPkgDraftRoutes, buildPkgSealCommand } from "./routes/pkg-draft.ts";
import { buildPkgInspectionCommands } from "./routes/pkg-inspect.ts";
import { buildProjectRoutes } from "./routes/project.ts";
import { buildViewerCommands } from "./routes/project-view.ts";

interface PkgIngestFlags extends GlobalFlags {
  readonly from: string;
  readonly case?: string | undefined;
  readonly title?: string | undefined;
  readonly localOnly: boolean;
}

async function runWpkgCommand(
  ctx: WpkgContext,
  commandName: string,
  fn: () => Promise<CommandSuccess> | CommandSuccess,
): Promise<void> {
  ctx.commandName = commandName;
  try {
    const result = await fn();
    ctx.advisories.push(...takeBlobCacheGrowthAdvisories(() => loadWpkgConfig(ctx.configPath, ctx.env).config));
    writeSuccessOutput(ctx.realStreams, {
      json: ctx.json,
      command: commandName,
      data: result.data,
      humanText: result.humanText,
      advisories: ctx.advisories,
    });
    ctx.handled = true;
  } catch (err) {
    const wpkgErr =
      err instanceof WpkgError
        ? err
        : new WpkgError(
            EXIT_IO_OR_CORRUPT,
            "INTERNAL_ERROR",
            err instanceof Error ? err.message : String(err),
          );
    ctx.caughtError = wpkgErr;
    throw wpkgErr;
  }
}

const { projectDoctor, caseDoctor } = buildDoctorCommands(runWpkgCommand);
const { view, projectView } = buildViewerCommands(runWpkgCommand);

const projectRoutes = buildProjectRoutes({
  runCommand: runWpkgCommand,
  doctorCommand: projectDoctor,
  viewCommand: projectView,
});

const caseRoutes = buildCaseRoutes({
  runCommand: runWpkgCommand,
  doctorCommand: caseDoctor,
});

const pkgDraftRoutes = buildPkgDraftRoutes({ runCommand: runWpkgCommand });

const pkgIngestCommand = buildCommand<PkgIngestFlags, [slug: string], WpkgContext>({
  docs: {
    brief: "Non-destructively ingest raw inputs into a content-addressed Source Package",
  },
  parameters: {
    flags: {
      ...SHARED_GLOBAL_FLAGS,
      from: {
        kind: "parsed",
        parse: (val: string) => val,
        brief: "Source file or directory path to copy-ingest (original files remain untouched)",
      },
      case: {
        kind: "parsed",
        parse: (val: string) => val,
        brief: "Target Case directory (defaults to searching upward from cwd)",
        optional: true,
      },
      title: {
        kind: "parsed",
        parse: (val: string) => val,
        brief: "Optional human-readable README.md H1 title (does not affect pkg_id)",
        optional: true,
      },
      localOnly: {
        kind: "boolean",
        default: false,
        brief: "Ingest locally without contacting mirrors (default: sync to online removable HDD mirrors)",
      },
    },
    positional: {
      kind: "tuple",
      parameters: [
        {
          brief: "Source package slug (ASCII [a-z0-9][a-z0-9-]*, <= 24 chars)",
          parse: (val: string) => val,
        },
      ],
    },
  },
  async func(this: WpkgContext, flags: PkgIngestFlags, slug: string) {
    await runWpkgCommand(this, "pkg ingest", () => {
      const { config } = loadWpkgConfig(this.configPath, this.env);
      const result = ingestSourcePackage({
        slug,
        fromPath: flags.from,
        cwd: this.cwd,
        config,
        env: this.env,
        localOnly: flags.localOnly,
        ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
        ...(flags.title !== undefined ? { title: flags.title } : {}),
      });
      if (flags.localOnly) {
        this.advisories.push("Local-only ingest: mirrors were not contacted.");
      }
      if (result.advisories !== undefined && result.advisories.length > 0) {
        this.advisories.push(...result.advisories);
      }
      const verb = result.status === "reused" ? "Reused existing Source package" : "Ingested Source package";
      return {
        data: IngestResultSchema.parse(result),
        humanText: `${verb} ${result.dirName} (${result.pkgId}) at ${result.storeDir} [${result.blobCount} file(s), ${result.newBlobCount} new blob(s)]`,
      };
    });
  },
});

const pkgRoutes = buildRouteMap({
  routes: {
    ingest: pkgIngestCommand,
    draft: pkgDraftRoutes,
    seal: buildPkgSealCommand({ runCommand: runWpkgCommand }),
    ...buildPkgInspectionCommands(runWpkgCommand),
  },
  docs: { brief: "Package ingestion, Draft lifecycle, Seal, diff, and lineage commands" },
});

const blobRoutes = buildBlobRoutes({ runCommand: runWpkgCommand });

const rootRoutes = buildRouteMap({
  routes: {
    project: projectRoutes,
    case: caseRoutes,
    pkg: pkgRoutes,
    blob: blobRoutes,
    view,
  },
  docs: {
    brief: "workdir package workflow v5 (wpkg) — immutable Store Packages, Source Blob CAS, & Delivery Zone",
    fullDescription: "Browse configured Projects with bun-wpkg view, or open a specific Project with bun-wpkg project view [project]. Both print a loopback URL and accept --port <port>.",
  },
});

const wpkgApp = buildApplication(rootRoutes, {
  name: "wpkg",
  versionInfo: {
    currentVersion: "5.0.0",
  },
  scanner: {
    caseStyle: "allow-kebab-for-camel",
  },
  determineExitCode(exc: unknown): number {
    if (exc instanceof WpkgError) {
      return exc.exitCode;
    }
    return EXIT_IO_OR_CORRUPT;
  },
});

interface ExtractedGlobals {
  readonly json: boolean;
  readonly configPath?: string;
  readonly forwardedArgv: readonly string[];
  readonly parseError?: string;
}

function extractGlobalFlags(argv: readonly string[]): ExtractedGlobals {
  let json = false;
  let configPath: string | undefined;
  const forwardedArgv: string[] = [];
  let afterSeparator = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (afterSeparator) {
      forwardedArgv.push(arg);
      continue;
    }
    if (arg === "--") {
      afterSeparator = true;
      forwardedArgv.push(arg);
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--config") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return {
          json,
          forwardedArgv,
          parseError: "Missing value for --config flag.",
          ...(configPath !== undefined ? { configPath } : {}),
        };
      }
      configPath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      if (value.length === 0) {
        return {
          json,
          forwardedArgv,
          parseError: "Empty value for --config= flag.",
          ...(configPath !== undefined ? { configPath } : {}),
        };
      }
      configPath = value;
      continue;
    }
    forwardedArgv.push(arg);
  }

  return {
    json,
    forwardedArgv,
    ...(configPath !== undefined ? { configPath } : {}),
  };
}

function inferCommandLabel(argv: readonly string[]): string {
  const tokens: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith("-")) {
      break;
    }
    tokens.push(arg);
    if (tokens.length >= 3) {
      break;
    }
  }
  return tokens.length > 0 ? tokens.join(" ") : "wpkg";
}

function toWpkgExitCode(code: number): WpkgExitCode {
  if (code === 0 || code === 1 || code === 2 || code === 3 || code === 4) {
    return code;
  }
  if (code === -4 || code === -5) {
    return EXIT_USAGE_OR_FREEZE;
  }
  return EXIT_IO_OR_CORRUPT;
}

export async function runWpkgCli(
  argv: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly streams?: OutputStreams;
  } = {},
): Promise<WpkgExitCode> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const realStreams: OutputStreams = options.streams ?? {
    stdout: { write: (str: string) => process.stdout.write(str) },
    stderr: { write: (str: string) => process.stderr.write(str) },
  };

  const globals = extractGlobalFlags(argv);
  const commandLabel = inferCommandLabel(globals.forwardedArgv);
  try {
    assertNotFrozenLegacy([], cwd);
  } catch (error) {
    if (!(error instanceof WpkgError)) throw error;
    return writeErrorOutput(realStreams, { json: globals.json, command: commandLabel, error });
  }

  if (globals.parseError !== undefined) {
    const err = new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_USAGE", globals.parseError);
    return writeErrorOutput(realStreams, {
      json: globals.json,
      command: commandLabel,
      error: err,
    });
  }

  let bufferedStdout = "";
  let bufferedStderr = "";

  const stricliProcess: StricliProcess = {
    stdout: {
      write: (str: string) => {
        bufferedStdout += str;
      },
    },
    stderr: {
      write: (str: string) => {
        bufferedStderr += str;
      },
    },
    env: {
      ...env,
      STRICLI_NO_COLOR: "1",
    },
  };

  const context: WpkgContext = {
    process: stricliProcess,
    cwd,
    env,
    json: globals.json,
    realStreams,
    advisories: [],
    commandName: commandLabel,
    handled: false,
    ...(globals.configPath !== undefined ? { configPath: globals.configPath } : {}),
  };

  await run(wpkgApp, globals.forwardedArgv, context);

  if (context.handled) {
    return 0;
  }

  if (context.caughtError !== undefined) {
    return writeErrorOutput(realStreams, {
      json: context.json,
      command: context.commandName,
      error: context.caughtError,
      advisories: context.advisories,
    });
  }

  const rawExit = typeof stricliProcess.exitCode === "number" ? stricliProcess.exitCode : 0;
  if (rawExit === 0) {
    if (globals.json) {
      writeSuccessOutput(realStreams, {
        json: true,
        command: commandLabel,
        data: CliInformationalResultSchema.parse({ text: bufferedStdout }),
        humanText: bufferedStdout,
        advisories: bufferedStderr.length > 0 ? [bufferedStderr] : [],
      });
      return 0;
    }
    if (bufferedStdout.length > 0) {
      realStreams.stdout.write(bufferedStdout);
    }
    if (bufferedStderr.length > 0) {
      realStreams.stderr.write(bufferedStderr);
    }
    return 0;
  }

  const mappedExit = toWpkgExitCode(rawExit);
  const message =
    bufferedStderr.trim() ||
    bufferedStdout.trim() ||
    `Command failed with exit code ${rawExit}`;
  const errorCode = rawExit === -5 ? "UNKNOWN_COMMAND" : "INVALID_USAGE";
  return writeErrorOutput(realStreams, {
    json: globals.json,
    command: commandLabel,
    error: new WpkgError(mappedExit, errorCode, message),
  });
}

if (import.meta.main) {
  const exitCode = await runWpkgCli(process.argv.slice(2));
  process.exit(exitCode);
}
