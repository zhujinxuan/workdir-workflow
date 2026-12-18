import { buildCommand, buildRouteMap, type Command, type RouteMap } from "@stricli/core";
import { assertProjectAuthority, loadWpkgConfig } from "../../core/config.ts";
import {
  attachVerify,
  checkCurrentSlots,
  deliverBuild,
  listCurrentSlots,
  packDelivery,
  repairProjectLinks,
  resolveProjectDir,
  retitleProjectTarget,
  setCurrentSlot,
} from "../../core/delivery.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";
import { buildDispatchRoutes, buildSuggestVerifyCommand } from "./project-dispatch.ts";
import { cancelAfterReview } from "../../core/dispatch.ts";
import { buildProjectSlotBundleCommand } from "./project-slot-bundle.ts";
import path from "node:path";
import { EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../../schemas/exit-code.ts";
import { WpkgError } from "../../core/wpkg-error.ts";
import { exactSelection, syncedSelection, syncCurrentSlots } from "../../core/slot-sync.ts";

export interface ProjectRouteDeps {
  readonly runCommand: (
    ctx: WpkgContext,
    commandName: string,
    fn: () => Promise<CommandSuccess> | CommandSuccess,
  ) => Promise<void>;
  readonly doctorCommand: Command<WpkgContext>;
  readonly viewCommand: Command<WpkgContext>;
}

interface DeliverCreateFlags extends GlobalFlags {
  readonly slug: string;
  readonly project?: string | undefined;
  readonly title?: string | undefined;
}

interface DeliverAttachVerifyFlags extends GlobalFlags {
  readonly name?: string | undefined;
  readonly project?: string | undefined;
}

interface DeliverCancelFlags extends GlobalFlags {
  readonly confirmedUnsent: boolean;
  readonly reason: string;
  readonly project?: string | undefined;
}

interface DeliverPackFlags extends GlobalFlags {
  readonly format?: string | undefined;
  readonly includeVerify: boolean;
  readonly dest?: string | undefined;
  readonly project?: string | undefined;
}

interface RepairLinksFlags extends GlobalFlags {
  readonly project?: string | undefined;
}

interface SlotSetFlags extends GlobalFlags {
  readonly note: string;
  readonly allowDivergence: boolean;
  readonly reason?: string | undefined;
  readonly project?: string | undefined;
}

interface SlotCheckFlags extends GlobalFlags {
  readonly slot?: string | undefined;
  readonly project?: string | undefined;
}

interface SlotListFlags extends GlobalFlags {
  readonly project?: string | undefined;
  readonly synced: boolean;
  readonly latest: boolean;
}

interface RetitleFlags extends GlobalFlags {
  readonly project?: string | undefined;
}

export function buildProjectRoutes(deps: ProjectRouteDeps): RouteMap<WpkgContext> {
  const deliverCreateCommand = buildCommand<DeliverCreateFlags, [pkgRef: string], WpkgContext>({
    docs: {
      brief: "Create a new Delivery bound to a Build package under <project>/deliveries/",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        slug: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Short delivery slug (YYYY-MM-DD-<slug> <= 40 chars total)",
        },
        project: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target project name or path (defaults to searching upward from cwd)",
          optional: true,
        },
        title: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Optional human-readable delivery title stored in delivery.yaml",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Build package reference (<pkg_id>, prefix, <slug>-<short>, delivery:..., or current:...)",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, flags: DeliverCreateFlags, pkgRef: string) {
      await deps.runCommand(this, "project deliver", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        assertProjectAuthority(config);
        const result = deliverBuild({
          pkgRef,
          slug: flags.slug,
          cwd: this.cwd,
          config,
          env: this.env,
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
          ...(flags.title !== undefined ? { title: flags.title } : {}),
        });
        if (result.usedFallback) {
          this.advisories.push(
            `Used Directory Junction fallback for ${result.deliverableLink} (symlink privilege unavailable or forced).`,
          );
        }
        return {
          data: result,
          humanText: `Created delivery ${result.folderName} (${result.linkKind}) at ${result.deliveryDir}`,
        };
      });
    },
  });

  const deliverAttachVerifyCommand = buildCommand<
    DeliverAttachVerifyFlags,
    [deliveryFolder: string, verifyPkgRef: string],
    WpkgContext
  >({
    docs: {
      brief: "Attach a Verify package link under verification/<name>/ in an existing Delivery",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        name: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Verification link name under verification/ (defaults to Verify package dirName)",
          optional: true,
        },
        project: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target project name or path (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Delivery folder name under <project>/deliveries/",
            parse: (val: string) => val,
          },
          {
            brief: "Verify package reference",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(
      this: WpkgContext,
      flags: DeliverAttachVerifyFlags,
      deliveryFolder: string,
      verifyPkgRef: string,
    ) {
      await deps.runCommand(this, "project deliver attach-verify", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        assertProjectAuthority(config);
        const result = attachVerify({
          deliveryFolder,
          verifyPkgRef,
          cwd: this.cwd,
          config,
          env: this.env,
          ...(flags.name !== undefined ? { name: flags.name } : {}),
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
        });
        if (result.usedFallback) {
          this.advisories.push(
            `Used Directory Junction fallback for ${result.verificationLink}.`,
          );
        }
        return {
          data: result,
          humanText: `Attached verification ${result.verificationName} (${result.linkKind}) to ${result.folderName}`,
        };
      });
    },
  });

  const deliverCancelCommand = buildCommand<DeliverCancelFlags, [deliveryFolder: string], WpkgContext>({
    docs: {
      brief: "Permanently mark an unsent Delivery as do-not-send",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        reason: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Why this Delivery must not be sent",
        },
        confirmedUnsent: {
          kind: "boolean",
          brief: "User confirms this Delivery has never been sent (required with projectSync)",
          default: false,
        },
        project: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target project name or path (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Delivery folder name under <project>/deliveries/",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, flags: DeliverCancelFlags, deliveryFolder: string) {
      await deps.runCommand(this, "project deliver cancel", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        assertProjectAuthority(config);
        const result = cancelAfterReview({
          deliveryFolder,
          confirmedUnsent: flags.confirmedUnsent,
          reason: flags.reason,
          cwd: this.cwd,
          config,
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
        });
        return {
          data: result,
          humanText: `Marked Delivery ${result.folderName} as do-not-send`,
        };
      });
    },
  });

  const deliverPackCommand = buildCommand<
    DeliverPackFlags,
    [deliveryFolder: string],
    WpkgContext
  >({
    docs: {
      brief: "Export a dereferenced real-byte outbound archive (.zip or .7z) from a Delivery",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        format: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: 'Archive format ("zip" | "7z", default "zip")',
          optional: true,
        },
        includeVerify: {
          kind: "boolean",
          brief: "Include verification/ links in the outbound archive (+verify suffix)",
          default: false,
        },
        dest: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Write a new archive inside this Delivery's outbound/ or outside the managed workdirs",
          optional: true,
        },
        project: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target project name or path (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Delivery folder name under <project>/deliveries/",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, flags: DeliverPackFlags, deliveryFolder: string) {
      await deps.runCommand(this, "project deliver pack", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        assertProjectAuthority(config);
        const result = packDelivery({
          deliveryFolder,
          includeVerify: flags.includeVerify,
          cwd: this.cwd,
          config,
          ...(flags.format !== undefined ? { format: flags.format } : {}),
          ...(flags.dest !== undefined ? { dest: flags.dest } : {}),
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
        });
        return {
          data: result,
          humanText: `Packed ${result.fileCount} file(s) to ${result.bundleAbsPath} (${result.bundleSha256})`,
        };
      });
    },
  });

  const repairLinksCommand = buildCommand<RepairLinksFlags, [], WpkgContext>({
    docs: {
      brief: "Repair missing or stale Delivery and Current Slot links after verifying pkg_id parity",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        project: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target project name or path (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [],
      },
    },
    async func(this: WpkgContext, flags: RepairLinksFlags) {
      await deps.runCommand(this, "project repair-links", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const result = repairProjectLinks({
          cwd: this.cwd,
          config,
          env: this.env,
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
        });
        return {
          data: result,
          humanText: `Checked ${result.checkedCount} link(s): ${result.createdCount} created, ${result.repairedCount} repaired, ${result.unchangedCount} unchanged`,
        };
      });
    },
  });

  const slotSetCommand = buildCommand<SlotSetFlags, [slot: string, pkgRef: string], WpkgContext>({
    docs: {
      brief: "Atomically point <project>/registry/current/<slot>/out to a Build or Source package",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        note: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Brief 1-line note explaining this authoritative Current Slot pointer",
        },
        allowDivergence: {
          kind: "boolean",
          default: false,
          brief: "Acknowledge divergent Package inputs; requires --reason",
        },
        reason: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Reason for accepting the divergence",
          optional: true,
        },
        project: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target project name or path (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Slot slug (ASCII [a-z0-9][a-z0-9_-]*, <= 48 chars)",
            parse: (val: string) => val,
          },
          {
            brief: "Target Build or Source package reference",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, flags: SlotSetFlags, slot: string, pkgRef: string) {
      await deps.runCommand(this, "project slot set", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const result = setCurrentSlot({
          slot,
          pkgRef,
          note: flags.note,
          allowDivergence: flags.allowDivergence,
          ...(flags.reason !== undefined ? { reason: flags.reason } : {}),
          cwd: this.cwd,
          config,
          env: this.env,
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
        });
        if (result.usedFallback) {
          this.advisories.push(`Used Directory Junction fallback for ${result.outLink}.`);
        }
        if (result.findings) this.advisories.push(`Acknowledged ${result.findings.length} lineage divergence finding(s).`);
        const nas = result.sync ? `; NAS ${result.sync.status}${result.sync.reason ? `: ${result.sync.reason}` : ""}` : "";
        return {
          data: result,
          humanText: `Set local slot "${result.slot}" -> ${result.slotData.pkg_id} (${result.linkKind})${nas}`,
        };
      });
    },
  });

  const slotCheckCommand = buildCommand<SlotCheckFlags, string[], WpkgContext>({
    docs: { brief: "Check Current Slot or candidate Package input graphs without writing anything" },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        slot: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Inspect this Current Slot, or simulate replacing it if candidate Packages are supplied",
          optional: true,
        },
        project: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target project name or path (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "array",
        parameter: {
          brief: "Candidate Package references or Current Slot names (defaults to all Current Slots)",
          parse: (val: string) => val,
        },
      },
    },
    async func(this: WpkgContext, flags: SlotCheckFlags, ...refs: string[]) {
      await deps.runCommand(this, "project slot check", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const result = checkCurrentSlots({
          refs,
          cwd: this.cwd,
          config,
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
          ...(flags.slot !== undefined ? { slot: flags.slot } : {}),
        });
        return { data: result, humanText: "No Current Slot divergence found." };
      });
    },
  });

  const slotSyncCommand = buildCommand<RepairLinksFlags, [], WpkgContext>({
    docs: { brief: "Synchronize the active local Registry to NAS without publishing Packages" },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        project: { kind: "parsed", parse: value => value, optional: true, brief: "Target Project name or path" },
      },
      positional: { kind: "tuple", parameters: [] },
    },
    async func(this: WpkgContext, flags) {
      await deps.runCommand(this, "project slot sync", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        assertProjectAuthority(config);
        const data = syncCurrentSlots(resolveProjectDir(flags.project, this.cwd, config), config, this.env);
        return { data, humanText: `Synchronized ${data.slots.length} Current Slot(s) to NAS for ${data.project}.` };
      });
    },
  });

  const slotListCommand = buildCommand<SlotListFlags, [], WpkgContext>({
    docs: {
      brief: "List authoritative Current Slots in <project>/registry/current/",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        synced: { kind: "boolean", default: false, brief: "Read only the last complete NAS selection (may be stale)" },
        latest: { kind: "boolean", default: false, brief: "Require the interactive host's exact local Registry" },
        project: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target project name or path (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [],
      },
    },
    async func(this: WpkgContext, flags: SlotListFlags) {
      await deps.runCommand(this, "project slot list", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        if (flags.latest && flags.synced) throw new WpkgError(EXIT_USAGE_OR_FREEZE, "SLOT_SCOPE_INVALID", "Choose --latest or --synced, not both.");
        const reader = config.projectSync && config.projectSync.authority !== config.hostId;
        if (flags.latest && (reader || !config.hostId)) {
          throw new WpkgError(EXIT_PRECONDITION, "SLOT_LATEST_UNAVAILABLE", "Read --latest on the configured interactive host; NAS may be stale.");
        }
        if (flags.synced || reader || flags.latest) {
          const requested = flags.project?.trim();
          const data = flags.latest
            ? { ...exactSelection(resolveProjectDir(flags.project, this.cwd, config), config, this.env).selection, scope: "authority", mayBeStale: false }
            : syncedSelection(config, requested && requested !== "." && requested !== ".." && !/[\\/]/.test(requested)
              ? requested : path.basename(resolveProjectDir(flags.project, this.cwd, config)));
          const label = data.mayBeStale ? "Last complete NAS sync (may be stale)" : "Local authority";
          const lines = data.slots.map(s => `${s.slotData.slot}: ${s.pkgId} / ${s.recordId} (${s.origin.hostId}) — ${s.slotData.note}`);
          return { data, humanText: [label, ...lines].join("\n") };
        }
        const result = listCurrentSlots({
          cwd: this.cwd,
          config,
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
        });
        const humanText =
          result.slots.length === 0
            ? `No Current Slots in ${result.projectDir}`
            : result.slots
                .map(
                  (s) =>
                    `${s.slot}: ${s.slotData.pkg_id} [${s.linkHealthy ? "ok" : "broken"}] — ${s.slotData.note}`,
                )
                .join("\n");
        return {
          data: result,
          humanText,
        };
      });
    },
  });

  const retitleCommand = buildCommand<RetitleFlags, [target: string, title: string], WpkgContext>({
    docs: {
      brief: "Update display title in README.md H1 across all Case copies or in delivery.yaml",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        project: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Target project name or path (defaults to searching upward from cwd)",
          optional: true,
        },
      },
      positional: {
        kind: "tuple",
        parameters: [
          {
            brief: "Package reference (<pkg_id>, prefix, current:<slot>) or delivery:<folder>",
            parse: (val: string) => val,
          },
          {
            brief: "New human-readable title",
            parse: (val: string) => val,
          },
        ],
      },
    },
    async func(this: WpkgContext, flags: RetitleFlags, target: string, title: string) {
      await deps.runCommand(this, "project retitle", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        assertProjectAuthority(config);
        const result = retitleProjectTarget({
          target,
          title,
          cwd: this.cwd,
          config,
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
        });
        return {
          data: result,
          humanText: `Retitled ${result.targetKind} (${result.pkgId}) -> "${result.title}" (${result.updatedPaths.length} file(s) updated)`,
        };
      });
    },
  });

  const projectDeliverRoutes = buildRouteMap({
    routes: {
      create: deliverCreateCommand,
      "attach-verify": deliverAttachVerifyCommand,
      "suggest-verify": buildSuggestVerifyCommand(deps.runCommand),
      pack: deliverPackCommand,
      cancel: deliverCancelCommand,
    },
    defaultCommand: "create",
    docs: { brief: "Create and manage project Deliveries" },
  });

  const projectSlotRoutes = buildRouteMap({
    routes: {
      set: slotSetCommand,
      sync: slotSyncCommand,
      check: slotCheckCommand,
      bundle: buildProjectSlotBundleCommand(deps.runCommand),
      list: slotListCommand,
    },
    docs: { brief: "Manage authoritative Project Registry Current Slots" },
  });

  return buildRouteMap({
    routes: {
      deliver: projectDeliverRoutes,
      dispatch: buildDispatchRoutes(deps.runCommand),
      slot: projectSlotRoutes,
      retitle: retitleCommand,
      "repair-links": repairLinksCommand,
      doctor: deps.doctorCommand,
      view: deps.viewCommand,
    },
    docs: { brief: "Project-scoped delivery, registry, health, and visualization commands" },
  });
}
