import { buildCommand } from "@stricli/core";
import { loadWpkgConfig } from "../../core/config.ts";
import { createSlotBundle } from "../../core/slot-bundle.ts";
import { SHARED_GLOBAL_FLAGS, type GlobalFlags, type WpkgContext } from "../context.ts";
import type { ProjectRouteDeps } from "./project.ts";

interface SlotBundleFlags extends GlobalFlags {
  readonly case?: string | undefined;
  readonly project?: string | undefined;
  readonly slug: string;
  readonly member: readonly string[];
  readonly title?: string | undefined;
  readonly copy: boolean;
  readonly slot?: string | undefined;
  readonly note?: string | undefined;
  readonly allowDivergence: boolean;
  readonly reason?: string | undefined;
}

export function buildProjectSlotBundleCommand(runCommand: ProjectRouteDeps["runCommand"]) {
  return buildCommand<SlotBundleFlags, [], WpkgContext>({
    docs: { brief: "Seal a baseline bundle Build from named Build or Source packages" },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        case: {
          kind: "parsed", parse: value => value, optional: true,
          brief: "Target Case path (defaults to the Case containing cwd)",
        },
        project: {
          kind: "parsed", parse: value => value, optional: true,
          brief: "Project name or path (defaults to the target Case's Project)",
        },
        slug: { kind: "parsed", parse: value => value, brief: "Slug of the baseline bundle Build" },
        member: {
          kind: "parsed", parse: value => value, variadic: true,
          brief: "Member binding <name>=<pkg_ref> (repeatable)",
        },
        title: { kind: "parsed", parse: value => value, optional: true, brief: "Display title of the bundle Build" },
        copy: { kind: "boolean", default: false, brief: "Copy member outputs under out/<name>/" },
        slot: { kind: "parsed", parse: value => value, optional: true, brief: "Current Slot to update after Seal" },
        note: { kind: "parsed", parse: value => value, optional: true, brief: "Rationale required with --slot" },
        allowDivergence: { kind: "boolean", default: false, brief: "Acknowledge lineage divergence (requires --reason)" },
        reason: { kind: "parsed", parse: value => value, optional: true, brief: "Why lineage divergence was accepted" },
      },
      positional: { kind: "tuple", parameters: [] },
    },
    async func(this: WpkgContext, flags) {
      await runCommand(this, "project slot bundle", () => {
        const { config, configPath } = loadWpkgConfig(this.configPath, this.env);
        const result = createSlotBundle({
          slug: flags.slug, memberArgs: flags.member, copy: flags.copy, allowDivergence: flags.allowDivergence,
          config, configPath, cwd: this.cwd, env: this.env,
          ...(flags.case !== undefined ? { caseOption: flags.case } : {}),
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
          ...(flags.title !== undefined ? { title: flags.title } : {}),
          ...(flags.slot !== undefined ? { slot: flags.slot } : {}),
          ...(flags.note !== undefined ? { note: flags.note } : {}),
          ...(flags.reason !== undefined ? { reason: flags.reason } : {}),
        });
        const slot = result.slot;
        if (slot?.usedFallback) this.advisories.push(`Used Directory Junction fallback for ${slot.outLink}.`);
        if (result.consistencyIssues.length > 0) {
          this.advisories.push(`Acknowledged ${result.consistencyIssues.length} lineage divergence finding(s).`);
        }
        const nas = slot?.sync ? `; NAS ${slot.sync.status}${slot.sync.reason ? `: ${slot.sync.reason}` : ""}` : "";
        const promotion = slot === undefined ? "" : `; set local slot "${slot.slot}"${nas}`;
        return { data: result, humanText: `Sealed baseline bundle ${result.pkgId} (${result.mode}) at ${result.storeDir}${promotion}` };
      });
    },
  });
}
