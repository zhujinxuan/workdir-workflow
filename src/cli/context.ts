import type { CommandContext } from "@stricli/core";
import type { OutputStreams, WpkgError } from "../core/exit.ts";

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
