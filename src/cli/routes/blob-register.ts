import { buildCommand } from "@stricli/core";
import { describeBlobLocation } from "../../core/blob-read.ts";
import { registerFspPhoto } from "../../core/blob-register.ts";
import { requireBlobRemote } from "../../core/blob-remote.ts";
import { loadWpkgConfig } from "../../core/config.ts";
import { WpkgError } from "../../core/exit.ts";
import { EXIT_USAGE_OR_FREEZE } from "../../schemas/exit-code.ts";
import { SHARED_GLOBAL_FLAGS, type CommandSuccess, type GlobalFlags, type WpkgContext } from "../context.ts";

interface RegisterFlags extends GlobalFlags {
  readonly backend: string;
  readonly relPath: string;
  readonly blake3?: string | undefined;
  readonly sha256?: string | undefined;
  readonly ingest?: string | undefined;
  readonly case?: string | undefined;
}

export function buildBlobRegisterCommand(runCommand: (ctx: WpkgContext, command: string, fn: () => Promise<CommandSuccess>) => Promise<void>) {
  return buildCommand<RegisterFlags, [], WpkgContext>({
    docs: {
      brief: "Verify an existing fsp archive photo and register only its location; requires a full archive read",
      fullDescription: "Use the backend and rel_path exactly as recorded by fsp. The archive is read-only. Registration requires permissions to create and release a temporary managed lock and conditionally write a location record. --ingest additionally creates a local-only Source using that same read.",
    },
    parameters: {
      flags: {
        ...SHARED_GLOBAL_FLAGS,
        backend: { kind: "parsed", parse: String, brief: "Exact fsp backend name, mapped in blobRemote.fspBackends" },
        relPath: { kind: "parsed", parse: String, brief: "Exact fsp rel_path beneath that backend's archive root" },
        blake3: { kind: "parsed", parse: String, optional: true, brief: "Expected full fsp BLAKE3 (lowercase hex)" },
        sha256: { kind: "parsed", parse: String, optional: true, brief: "Expected full SHA-256 (optionally prefixed by sha256:)" },
        ingest: { kind: "parsed", parse: String, optional: true, brief: "Also ingest the verified stream as a local-only Source with this slug" },
        case: { kind: "parsed", parse: String, optional: true, brief: "Case directory for --ingest (otherwise inferred from cwd)" },
      },
      positional: { kind: "tuple", parameters: [] },
    },
    async func(this: WpkgContext, flags) {
      await runCommand(this, "blob register", async () => {
        if (flags.case !== undefined && flags.ingest === undefined) {
          throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_USAGE", "--case requires --ingest.");
        }
        const { config } = loadWpkgConfig(this.configPath, this.env);
        const result = await registerFspPhoto(requireBlobRemote(config.blobRemote), this.env, {
          backend: flags.backend, relPath: flags.relPath, blake3: flags.blake3, sha256: flags.sha256,
          ...(flags.ingest === undefined ? {} : {
            ingest: { config, slug: flags.ingest, cwd: this.cwd, ...(flags.case === undefined ? {} : { caseOption: flags.case }) },
          }),
        });
        const verb = result.status === "registered" ? "Registered" : "Already registered";
        this.advisories.push("The location points to the existing archive photo; no independent backup was made.");
        const ingestText = result.ingest === undefined ? "" : ` Local Source ${result.ingest.pkgId} at ${result.ingest.storeDir}.`;
        return {
          data: result,
          humanText: `${verb}: ${result.sha256} (${result.size} bytes) from ${describeBlobLocation(result.location)} at ${result.checkedAt}.${ingestText}`,
        };
      });
    },
  });
}
