import { buildCommand, buildRouteMap, type Command, type RouteMap } from "@stricli/core";
import { loadWpkgConfig } from "../../core/config.ts";
import {
  createDraft,
  discardDraft,
  listDrafts,
  runDraftRecipe,
  sealDraft,
} from "../../core/draft.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

export interface PkgDraftRouteDeps {
  readonly runCommand: (
    ctx: WpkgContext,
    commandName: string,
    fn: () => Promise<CommandSuccess> | CommandSuccess,
  ) => Promise<void>;
}

interface DraftNewFlags extends GlobalFlags {
  readonly role?: string | undefined;
  readonly mode?: string | undefined;
  readonly case?: string | undefined;
  readonly title?: string | undefined;
  readonly from?: string | undefined;
  readonly detach: boolean;
}

interface DraftListFlags extends GlobalFlags {
  readonly case?: string | undefined;
}

interface DraftRefFlags extends GlobalFlags {
  readonly case?: string | undefined;
}

interface DraftRunFlags extends DraftRefFlags {
  readonly check: boolean;
}

export function buildPkgDraftRoutes(deps: PkgDraftRouteDeps): RouteMap<WpkgContext> {
  const draftNewCommand = buildCommand<DraftNewFlags, [slug: string], WpkgContext>({
    docs: {
      brief: "Initialize a new single-shot Draft workspace under <case>/drafts/<slug>-<draft6>/",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        role: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: 'Package role ("build" | "verify", default "build")',
          optional: true,
        },
        mode: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: 'Recipe mode ("hosted" | "scripted", default "hosted")',
          optional: true,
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
          brief: "Optional human-readable README.md H1 title (unhashed)",
          optional: true,
        },
        from: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Seed the Recipe from a sealed Package reference",
          optional: true,
        },
        detach: {
          kind: "boolean",
          brief: "Seed without recording a revised_from connection",
          default: false,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Package slug (ASCII [a-z0-9][a-z0-9-]*, <= 24 chars)",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, flags: DraftNewFlags, slug: string) {
      await deps.runCommand(this, "pkg draft new", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const created = createDraft({
          slug,
          cwd: this.cwd,
          config,
          env: this.env,
          detach: flags.detach,
          ...(flags.from !== undefined ? { from: flags.from } : {}),
          ...(flags.role !== undefined ? { role: flags.role } : {}),
          ...(flags.mode !== undefined ? { mode: flags.mode } : {}),
          ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
          ...(flags.title !== undefined ? { title: flags.title } : {}),
        });
        return {
          data: created,
          humanText: `Created Draft ${created.draftId} (${created.role}/${created.mode}) at ${created.draftDir}`,
        };
      });
    },
  });

  const draftListCommand = buildCommand<DraftListFlags, [], WpkgContext>({
    docs: {
      brief: "List active Drafts in a Case sorted by creation time",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        case: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target Case directory (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [],
      },
    },
    async func(this: WpkgContext, flags: DraftListFlags) {
      await deps.runCommand(this, "pkg draft list", () => {
        loadWpkgConfig(this.configPath, this.env);
        const result = listDrafts({
          cwd: this.cwd,
          ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
        });
        const humanText =
          result.drafts.length === 0
            ? `No active Drafts in ${result.caseDir}`
            : result.drafts
                .map(
                  (d) =>
                    `${d.draft_id} (${d.role ?? "?"}/${d.mode ?? "?"}) created ${d.created_at}`,
                )
                .join("\n");
        return {
          data: result,
          humanText,
        };
      });
    },
  });

  const draftDiscardCommand = buildCommand<DraftRefFlags, [draftRef: string], WpkgContext>({
    docs: {
      brief: "Discard an unsealed Draft immediately",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        case: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target Case directory (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Draft reference (<slug>-<draft6> or unambiguous <slug>)",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, flags: DraftRefFlags, draftRef: string) {
      await deps.runCommand(this, "pkg draft discard", () => {
        loadWpkgConfig(this.configPath, this.env);
        const result = discardDraft({
          draftRef,
          cwd: this.cwd,
          ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
        });
        return {
          data: result,
          humanText: `Discarded Draft ${result.draftId} (${result.draftDir})`,
        };
      });
    },
  });

  const draftRunCommand = buildCommand<DraftRunFlags, [draftRef: string], WpkgContext>({
    docs: {
      brief: "Execute a Draft recipe cleanly into out/ (Hosted or Scripted mode)",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        case: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target Case directory (defaults to searching upward from cwd)",
          optional: true,
        },
        check: {
          kind: "boolean",
          brief: "Run optional check.py self-verification after compute",
          default: false,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Draft reference (<slug>-<draft6> or unambiguous <slug>)",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, flags: DraftRunFlags, draftRef: string) {
      await deps.runCommand(this, "pkg draft run", () => {
        const result = runDraftRecipe({
          draftRef,
          cwd: this.cwd,
          env: this.env,
          check: flags.check,
          ...(this.configPath !== undefined ? { configPath: this.configPath } : {}),
          ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
        });
        const checkNote = result.selfCheck !== undefined ? " [check.py passed]" : "";
        return {
          data: result,
          humanText: `Ran Draft ${result.draftId} (${result.mode}) -> ${result.outputs.length} output file(s) at ${result.outDir}${checkNote}`,
        };
      });
    },
  });

  return buildRouteMap({
    routes: {
      new: draftNewCommand,
      run: draftRunCommand,
      list: draftListCommand,
      discard: draftDiscardCommand,
    },
    docs: { brief: "Manage temporary single-shot Draft workspaces" },
  });
}

export function buildPkgSealCommand(deps: PkgDraftRouteDeps): Command<WpkgContext> {
  return buildCommand<DraftRefFlags, [draftRef: string], WpkgContext>({
    docs: {
      brief: "Validate pre-flight guards, run cleanly if needed, and atomically seal a Draft into store/",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        case: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target Case directory (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Draft reference (<slug>-<draft6> or unambiguous <slug>)",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, flags: DraftRefFlags, draftRef: string) {
      await deps.runCommand(this, "pkg seal", () => {
        const result = sealDraft({
          draftRef,
          cwd: this.cwd,
          env: this.env,
          ...(this.configPath !== undefined ? { configPath: this.configPath } : {}),
          ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
        });
        if (result.manifest.identity.role === "build" && result.depth > 4) {
          this.advisories.push(
            `Shallow Lineage: Build depth ${result.depth} exceeds the recommended maximum of 4. Prefer composing upstream inputs over adding serial Build hops.`,
          );
        }
        const verb = result.status === "reused" ? "Reused existing Package" : "Sealed Package";
        return {
          data: result,
          humanText: `${verb} ${result.dirName} (${result.pkgId}) at ${result.storeDir} [retired Draft ${result.draftId}]`,
        };
      });
    },
  });
}
