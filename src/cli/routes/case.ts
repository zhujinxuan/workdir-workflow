import { buildCommand, buildRouteMap, type Command, type RouteMap } from "@stricli/core";
import { createCase } from "../../core/case.ts";
import { loadWpkgConfig } from "../../core/config.ts";
import { WpkgError } from "../../core/exit.ts";
import { ExactRecordSchema } from "../../core/publication-archive.ts";
import { publicationRemote } from "../../core/publication-remote.ts";
import { restoreCase } from "../../core/restore.ts";
import { EXIT_USAGE_OR_FREEZE } from "../../schemas/exit-code.ts";
import { copyPackageClosure } from "../../core/store.ts";
import { CaseNewResultSchema } from "../../schemas/case.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

export interface CaseRouteDeps {
  readonly runCommand: (
    ctx: WpkgContext,
    commandName: string,
    fn: () => Promise<CommandSuccess> | CommandSuccess,
  ) => Promise<void>;
  readonly doctorCommand: Command<WpkgContext>;
}

interface CaseNewFlags extends GlobalFlags {
  readonly project: string;
  readonly root?: string | undefined;
  readonly title?: string | undefined;
}

interface CaseRestoreFlags extends GlobalFlags {
  readonly project: string;
  readonly record: readonly string[];
}

interface CaseCopyFlags extends GlobalFlags {
  readonly fromCase?: string | undefined;
  readonly case?: string | undefined;
  readonly project?: string | undefined;
}

export function buildCaseRoutes(deps: CaseRouteDeps): RouteMap<WpkgContext> {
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
      await deps.runCommand(this, "case new", () => {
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
          data: CaseNewResultSchema.parse(created),
          humanText: `Created case ${created.caseName} at ${created.caseDir}`,
        };
      });
    },
  });

  const caseRestoreCommand = buildCommand<CaseRestoreFlags, [caseName: string], WpkgContext>({
    docs: { brief: "Open one new, complete Case from exact published records without running their Recipes" },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        project: { kind: "parsed", parse: value => value, brief: "Target Project under defaultRoot" },
        record: { kind: "parsed", parse: value => value, variadic: true,
          brief: "[hostId,]pkgId,recordId using full sha256: IDs (repeat for more Packages)" },
      },
      positional: { kind: "tuple", parameters: [{ parse: value => value, brief: "Reserved YYYY-MM-DD-slug Case name" }] },
    },
    async func(this: WpkgContext, flags, caseName) {
      await deps.runCommand(this, "case restore", async () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const records = flags.record.map(value => {
          const fields = value.split(",");
          const [hostId, pkgId, recordId] = fields.length === 2 ? [undefined, ...fields] : fields;
          if (fields.length > 3 || !ExactRecordSchema.shape.pkgId.safeParse(pkgId).success ||
              !ExactRecordSchema.shape.recordId.safeParse(recordId).success ||
              (hostId !== undefined && !ExactRecordSchema.shape.hostId.safeParse(hostId).success)) {
            throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_EXACT_RECORD", "Supply --record [hostId,]pkgId,recordId with both full sha256: IDs.");
          }
          return { pkgId: pkgId!, recordId: recordId!, ...(hostId ? { hostId } : {}) };
        });
        const data = await restoreCase(publicationRemote(config, this.env), this.cwd, { caseName, project: flags.project, records });
        for (const title of data.titles) {
          if (title.reason) this.advisories.push(`${title.pkgId}: display title ${title.status} (${title.reason}).`);
        }
        return { data, humanText: [`${data.status}: ${data.caseDir}`,
          ...data.records.map(row => `${row.role} ${row.origin.hostId} ${row.pkgId} ${row.recordId}`)].join("\n") };
      });
    },
  });

  const caseCopyCommand = buildCommand<CaseCopyFlags, [pkgRef: string], WpkgContext>({
    docs: {
      brief: "Copy a Package and its transitive inputs closure verbatim into a Case Store",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        fromCase: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Source Case directory containing <pkg_ref> (defaults to cross-Case search)",
          optional: true,
        },
        case: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target Case directory (defaults to searching upward from cwd)",
          optional: true,
        },
        project: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Restrict cross-Case lookup to a project under workdirs root",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Package reference (pkg_id, unique prefix, Store dirName, delivery:<folder>, or current:<slot>)",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, flags: CaseCopyFlags, pkgRef: string) {
      await deps.runCommand(this, "case copy", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const result = copyPackageClosure({
          pkgRef,
          cwd: this.cwd,
          config,
          env: this.env,
          ...(flags.fromCase !== undefined ? { fromCaseOption: flags.fromCase } : {}),
          ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
          ...(flags.project !== undefined ? { project: flags.project } : {}),
        });
        return {
          data: result,
          humanText: `Closure copy to ${result.targetCaseDir}: ${result.copiedCount} copied, ${result.reusedCount} reused (target ${result.targetPkgId})`,
        };
      });
    },
  });

  return buildRouteMap({
    routes: {
      new: caseNewCommand,
      restore: caseRestoreCommand,
      copy: caseCopyCommand,
      doctor: deps.doctorCommand,
    },
    docs: { brief: "Case creation, restoration, closure copy and health commands" },
  });
}
