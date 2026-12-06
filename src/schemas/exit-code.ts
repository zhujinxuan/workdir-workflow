import { z } from "zod";

export const EXIT_OK = 0 as const;
export const EXIT_DOCTOR_OR_CHECK = 1 as const;
export const EXIT_USAGE_OR_FREEZE = 2 as const;
export const EXIT_PRECONDITION = 3 as const;
export const EXIT_IO_OR_CORRUPT = 4 as const;

export const WpkgErrorExitCodeSchema = z.union([
  z.literal(EXIT_DOCTOR_OR_CHECK),
  z.literal(EXIT_USAGE_OR_FREEZE),
  z.literal(EXIT_PRECONDITION),
  z.literal(EXIT_IO_OR_CORRUPT),
]);

export const WpkgExitCodeSchema = z.union([z.literal(EXIT_OK), WpkgErrorExitCodeSchema]);
export type WpkgExitCode = z.infer<typeof WpkgExitCodeSchema>;
