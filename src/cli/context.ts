import type { CommandContext } from "@stricli/core";
import type { OutputStreams, WpkgError } from "../core/exit.ts";

export interface GlobalFlags {
  readonly json: boolean;
  readonly config?: string | undefined;
}

export interface CommandSuccess {
  readonly data: unknown;
  readonly humanText: string;
}

export const SHARED_GLOBAL_FLAGS = {
  json: {
    kind: "boolean",
    brief: "Emit a single structured JSON document to stdout",
    default: false,
  },
  config: {
    kind: "parsed",
    parse: (val: string) => val,
    brief: "Path to wpkg.config.json (overrides WPKG_CONFIG and default repo config)",
    optional: true,
  },
} as const;

export interface WpkgContext extends CommandContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly json: boolean;
  readonly configPath?: string;
  readonly realStreams: OutputStreams;
  readonly advisories: string[];
  commandName: string;
  handled: boolean;
  caughtError?: WpkgError;
}
