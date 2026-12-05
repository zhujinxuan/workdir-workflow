import { buildCommand, buildRouteMap } from "@stricli/core";
import { getBlobStatus, pruneBlobs, pullBlobs, pushBlobs } from "../../core/blobs.ts";
import { loadWpkgConfig } from "../../core/config.ts";
import type { WpkgContext } from "../context.ts";

export interface GlobalFlags {
  readonly json: boolean;
  readonly config?: string | undefined;
}

interface BlobPruneFlags extends GlobalFlags {
  readonly budget?: string | undefined;
  readonly case?: string | undefined;
}

export interface CommandSuccess {
  readonly data: unknown;
  readonly humanText: string;
}

export interface SharedGlobalFlagParams {
  readonly json: {
    readonly kind: "boolean";
    readonly brief: string;
    readonly default: boolean;
  };
  readonly config: {
    readonly kind: "parsed";
    readonly parse: (val: string) => string;
    readonly brief: string;
    readonly optional: true;
  };
}

export interface BlobRouteDeps {
  readonly sharedGlobalFlags: SharedGlobalFlagParams;
  readonly runWpkgCommand: (
    ctx: WpkgContext,
    commandName: string,
    fn: () => Promise<CommandSuccess> | CommandSuccess,
  ) => Promise<void>;
}

export function buildBlobRoutes(deps: BlobRouteDeps) {
  const pushCommand = buildCommand<GlobalFlags, [target?: string], WpkgContext>({
    docs: {
      brief: "Push locally cached Source blobs missing on online mirrors",
    },
    parameters: {
      flags: deps.sharedGlobalFlags,
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Optional project name or Case/Project directory path",
            parse: (val: string) => val,
            optional: true,
          },
        ],
      },
    },
    async func(this: WpkgContext, _flags: GlobalFlags, target?: string) {
      await deps.runWpkgCommand(this, "blob push", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const result = pushBlobs({
          config,
          cwd: this.cwd,
          env: this.env,
          ...(target !== undefined ? { target } : {}),
        });
        return {
          data: result,
          humanText: `Pushed blobs (${result.scope}): scanned ${result.scannedBlobs} blob(s), copied ${result.copiedBlobs}, skipped ${result.skippedBlobs} across ${result.onlineMirrors.length} online mirror(s) [${result.onlineMirrors.join(", ")}]`,
        };
      });
    },
  });

  const statusCommand = buildCommand<GlobalFlags, [], WpkgContext>({
    docs: {
      brief: "Report Source Blob Cache usage, mirrors, and dehydration status",
    },
    parameters: {
      flags: deps.sharedGlobalFlags,
      positional: {
        kind: "tuple",
        parameters: [],
      },
    },
    async func(this: WpkgContext) {
      await deps.runWpkgCommand(this, "blob status", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const status = getBlobStatus({
          config,
          cwd: this.cwd,
          env: this.env,
        });
        const mirrorLines = status.mirrors
          .map((m) => `  - ${m.kind}:${m.label} (${m.online ? "online" : "offline"})`)
          .join("\n");
        const humanText = [
          `Blob Cache (${status.workdirsRoot}): ${status.localBytes} / ${status.budgetBytes} bytes (${status.utilizationPercent}%), ${status.localBlobCount} blob(s)`,
          `Online mirrors: ${status.onlineMirrorCount}/${status.configuredMirrorCount}, unsynced blobs: ${status.unsyncedBlobCount}, dehydrated packages: ${status.dehydratedPackageCount} (${status.dehydratedFileCount} file(s))`,
          ...(mirrorLines.length > 0 ? [mirrorLines] : []),
        ].join("\n");
        return {
          data: status,
          humanText,
        };
      });
    },
  });

  const pruneCommand = buildCommand<BlobPruneFlags, [], WpkgContext>({
    docs: {
      brief: "LRU-evict mirror-verified Source blobs over budget",
    },
    parameters: {
      flags: {
        ...deps.sharedGlobalFlags,
        budget: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target cache byte budget (e.g. 10GB, 500MB, 1024B; defaults to config)",
          optional: true,
        },
        case: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Limit dehydration candidates to a specific Case directory",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [],
      },
    },
    async func(this: WpkgContext, flags: BlobPruneFlags) {
      await deps.runWpkgCommand(this, "blob prune", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const result = pruneBlobs({
          config,
          cwd: this.cwd,
          env: this.env,
          ...(flags.budget !== undefined ? { budget: flags.budget } : {}),
          ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
        });
        if (result.advisories.length > 0) {
          this.advisories.push(...result.advisories);
        }
        return {
          data: result,
          humanText: `Blob prune (${result.status}): evicted ${result.evictedBlobs} blob(s) (${result.evictedBytes} bytes), unlinked ${result.unlinkedHardlinks} hardlink(s), remaining ${result.remainingBytes} / ${result.budgetBytes} bytes`,
        };
      });
    },
  });

  const pullCommand = buildCommand<GlobalFlags, [target: string], WpkgContext>({
    docs: {
      brief: "Rehydrate Dehydrated Source packages from online mirrors",
    },
    parameters: {
      flags: deps.sharedGlobalFlags,
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Case directory path or Package reference (<pkg_ref>)",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, _flags: GlobalFlags, target: string) {
      await deps.runWpkgCommand(this, "blob pull", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const result = pullBlobs({
          target,
          config,
          cwd: this.cwd,
          env: this.env,
        });
        return {
          data: result,
          humanText: `Pulled (${result.scope}): rehydrated ${result.packages.length} package(s), pulled ${result.pulledBlobs} blob(s), linked ${result.linkedFiles} file(s) (${result.alreadyHydrated} already hydrated)`,
        };
      });
    },
  });

  return buildRouteMap({
    routes: {
      push: pushCommand,
      pull: pullCommand,
      prune: pruneCommand,
      status: statusCommand,
    },
    docs: { brief: "Manage machine-local Source Blob Cache and configured mirrors" },
  });
}
