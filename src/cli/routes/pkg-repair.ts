import path from "node:path";
import { buildCommand } from "@stricli/core";
import { BlobSourceError, parseBlobQuery } from "../../core/blob-read.ts";
import { loadWpkgConfig } from "../../core/config.ts";
import { WpkgError } from "../../core/exit.ts";
import { assertNotFrozenLegacy } from "../../core/freeze.ts";
import { repairOriginal, type RepairSubject } from "../../core/original-repair.ts";
import { ExactRecordSchema } from "../../core/publication-archive.ts";
import { discoverImpact, recheckAffected } from "../../core/publication-impact.ts";
import { publicationRemote } from "../../core/publication-remote.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../../schemas/exit-code.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

interface RepairFlags extends GlobalFlags {
  readonly host: string;
  readonly sha256?: string | undefined;
  readonly archive: boolean;
  readonly commit: boolean;
  readonly from?: string | undefined;
  readonly authorize: boolean;
  readonly all: boolean;
}
const parse = (value: string) => value;

export function buildPkgRepairCommand(runCommand: (ctx: WpkgContext, name: string, fn: () => Promise<CommandSuccess>) => Promise<void>) {
  return buildCommand<RepairFlags, [pkgId: string, recordId: string], WpkgContext>({
    docs: { brief: "Trace shared damage, or explicitly restore one verified original without overwriting conflicts" },
    parameters: {
      positional: { kind: "tuple", parameters: [{ parse, brief: "Full Package ID" }, { parse, brief: "Full Record ID" }] },
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        host: { kind: "parsed", parse, brief: "Original source Host" },
        sha256: { kind: "parsed", optional: true, parse, brief: "Digest of an output on this exact record" },
        archive: { kind: "boolean", default: false, brief: "Select the original record archive" },
        commit: { kind: "boolean", default: false, brief: "Select a lost publication commit with independent historical evidence" },
        all: { kind: "boolean", default: false, brief: "Enumerate publications and recovery evidence across every configured Host" },
        from: { kind: "parsed", optional: true, parse, brief: "Exact original file or backup (requires --authorize)" },
        authorize: { kind: "boolean", default: false, brief: "Permit this one repair, including a separate copy for conflicting bytes" },
      },
    },
    async func(this: WpkgContext, flags, pkgId, recordId) {
      await runCommand(this, "pkg repair", async () => {
        const ref = { hostId: flags.host, pkgId, recordId };
        const { config } = loadWpkgConfig(this.configPath, this.env);
        if (!ExactRecordSchema.safeParse(ref).success || !config.packageRemote?.sources.includes(flags.host) ||
            Number(flags.archive) + Number(flags.commit) + Number(flags.sha256 !== undefined) !== 1 ||
            flags.authorize !== (flags.from !== undefined) || flags.from?.trim() === "") {
          throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_REPAIR", "Choose an allowed Host, exact IDs and one of --sha256, --archive or --commit. Writes require --from and --authorize together.");
        }
        const subject: RepairSubject = flags.sha256 !== undefined ? { kind: "output", sha256: parseBlobQuery(flags.sha256).sha256 } :
          { kind: flags.archive ? "archive" : "commit" };
        const file = flags.from ? path.resolve(this.cwd, flags.from) : undefined;
        assertNotFrozenLegacy(file ? [file] : [], this.cwd);
        const remote = publicationRemote(config, this.env, flags.authorize);
        let impact = await discoverImpact(remote, ref, subject, flags.all);
        let action;
        let failure: WpkgError | undefined;
        if (file) {
          try {
            if (flags.commit && impact.conflictingWitnesses) throw new WpkgError(EXIT_PRECONDITION, "CONFLICTING_WITNESSES", "Original commit evidence disagrees.");
            action = await repairOriginal(remote, ref, subject, file, impact.witness);
            if (subject.kind !== "output") impact = await discoverImpact(remote, ref, subject, flags.all);
          } catch (error) {
            if (error instanceof WpkgError) {
              if (error.exitCode === EXIT_USAGE_OR_FREEZE) throw error;
              failure = error;
            } else if (error instanceof BlobSourceError) {
              failure = new WpkgError(error.status === "corrupt" || error.status === "read_error" ? EXIT_IO_OR_CORRUPT : EXIT_PRECONDITION,
                error.status, error.message);
            } else throw error;
          }
        }
        const records = await recheckAffected(remote, impact.roots);
        const selected = records.find(record => record.recordId === ref.recordId)!;
        if (subject.kind === "output" && selected.outputs && !selected.outputs.some(item => item.sha256 === subject.sha256)) {
          throw new WpkgError(EXIT_USAGE_OR_FREEZE, "REPAIR_OUTPUT_UNKNOWN", "Select a digest from this exact record's own output inventory.");
        }
        const data = { target: remote.target, ...ref, subject, checkedAt: new Date().toISOString(),
          history: selected.history, current: selected.current, sources: remote.sources, ...(file && { from: file }),
          action: action ?? { status: failure ? "failed" : "inspection" }, complete: impact.complete,
          unchecked: impact.unchecked, affected: impact.affected, records };
        if (failure) throw new WpkgError(failure.exitCode, "REPAIR_FAILED", failure.message,
          { ...data, reason: failure.code, ...(failure.details !== undefined && { cause: failure.details }) });
        return { data, humanText: [
          `${remote.target.bucket}/${remote.target.prefix}: ${data.action.status} at ${data.checkedAt}; ${data.complete ? "configured sources enumerated" : "partial impact"}`,
          ...records.map(item => `${item.hostId} ${item.pkgId} ${item.recordId}: ${item.history}, recovery ${item.current}${item.reason ? ` (${item.reason})` : ""}`),
          ...impact.affected.map(item => item.chain.join(" -> ")),
          ...impact.unchecked.map(item => `Unchecked ${item.hostId}: ${item.path ?? ""} ${item.reason}`),
        ].join("\n") };
      });
    },
  });
}
