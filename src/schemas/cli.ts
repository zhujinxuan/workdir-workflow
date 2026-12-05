import { z } from "zod";

export const EXIT_OK = 0 as const;
export const EXIT_DOCTOR_OR_CHECK = 1 as const;
export const EXIT_USAGE_OR_FREEZE = 2 as const;
export const EXIT_PRECONDITION = 3 as const;
export const EXIT_IO_OR_CORRUPT = 4 as const;

export const WpkgExitCodeSchema = z.union([
  z.literal(EXIT_OK),
  z.literal(EXIT_DOCTOR_OR_CHECK),
  z.literal(EXIT_USAGE_OR_FREEZE),
  z.literal(EXIT_PRECONDITION),
  z.literal(EXIT_IO_OR_CORRUPT),
]);

export type WpkgExitCode = z.infer<typeof WpkgExitCodeSchema>;

export const CliErrorDetailSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: z.unknown().optional(),
  })
  .strict();

export type CliErrorDetail = z.infer<typeof CliErrorDetailSchema>;

export const CliEnvelopeSchema = z
  .object({
    ok: z.boolean(),
    exitCode: WpkgExitCodeSchema,
    command: z.string().min(1),
    data: z.unknown().optional(),
    error: CliErrorDetailSchema.optional(),
    advisories: z.array(z.string()).optional(),
  })
  .strict();

export type CliEnvelope = z.infer<typeof CliEnvelopeSchema>;
