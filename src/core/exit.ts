import {
  CliEnvelopeSchema,
  type CliEnvelope,
  type WpkgExitCode,
} from "../schemas/cli.ts";

export interface OutputStreams {
  readonly stdout: { readonly write: (str: string) => void };
  readonly stderr: { readonly write: (str: string) => void };
}

export class WpkgError extends Error {
  readonly exitCode: WpkgExitCode;
  readonly code: string;
  readonly details: unknown;

  constructor(
    exitCode: WpkgExitCode,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "WpkgError";
    this.exitCode = exitCode;
    this.code = code;
    this.details = details;
  }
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
    const rawEnvelope: CliEnvelope = {
      ok: true,
      exitCode: 0,
      command: options.command,
      data: options.data,
      ...(options.advisories && options.advisories.length > 0
        ? { advisories: [...options.advisories] }
        : {}),
    };
    const validated = CliEnvelopeSchema.parse(rawEnvelope);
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
): void {
  if (options.json) {
    const rawEnvelope: CliEnvelope = {
      ok: false,
      exitCode: options.error.exitCode,
      command: options.command,
      error: {
        code: options.error.code,
        message: options.error.message,
        ...(options.error.details !== undefined
          ? { details: options.error.details }
          : {}),
      },
      ...(options.advisories && options.advisories.length > 0
        ? { advisories: [...options.advisories] }
        : {}),
    };
    const validated = CliEnvelopeSchema.parse(rawEnvelope);
    streams.stdout.write(`${JSON.stringify(validated, null, 2)}\n`);
    return;
  }

  streams.stderr.write(`error [${options.error.code}]: ${options.error.message}\n`);
}
