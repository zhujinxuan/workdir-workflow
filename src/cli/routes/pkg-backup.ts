import { buildCommand } from "@stricli/core";
import { loadWpkgConfig } from "../../core/config.ts";
import { diskBackup } from "../../core/disk-backup.ts";
import { WpkgError } from "../../core/exit.ts";
import { resolveCaseDir } from "../../core/store-ref.ts";
import { EXIT_USAGE_OR_FREEZE } from "../../schemas/exit-code.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

interface BackupFlags extends GlobalFlags {
  readonly mirror: string;
  readonly case?: string | undefined;
  readonly verifyOnly: boolean;
}
const parse = (value: string) => value;

export function buildPkgBackupCommand(runCommand: (ctx: WpkgContext, name: string, fn: () => Promise<CommandSuccess>) => Promise<void>) {
  return buildCommand<BackupFlags, [ref: string], WpkgContext>({
    docs: { brief: "Back up one pinned closure to a named removable disk, or independently verify its backup ID offline" },
    parameters: {
      positional: { kind: "tuple", parameters: [{ parse, brief: "Package ID, unique prefix or Store name; full backup ID for --verify-only" }] },
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        mirror: { kind: "parsed", parse, brief: "Authorize only this configured removable disk UUID" },
        case: { kind: "parsed", parse, optional: true, brief: "Case of the selected Package (defaults to cwd ancestor)" },
        verifyOnly: { kind: "boolean", default: false, brief: "Read only the named disk snapshot, without a Case or RustFS" },
      },
    },
    async func(this: WpkgContext, flags, ref) {
      await runCommand(this, "pkg backup", async () => {
        if (flags.verifyOnly && flags.case !== undefined) {
          throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_BACKUP", "Offline verification takes a backup ID, not a Case.");
        }
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const data = await diskBackup(config, this.env, this.cwd, flags.mirror, ref, flags.verifyOnly ? undefined : resolveCaseDir(flags.case, this.cwd));
        return { data, humanText: [
          `Verified backup ${data.backupId} on ${data.mirror} at ${data.checkedAt}: ${data.blobs} distinct outputs, ${data.copied} objects added.`,
          ...data.records.map(record => `${record.hostId} ${record.pkgId} ${record.recordId}: ${record.archive.path}`),
        ].join("\n") };
      });
    },
  });
}
