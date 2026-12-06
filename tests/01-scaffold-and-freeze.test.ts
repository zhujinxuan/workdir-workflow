import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliEnvelopeSchema, CliErrorDetailSchema, CliInformationalResultSchema } from "../src/schemas/cli.ts";
import { WpkgConfigSchema } from "../src/schemas/config.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli", "wpkg.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix = "wpkg-t01-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTempConfig(dir: string, payload: unknown, filename = "wpkg.config.json"): string {
  const configPath = path.join(dir, filename);
  fs.writeFileSync(configPath, JSON.stringify(payload, null, 2), "utf8");
  return configPath;
}

function runWpkg(
  args: readonly string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  const proc = Bun.spawnSync(["bun", CLI_ENTRY, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: { ...process.env, TZ: "UTC", ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function listTreeEntries(rootDir: string): string[] {
  const entries: string[] = [];
  function walk(dir: string) {
    const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const full = path.join(dir, item.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      entries.push(`${item.isDirectory() ? "D" : "F"}:${rel}`);
      if (item.isDirectory()) {
        walk(full);
      }
    }
  }
  walk(rootDir);
  return entries;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("wpkg scaffold and case new", () => {
  test("shipped wpkg.config.example.json validates against WpkgConfigSchema and --help exposes all 4 groups", () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "wpkg.config.example.json"), "utf8"),
    );
    const parsedConfig = WpkgConfigSchema.safeParse(raw);
    expect(parsedConfig.success).toBe(true);

    const tmp = makeTempDir();
    const res = runWpkg(["--help"], { cwd: tmp });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("project");
    expect(res.stdout).toContain("case");
    expect(res.stdout).toContain("pkg");
    expect(res.stdout).toContain("blob");
  });

  test("help and version retain their human text in one strict JSON success envelope", () => {
    const cwd = makeTempDir();
    for (const args of [["--help"], ["pkg", "draft", "--help"], ["--version"]]) {
      const human = runWpkg(args, { cwd });
      const json = runWpkg([...args, "--json"], { cwd });
      expect(human.exitCode).toBe(0);
      expect(json.exitCode).toBe(0);
      expect(json.stderr).toBe("");
      const envelope = CliEnvelopeSchema.parse(JSON.parse(json.stdout));
      expect(envelope.ok).toBe(true);
      expect(CliInformationalResultSchema.parse(envelope.data).text).toBe(human.stdout);
    }
  });

  test("Dispatch bundle fact errors require exact bundle and dispatch fields", () => {
    const valid = { code: "BUNDLE_FACT_MISMATCH", message: "Bundle differs from its prior send", details: { bundle: "archive.zip", dispatchId: "d01" } };
    expect(CliErrorDetailSchema.parse(valid)).toEqual(valid);
    for (const details of [
      { bundle: "archive.zip" },
      { bundle: "archive.zip", dispatchId: "d1" },
      { bundle: "archive.zip", dispatchId: "d01", unexpected: true },
    ]) {
      expect(CliErrorDetailSchema.safeParse({ ...valid, details }).success).toBe(false);
    }
  });

  test("wpkg case new creates <root>/<project>/<YYYY-MM-DD>-<slug>/{drafts,store} and returns --json envelope with exit 0", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });

    const res = runWpkg(
      ["case", "new", "wind-study", "--project", "kangping", "--json", "--config", configPath],
      { cwd: tmp },
    );

    expect(res.exitCode).toBe(0);
    const envelope = CliEnvelopeSchema.parse(JSON.parse(res.stdout));
    expect(envelope.ok).toBe(true);
    expect(envelope.exitCode).toBe(0);
    expect(envelope.command).toBe("case new");

    const now = new Date();
    const yyyy = String(now.getUTCFullYear());
    const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(now.getUTCDate()).padStart(2, "0");
    const expectedCaseDir = path.join(workdirsRoot, "kangping", `${yyyy}-${mm}-${dd}-wind-study`);

    expect(fs.existsSync(path.join(expectedCaseDir, "drafts"))).toBe(true);
    expect(fs.existsSync(path.join(expectedCaseDir, "store"))).toBe(true);

    // Re-creating the same Case fails with exit 3 (CASE_ALREADY_EXISTS)
    const dupRes = runWpkg(
      ["case", "new", "wind-study", "--project", "kangping", "--json"],
      { cwd: tmp, env: { WPKG_CONFIG: configPath } },
    );
    expect(dupRes.exitCode).toBe(3);
    const dupEnv = CliEnvelopeSchema.parse(JSON.parse(dupRes.stdout));
    expect(dupEnv.ok).toBe(false);
    expect(dupEnv.exitCode).toBe(3);
    expect(dupEnv.error?.code).toBe("CASE_ALREADY_EXISTS");
  });

  test("wpkg case new supports --root, --title, WPKG_CONFIG, and human output", () => {
    const tmp = makeTempDir();
    const defaultRoot = path.join(tmp, "default-workdirs");
    const overrideRoot = path.join(tmp, "custom-workdirs");
    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.mkdirSync(overrideRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot });

    const res = runWpkg(
      [
        "case",
        "new",
        "layout-v1",
        "--project",
        "dingyuan",
        "--root",
        overrideRoot,
        "--title",
        "Layout V1",
      ],
      { cwd: tmp, env: { WPKG_CONFIG: configPath } },
    );

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("Created case");
    expect(fs.existsSync(defaultRoot)).toBe(true);
    expect(fs.readdirSync(defaultRoot)).toEqual([]);
    const projectEntries = fs.readdirSync(path.join(overrideRoot, "dingyuan"));
    expect(projectEntries.length).toBe(1);
    const createdDir = path.join(overrideRoot, "dingyuan", projectEntries[0]!);
    expect(fs.existsSync(path.join(createdDir, "drafts"))).toBe(true);
    expect(fs.existsSync(path.join(createdDir, "store"))).toBe(true);
  });

  test("invalid wpkg.config.json schema fails with exit 2 and valid --json error envelope; corrupt JSON fails with exit 4", () => {
    const tmp = makeTempDir();
    const badSchemaConfig = writeTempConfig(tmp, {
      defaultRoot: path.join(tmp, "workdirs"),
      unexpectedField: true,
    });

    const resSchema = runWpkg(
      ["--json", "--config", badSchemaConfig, "case", "new", "valid-slug", "--project", "kangping"],
      { cwd: tmp },
    );
    expect(resSchema.exitCode).toBe(2);
    const envSchema = CliEnvelopeSchema.parse(JSON.parse(resSchema.stdout));
    expect(envSchema.ok).toBe(false);
    expect(envSchema.exitCode).toBe(2);
    expect(envSchema.error?.code).toBe("INVALID_CONFIG");

    const corruptPath = path.join(tmp, "corrupt.json");
    fs.writeFileSync(corruptPath, "{ not valid json", "utf8");
    const resCorrupt = runWpkg(
      ["case", "new", "valid-slug", "--project", "kangping", "--json", "--config", corruptPath],
      { cwd: tmp },
    );
    expect(resCorrupt.exitCode).toBe(4);
    const envCorrupt = CliEnvelopeSchema.parse(JSON.parse(resCorrupt.stdout));
    expect(envCorrupt.ok).toBe(false);
    expect(envCorrupt.exitCode).toBe(4);
    expect(envCorrupt.error?.code).toBe("CONFIG_CORRUPT_JSON");
  });

  test("invalid usage and invalid case slugs fail with exit 2 and valid --json error envelope", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });

    const badSlugs = [
      "UpperCase",
      "-leading-hyphen",
      "bad_underscore",
      "this-slug-is-way-longer-than-24-chars",
    ];
    for (const slug of badSlugs) {
      const res = runWpkg(
        ["case", "new", slug, "--project", "kangping", "--json", "--config", configPath],
        { cwd: tmp },
      );
      expect(res.exitCode).toBe(2);
      const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout));
      expect(env.ok).toBe(false);
      expect(env.exitCode).toBe(2);
      expect(env.error?.code).toBe("INVALID_SLUG");
    }

    // Missing required --project flag
    const missingFlag = runWpkg(
      ["case", "new", "valid-slug", "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(missingFlag.exitCode).toBe(2);
    const missingEnv = CliEnvelopeSchema.parse(JSON.parse(missingFlag.stdout));
    expect(missingEnv.ok).toBe(false);
    expect(missingEnv.exitCode).toBe(2);

    // Unknown command
    const unknownCmd = runWpkg(["bogus", "--json"], { cwd: tmp });
    expect(unknownCmd.exitCode).toBe(2);
    const unknownEnv = CliEnvelopeSchema.parse(JSON.parse(unknownCmd.stdout));
    expect(unknownEnv.ok).toBe(false);
    expect(unknownEnv.exitCode).toBe(2);
  });

  test("frozen v1-v4 guard refuses cwd, child dir, and target paths with workdir-dag.yaml (exit 2, zero disk writes, re-ingest guidance)", () => {
    const tmp = makeTempDir();
    const cleanRoot = path.join(tmp, "clean-workdirs");
    fs.mkdirSync(cleanRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: cleanRoot });

    const frozenRoot = path.join(tmp, "legacy-workdir");
    const frozenChild = path.join(frozenRoot, "step-01-calc", "nested");
    fs.mkdirSync(frozenChild, { recursive: true });
    fs.writeFileSync(path.join(frozenRoot, "workdir-dag.yaml"), "format: 4\nsteps: {}\n", "utf8");
    const beforeSnapshot = listTreeEntries(tmp);

    // 1. Inside frozen root itself
    const inRoot = runWpkg(
      ["case", "new", "new-case", "--project", "kangping", "--json", "--config", configPath],
      { cwd: frozenRoot },
    );
    expect(inRoot.exitCode).toBe(2);
    const inRootEnv = CliEnvelopeSchema.parse(JSON.parse(inRoot.stdout));
    expect(inRootEnv.ok).toBe(false);
    expect(inRootEnv.error?.code).toBe("FROZEN_V1_V4_WORKTREE");
    expect(inRootEnv.error?.message).toContain("wpkg case new");
    expect(inRootEnv.error?.message).toContain("wpkg pkg ingest");

    // 2. Inside nested child of frozen root
    const inChild = runWpkg(
      ["blob", "status", "--json", "--config", configPath],
      { cwd: frozenChild },
    );
    expect(inChild.exitCode).toBe(2);
    const inChildEnv = CliEnvelopeSchema.parse(JSON.parse(inChild.stdout));
    expect(inChildEnv.error?.code).toBe("FROZEN_V1_V4_WORKTREE");

    // 3. Clean cwd, targeting --root inside frozen directory (human mode)
    const targetFrozen = runWpkg(
      ["case", "new", "new-case", "--project", "kangping", "--root", frozenChild, "--config", configPath],
      { cwd: tmp },
    );
    expect(targetFrozen.exitCode).toBe(2);
    expect(targetFrozen.stderr).toContain("wpkg case new");
    expect(targetFrozen.stderr).toContain("wpkg pkg ingest");

    // Verify ZERO disk writes occurred anywhere under tmp
    expect(listTreeEntries(tmp)).toEqual(beforeSnapshot);
  });

  test("freeze refuses help from frozen trees and writes through a linked Project or Delivery", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const frozen = path.join(tmp, "legacy");
    const nested = path.join(frozen, "v4");
    const project = path.join(workdirsRoot, "project");
    const deliveries = path.join(project, "deliveries");
    fs.mkdirSync(deliveries, { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(frozen, "workdir-dag.yaml"), "format: 4\n");
    const metadata = path.join(nested, "delivery.yaml");
    fs.writeFileSync(metadata, "keep my data\n");
    fs.symlinkSync(nested, path.join(workdirsRoot, "alias"), "junction");
    fs.symlinkSync(nested, path.join(deliveries, "2026-01-01-old"), "junction");
    const caseDir = path.join(project, "2026-01-01-case");
    fs.mkdirSync(path.join(caseDir, "store"), { recursive: true });
    fs.symlinkSync(nested, path.join(caseDir, "drafts"), "junction");
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const before = listTreeEntries(tmp);
    for (const { args, cwd } of [
      { args: ["--help"], cwd: frozen },
      { args: ["case", "new", "trial", "--project", "alias"], cwd: tmp },
      { args: ["project", "retitle", "delivery:2026-01-01-old", "Changed", "--project", "project"], cwd: tmp },
      { args: ["pkg", "trace", "delivery:2026-01-01-old", "--project", "project"], cwd: tmp },
      { args: ["pkg", "draft", "new", "trial", "--case", caseDir], cwd: tmp },
    ]) {
      const result = runWpkg([...args, "--json", "--config", configPath], { cwd });
      expect(result.exitCode).toBe(2);
      expect(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
    }
    expect(listTreeEntries(tmp)).toEqual(before);
    expect(fs.readFileSync(metadata, "utf8")).toBe("keep my data\n");
  });
});
