import {
  CliEnvelopeSchema,
  EXIT_IO_OR_CORRUPT,
  normalizeCliErrorDetails,
  type WpkgExitCode,
} from "../schemas/cli.ts";
import { WpkgError } from "./wpkg-error.ts";

export { WpkgError };

export interface OutputStreams {
  readonly stdout: { readonly write: (str: string) => void };
  readonly stderr: { readonly write: (str: string) => void };
}

export function writeSuccessOutput(
  streams: OutputStreams,
  options: {
    readonly json: boolean;
    readonly command: string;
    readonly data: unknown;
    readonly humanText: string;
    readonly advisories?: readonly string[];
  },
): void {
  if (options.json) {
    const validated = CliEnvelopeSchema.parse({
      ok: true,
      exitCode: 0,
      command: options.command,
      data: options.data,
      ...(options.advisories && options.advisories.length > 0
        ? { advisories: [...options.advisories] }
        : {}),
    });
    streams.stdout.write(`${JSON.stringify(validated, null, 2)}\n`);
    return;
  }

  streams.stdout.write(
    options.humanText.endsWith("\n") ? options.humanText : `${options.humanText}\n`,
  );
  if (options.advisories) {
    for (const advisory of options.advisories) {
      streams.stderr.write(`advisory: ${advisory}\n`);
    }
  }
}

export function writeErrorOutput(
  streams: OutputStreams,
  options: {
    readonly json: boolean;
    readonly command: string;
    readonly error: WpkgError;
    readonly advisories?: readonly string[];
  },
): WpkgExitCode {
  if (options.json) {
    const details = normalizeCliErrorDetails(options.error.code, options.error.details);
    const result = CliEnvelopeSchema.safeParse({
      ok: false,
      exitCode: options.error.exitCode,
      command: options.command,
      error: {
        code: options.error.code,
        message: options.error.message,
        ...(details !== undefined ? { details } : {}),
      },
      ...(options.advisories && options.advisories.length > 0
        ? { advisories: [...options.advisories] }
        : {}),
    });
    const envelope = result.success ? result.data : CliEnvelopeSchema.parse({
      ok: false,
      exitCode: EXIT_IO_OR_CORRUPT,
      command: options.command,
      error: {
        code: "INTERNAL_ERROR",
        message: `Invalid CLI error payload for ${options.error.code}: ${result.error.issues.map(issue => issue.message).join("; ")}`,
      },
    });
    streams.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
    return envelope.exitCode;
  }

  streams.stderr.write(`error [${options.error.code}]: ${options.error.message}\n`);
  return options.error.exitCode;
}
