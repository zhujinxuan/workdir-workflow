import { buildCommand } from "@stricli/core";
import { z } from "zod";
import { loadWpkgConfig } from "../../core/config.ts";
import { resolveProjectDir } from "../../core/delivery.ts";
import { diagnose } from "../../core/doctor.ts";
import { WpkgError } from "../../core/exit.ts";
import { resolveCaseDir } from "../../core/store-ref.ts";
import { EXIT_DOCTOR_OR_CHECK } from "../../schemas/cli.ts";
import type { DoctorReport } from "../../schemas/doctor.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

interface ProjectDoctorFlags extends GlobalFlags {
  readonly project?: string | undefined;
}

interface CaseDoctorFlags extends GlobalFlags {
  readonly case?: string | undefined;
}

function finish(report: DoctorReport): CommandSuccess {
  const blockers = report.findings.filter(finding => finding.severity === "blocker").length;
  const counts = blockers === 0 ? "no blockers" : `${blockers} blocker(s)`;
  const lines = [`Read-only ${report.scope} doctor: ${counts} (${report.scopeDir})`];
  for (const finding of report.findings) {
    const parity = finding.expected === undefined && finding.actual === undefined
      ? "" : ` [expected ${finding.expected ?? "absent"}; actual ${finding.actual ?? "absent"}]`;
    lines.push(`${finding.severity} [${finding.code}] ${finding.path}: ${finding.message}${parity}`);
  }
  const humanText = lines.join("\n");
  if (blockers) throw new WpkgError(EXIT_DOCTOR_OR_CHECK, "DOCTOR_BLOCKERS", humanText, report);
  return { data: report, humanText };
}

const scopeOption = z.string().min(1).refine(value => value.trim().length !== 0, "Expected a non-empty scope.");

type RunCommand = (
  ctx: WpkgContext,
  commandName: string,
  fn: () => Promise<CommandSuccess> | CommandSuccess,
) => Promise<void>;

export function buildDoctorCommands(runCommand: RunCommand) {
  const projectDoctor = buildCommand<ProjectDoctorFlags, [], WpkgContext>({
    docs: { brief: "Check all Case Stores, Deliveries, and Current Slots without writing to disk" },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        project: {
          kind: "parsed",
          parse: (value: string) => scopeOption.parse(value),
          brief: "Project name or path (by default, search upward from cwd)",
          optional: true,
        },
      },
      positional: { kind: "tuple", parameters: [] },
    },
    async func(this: WpkgContext, flags) {
      await runCommand(this, "project doctor", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const projectDir = resolveProjectDir(flags.project, this.cwd, config);
        return finish(diagnose("project", projectDir, this.cwd));
      });
    },
  });
  const caseDoctor = buildCommand<CaseDoctorFlags, [], WpkgContext>({
    docs: { brief: "Check one Case Store and its active Drafts without writing to disk" },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        case: {
          kind: "parsed",
          parse: (value: string) => scopeOption.parse(value),
          brief: "Case path (by default, search upward from cwd)",
          optional: true,
        },
      },
      positional: { kind: "tuple", parameters: [] },
    },
    async func(this: WpkgContext, flags) {
      await runCommand(this, "case doctor", () => {
        loadWpkgConfig(this.configPath, this.env);
        const caseDir = resolveCaseDir(flags.case, this.cwd);
        return finish(diagnose("case", caseDir, this.cwd));
      });
    },
  });
  return { projectDoctor, caseDoctor };
}
