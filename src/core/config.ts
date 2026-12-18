import fs from "node:fs";
import path from "node:path";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import { WpkgConfigSchema, type WpkgConfig } from "../schemas/config.ts";
import { WpkgError } from "./exit.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

export function resolveConfigPath(
  explicitPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    return path.resolve(explicitPath);
  }
  const envPath = env.WPKG_CONFIG;
  if (envPath !== undefined && envPath.trim().length > 0) {
    return path.resolve(envPath);
  }
  return path.join(REPO_ROOT, "wpkg.config.json");
}

export function loadWpkgConfig(
  explicitPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly configPath: string; readonly config: WpkgConfig } {
  const configPath = resolveConfigPath(explicitPath, env);

  let rawText: string;
  try {
    rawText = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CONFIG_READ_ERROR",
      `Failed to read wpkg config at ${configPath}: ${reason}`,
      { configPath },
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new WpkgError(
      EXIT_IO_OR_CORRUPT,
      "CONFIG_CORRUPT_JSON",
      `Invalid JSON in wpkg config at ${configPath}: ${reason}`,
      { configPath },
    );
  }

  const parsed = WpkgConfigSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new WpkgError(
      EXIT_USAGE_OR_FREEZE,
      "INVALID_CONFIG",
      `Invalid wpkg config schema at ${configPath}: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ")}`,
      {
        configPath,
        issues: parsed.error.issues,
      },
    );
  }

  if (parsed.data.projectSync && !parsed.data.hostId) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "PROJECT_HOST_REQUIRED", "Configure a stable hostId before enabling projectSync.");
  }
  return { configPath, config: parsed.data };
}

export function assertProjectAuthority(config: WpkgConfig): void {
  if (config.projectSync && config.hostId !== config.projectSync.authority) {
    throw new WpkgError(EXIT_PRECONDITION, "PROJECT_AUTHORITY_REQUIRED",
      `Only the designated interactive host (${config.projectSync.authority}) may change Project decisions.`);
  }
}
