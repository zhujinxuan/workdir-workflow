import type { WpkgExitCode } from "../schemas/exit-code.ts";

export class WpkgError extends Error {
  constructor(
    readonly exitCode: WpkgExitCode,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "WpkgError";
  }
}
