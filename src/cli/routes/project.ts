import { buildCommand, buildRouteMap, type Command, type RouteMap } from "@stricli/core";
import { loadWpkgConfig } from "../../core/config.ts";
import {
  attachVerify,
  deliverBuild,
  listCurrentSlots,
  packDelivery,
  recordDispatch,
  repairProjectLinks,
  retitleProjectTarget,
  setCurrentSlot,
} from "../../core/delivery.ts";
import { WpkgError } from "../../core/exit.ts";
import { EXIT_PRECONDITION } from "../../schemas/cli.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

export interface ProjectRouteDeps {
  readonly runCommand: (
    ctx: WpkgContext,
    commandName: string,
    fn: () => Promise<CommandSuccess> | CommandSuccess,
  ) => Promise<void>;
  readonly doctorCommand?: Command<WpkgContext>;
  readonly viewCommand?: Command<WpkgContext>;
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

interface DeliverPackFlags extends GlobalFlags {
  readonly format?: string | undefined;
  readonly includeVerify: boolean;
  readonly dest?: string | undefined;
  readonly dispatchId?: string | undefined;
  readonly channel?: string | undefined;
  readonly recipient?: string | undefined;
  readonly operator?: string | undefined;
  readonly note?: string | undefined;
  readonly project?: string | undefined;
}

interface DispatchFlags extends GlobalFlags {
  readonly channel: string;
  readonly recipient: string;
  readonly operator: string;
  readonly note?: string | undefined;
  readonly bundle?: string | undefined;
  readonly includeVerify: boolean;
  readonly project?: string | undefined;
}

interface RepairLinksFlags extends GlobalFlags {
  readonly project?: string | undefined;
}

interface SlotSetFlags extends GlobalFlags {
  readonly note: string;
  readonly project?: string | undefined;
}

interface SlotListFlags extends GlobalFlags {
  readonly project?: string | undefined;
}

interface RetitleFlags extends GlobalFlags {
  readonly project?: string | undefined;
}

function makeLocalStub(
  deps: ProjectRouteDeps,
  commandName: string,
  brief: string,
): Command<WpkgContext> {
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
      await deps.runCommand(this, commandName, () => {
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
          brief: "Override default outbound/<delivery>-<pkg8>[+verify].<ext> path",
          optional: true,
        },
        dispatchId: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Update an existing Dispatch record (e.g. d01) with bundle_file & bundle_sha256",
          optional: true,
        },
        channel: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Channel for creating a new Dispatch record alongside packing",
          optional: true,
        },
        recipient: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Recipient for creating a new Dispatch record alongside packing",
          optional: true,
        },
        operator: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Operator for creating a new Dispatch record alongside packing",
          optional: true,
        },
        note: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Optional note for newly created Dispatch record",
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
        const result = packDelivery({
          deliveryFolder,
          includeVerify: flags.includeVerify,
          cwd: this.cwd,
          config,
          ...(flags.format !== undefined ? { format: flags.format } : {}),
          ...(flags.dest !== undefined ? { dest: flags.dest } : {}),
          ...(flags.dispatchId !== undefined ? { dispatchId: flags.dispatchId } : {}),
          ...(flags.channel !== undefined ? { channel: flags.channel } : {}),
          ...(flags.recipient !== undefined ? { recipient: flags.recipient } : {}),
          ...(flags.operator !== undefined ? { operator: flags.operator } : {}),
          ...(flags.note !== undefined ? { note: flags.note } : {}),
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
        });
        return {
          data: result,
          humanText: `Packed ${result.fileCount} file(s) to ${result.bundleAbsPath} (${result.bundleSha256})`,
        };
      });
    },
  });

  const dispatchCommand = buildCommand<DispatchFlags, [deliveryFolder: string], WpkgContext>({
    docs: {
      brief: "Append an external send event to delivery.yaml dispatches[]",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        channel: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Delivery channel (e.g. wechat, email, usb, portal)",
        },
        recipient: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "External recipient name/organization",
        },
        operator: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Sending operator identifier",
        },
        note: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Optional factual note for this dispatch",
          optional: true,
        },
        bundle: {
          kind: "parsed",
          parse: (val: string) => val,
          brief: "Optional archive file path to hash and record as bundle_file/bundle_sha256",
          optional: true,
        },
        includeVerify: {
          kind: "boolean",
          brief: "Record included_verify: true when recording a bundle",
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
    async func(this: WpkgContext, flags: DispatchFlags, deliveryFolder: string) {
      await deps.runCommand(this, "project dispatch", () => {
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const result = recordDispatch({
          deliveryFolder,
          channel: flags.channel,
          recipient: flags.recipient,
          operator: flags.operator,
          cwd: this.cwd,
          config,
          ...(flags.note !== undefined ? { note: flags.note } : {}),
          ...(flags.bundle !== undefined ? { bundle: flags.bundle } : {}),
          ...(flags.bundle !== undefined || flags.includeVerify
            ? { includeVerify: flags.includeVerify }
            : {}),
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
        });
        return {
          data: result,
          humanText: `Recorded dispatch ${result.dispatch.id} (${result.dispatch.channel} -> ${result.dispatch.recipient}) on ${result.folderName}`,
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
          cwd: this.cwd,
          config,
          env: this.env,
          ...(flags.project !== undefined ? { projectOption: flags.project } : {}),
        });
        if (result.usedFallback) {
          this.advisories.push(`Used Directory Junction fallback for ${result.outLink}.`);
        }
        return {
          data: result,
          humanText: `Set slot "${result.slot}" -> ${result.slotData.pkg_id} (${result.linkKind})`,
        };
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
      pack: deliverPackCommand,
    },
    defaultCommand: "create",
    docs: { brief: "Create and manage project Deliveries" },
  });

  const projectSlotRoutes = buildRouteMap({
    routes: {
      set: slotSetCommand,
      list: slotListCommand,
    },
    docs: { brief: "Manage authoritative Project Registry Current Slots" },
  });

  return buildRouteMap({
    routes: {
      deliver: projectDeliverRoutes,
      dispatch: dispatchCommand,
      slot: projectSlotRoutes,
      retitle: retitleCommand,
      "repair-links": repairLinksCommand,
      doctor:
        deps.doctorCommand ??
        makeLocalStub(
          deps,
          "project doctor",
          "Read-only integrity check across all Cases, Deliveries, and Slots",
        ),
      view:
        deps.viewCommand ??
        makeLocalStub(deps, "project view", "Launch ephemeral read-only local HTTP Viewer"),
    },
    docs: { brief: "Project-scoped delivery, registry, health, and visualization commands" },
  });
}
