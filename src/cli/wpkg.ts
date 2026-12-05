#!/usr/bin/env bun
import path from "node:path";
import {
  buildApplication,
  buildCommand,
  buildRouteMap,
  run,
  type Command,
  type StricliProcess,
} from "@stricli/core";
import { createCase } from "../core/case.ts";
import { loadWpkgConfig } from "../core/config.ts";
import { WpkgError, writeErrorOutput, writeSuccessOutput, type OutputStreams } from "../core/exit.ts";
import { assertNotFrozenLegacy } from "../core/freeze.ts";
import { ingestSourcePackage } from "../core/store.ts";
import {
  EXIT_IO_OR_CORRUPT,
  EXIT_PRECONDITION,
  EXIT_USAGE_OR_FREEZE,
  type WpkgExitCode,
} from "../schemas/cli.ts";
import type { WpkgContext } from "./context.ts";

interface CommandSuccess {
  readonly data: unknown;
  readonly humanText: string;
}

interface GlobalFlags {
  readonly json: boolean;
  readonly config?: string | undefined;
}

interface CaseNewFlags extends GlobalFlags {
  readonly project: string;
  readonly root?: string | undefined;
  readonly title?: string | undefined;
}

interface PkgIngestFlags extends GlobalFlags {
  readonly from: string;
  readonly case?: string | undefined;
  readonly title?: string | undefined;
}

const SHARED_GLOBAL_FLAGS = {
  json: {
    kind: "boolean",
    brief: "Emit a single structured JSON document to stdout",
    default: false,
  },
  config: {
    kind: "parsed",
    parse: (val: string) => val,
    brief: "Path to wpkg.config.json (overrides WPKG_CONFIG and default repo config)",
    optional: true,
  },
} as const;

async function runWpkgCommand(
  ctx: WpkgContext,
  commandName: string,
  fn: () => Promise<CommandSuccess> | CommandSuccess,
): Promise<void> {
  ctx.commandName = commandName;
  try {
    assertNotFrozenLegacy([], ctx.cwd);
    const result = await fn();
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

function makeStubCommand(commandName: string, brief: string): Command<WpkgContext> {
  return buildCommand<GlobalFlags, readonly string[], WpkgContext>({
    docs: { brief },
    parameters: {
      flags: SHARED_GLOBAL_FLAGS,
      positional: {
        kind: "array",
        parameter: { parse: (v: string) => v, brief: "Arguments" },
      },
    },
    async func(this: WpkgContext) {
      await runWpkgCommand(this, commandName, () => {
        loadWpkgConfig(this.configPath, this.env);
        throw new WpkgError(
          EXIT_PRECONDITION,
          "NOT_IMPLEMENTED",
          `Command "wpkg ${commandName}" is scaffolded but not yet implemented.`,
          { command: commandName },
        );
      });
    },
  });
}

const caseNewCommand = buildCommand<CaseNewFlags, [slug: string], WpkgContext>({
  docs: {
    brief: "Create a new Case workspace (<root>/<project>/<YYYY-MM-DD>-<slug>/{drafts/, store/})",
  },
  parameters: {
    flags: {
      ...SHARED_GLOBAL_FLAGS,
      project: {
        kind: "parsed",
        parse: (val: string) => val,
        brief: "Target project directory name under workdirs root",
      },
      root: {
        kind: "parsed",
        parse: (val: string) => val,
        brief: "Override defaultRoot from wpkg.config.json",
        optional: true,
      },
      title: {
        kind: "parsed",
        parse: (val: string) => val,
        brief: "Optional human-readable title for the new Case",
        optional: true,
      },
    },
    positional: {
      kind: "tuple",
      parameters: [
        {
          brief: "Case slug (ASCII [a-z0-9][a-z0-9-]*, <= 24 chars)",
          parse: (val: string) => val,
        },
      ],
    },
  },
  async func(this: WpkgContext, flags: CaseNewFlags, slug: string) {
    await runWpkgCommand(this, "case new", () => {
      const { config } = loadWpkgConfig(this.configPath, this.env);
      const rootDir = flags.root ?? config.defaultRoot;
      const created = createCase({
        slug,
        project: flags.project,
        rootDir,
        cwd: this.cwd,
        ...(flags.title !== undefined ? { title: flags.title } : {}),
      });
      return {
        data: created,
        humanText: `Created case ${created.caseName} at ${created.caseDir}`,
      };
    });
  },
});

const projectDeliverRoutes = buildRouteMap({
  routes: {
    create: makeStubCommand("project deliver", "Create a new Delivery bound to a Build package"),
    "attach-verify": makeStubCommand("project deliver attach-verify", "Attach a Verify package to an existing Delivery"),
    pack: makeStubCommand("project deliver pack", "Export a dereferenced outbound archive from a Delivery"),
  },
  defaultCommand: "create",
  docs: { brief: "Create and manage project Deliveries" },
});

const projectSlotRoutes = buildRouteMap({
  routes: {
    set: makeStubCommand("project slot set", "Point a registry/current/<slot> link to a Store Package"),
    list: makeStubCommand("project slot list", "List registry/current slots in a project"),
  },
  docs: { brief: "Manage authoritative Project Registry Current Slots" },
});

const projectRoutes = buildRouteMap({
  routes: {
    deliver: projectDeliverRoutes,
    dispatch: makeStubCommand("project dispatch", "Append an external send event to delivery.yaml"),
    slot: projectSlotRoutes,
    retitle: makeStubCommand("project retitle", "Update display title in README.md H1 or delivery.yaml"),
    "repair-links": makeStubCommand("project repair-links", "Repair missing or stale Delivery and Current Slot links"),
    doctor: makeStubCommand("project doctor", "Read-only integrity check across all Cases, Deliveries, and Slots"),
    view: makeStubCommand("project view", "Launch ephemeral read-only local HTTP Viewer"),
  },
  docs: { brief: "Project-scoped delivery, registry, health, and visualization commands" },
});

const caseRoutes = buildRouteMap({
  routes: {
    new: caseNewCommand,
    copy: makeStubCommand("case copy", "Copy a Package and its transitive inputs closure into a Case Store"),
    doctor: makeStubCommand("case doctor", "Read-only integrity check for a single Case"),
  },
  docs: { brief: "Case-scoped creation, closure copy, and health commands" },
});

const pkgDraftRoutes = buildRouteMap({
  routes: {
    new: makeStubCommand("pkg draft new", "Initialize a new Draft workspace"),
    run: makeStubCommand("pkg draft run", "Execute a Draft recipe and record a Run Witness"),
    list: makeStubCommand("pkg draft list", "List active Drafts in a Case"),
    discard: makeStubCommand("pkg draft discard", "Discard an unsealed Draft"),
  },
  docs: { brief: "Manage temporary single-shot Draft workspaces" },
});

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
      loadWpkgConfig(this.configPath, this.env);
      const result = ingestSourcePackage({
        slug,
        fromPath: flags.from,
        cwd: this.cwd,
        ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
        ...(flags.title !== undefined ? { title: flags.title } : {}),
      });
      const verb = result.status === "reused" ? "Reused existing Source package" : "Ingested Source package";
      return {
        data: result,
        humanText: `${verb} ${result.dirName} (${result.pkgId}) at ${result.storeDir} [${result.blobCount} file(s), ${result.newBlobCount} new blob(s)]`,
      };
    });
  },
});

const pkgRoutes = buildRouteMap({
  routes: {
    ingest: pkgIngestCommand,
    draft: pkgDraftRoutes,
    seal: makeStubCommand("pkg seal", "Validate and atomically seal a Draft into store/"),
    diff: makeStubCommand("pkg diff", "3-way compare two Store Packages via manifest.json"),
    trace: makeStubCommand("pkg trace", "Walk reverse lineage upstream from a Package"),
  },
  docs: { brief: "Package ingestion, Draft lifecycle, Seal, diff, and lineage commands" },
});

const blobRoutes = buildRouteMap({
  routes: {
    push: makeStubCommand("blob push", "Push locally cached Source blobs missing on online mirrors"),
    pull: makeStubCommand("blob pull", "Rehydrate Dehydrated Source packages from online mirrors"),
    prune: makeStubCommand("blob prune", "LRU-evict mirror-verified Source blobs over budget"),
    status: makeStubCommand("blob status", "Report Source Blob Cache usage, mirrors, and dehydration status"),
  },
  docs: { brief: "Manage machine-local Source Blob Cache and configured mirrors" },
});

const rootRoutes = buildRouteMap({
  routes: {
    project: projectRoutes,
    case: caseRoutes,
    pkg: pkgRoutes,
    blob: blobRoutes,
  },
  docs: {
    brief: "workdir package workflow v5 (wpkg) — immutable Store Packages, Source Blob CAS, & Delivery Zone",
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

  if (globals.parseError !== undefined) {
    const err = new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_USAGE", globals.parseError);
    writeErrorOutput(realStreams, {
      json: globals.json,
      command: commandLabel,
      error: err,
    });
    return err.exitCode;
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
    writeErrorOutput(realStreams, {
      json: context.json,
      command: context.commandName,
      error: context.caughtError,
      advisories: context.advisories,
    });
    return context.caughtError.exitCode;
  }

  const rawExit = typeof stricliProcess.exitCode === "number" ? stricliProcess.exitCode : 0;
  if (rawExit === 0) {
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
  writeErrorOutput(realStreams, {
    json: globals.json,
    command: commandLabel,
    error: new WpkgError(mappedExit, errorCode, message),
  });
  return mappedExit;
}

if (import.meta.main) {
  const exitCode = await runWpkgCli(process.argv.slice(2));
  process.exit(exitCode);
}
