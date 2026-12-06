import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { SealResultSchema } from "../src/schemas/draft.ts";
import {
  CaseCopyResultSchema,
  PackageManifestSchema,
} from "../src/schemas/package.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli", "wpkg.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix = "wpkg-t06-"): string {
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

function parseEnvelope(stdout: string) {
  return CliEnvelopeSchema.parse(JSON.parse(stdout));
}

function setupCase(rootDir: string, project: string, slug: string, configPath: string): string {
  const res = runWpkg(
    ["case", "new", slug, "--project", project, "--json", "--config", configPath],
    { cwd: rootDir },
  );
  if (res.exitCode !== 0) {
    throw new Error(`case new failed (${res.exitCode}): ${res.stdout}\n${res.stderr}`);
  }
  const env = parseEnvelope(res.stdout);
  const data = env.data as { caseDir: string };
  return data.caseDir;
}

function ingestSource(
  caseDir: string,
  slug: string,
  fromPath: string,
  configPath: string,
  cwd: string,
  env?: Record<string, string | undefined>,
) {
  const res = runWpkg(
    ["pkg", "ingest", slug, "--from", fromPath, "--case", caseDir, "--json", "--config", configPath],
    { cwd, ...(env ? { env } : {}) },
  );
  if (res.exitCode !== 0) {
    throw new Error(`ingest failed (${res.exitCode}): ${res.stdout}\n${res.stderr}`);
  }
  return parseEnvelope(res.stdout).data as {
    pkgId: string;
    dirName: string;
    storeDir: string;
  };
}

function buildAndSealScripted(options: {
  caseDir: string;
  slug: string;
  role: "build" | "verify";
  inputs: Record<string, { pkg: string; path?: string }>;
  params?: Record<string, unknown>;
  scriptBody: string;
  configFiles?: Record<string, string>;
  checkPy?: string;
  title?: string;
  configPath: string;
  cwd: string;
  env?: Record<string, string | undefined>;
}) {
  const args = [
    "pkg",
    "draft",
    "new",
    options.slug,
    "--role",
    options.role,
    "--mode",
    "scripted",
    "--case",
    options.caseDir,
    "--json",
    "--config",
    options.configPath,
  ];
  if (options.title) {
    args.push("--title", options.title);
  }
  const createRes = runWpkg(args, { cwd: options.cwd, ...(options.env ? { env: options.env } : {}) });
  if (createRes.exitCode !== 0) {
    throw new Error(`draft new failed (${createRes.exitCode}): ${createRes.stdout}\n${createRes.stderr}`);
  }
  const draftData = parseEnvelope(createRes.stdout).data as { draftId: string; draftDir: string };

  fs.writeFileSync(path.join(draftData.draftDir, "scripts", "run.ts"), options.scriptBody, "utf8");
  if (options.configFiles) {
    for (const [relPath, content] of Object.entries(options.configFiles)) {
      const full = path.join(draftData.draftDir, "config", relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
  }
  if (options.checkPy !== undefined) {
    fs.writeFileSync(path.join(draftData.draftDir, "check.py"), options.checkPy, "utf8");
  }

  const spec = {
    schema: "workdir-pkg-spec/v5",
    role: options.role,
    inputs: options.inputs,
    params: options.params ?? {},
    impl: {
      mode: "scripted",
      runtime: { kind: "system", name: "bun", version: "1.3" },
      externals: [{ name: "bun", assumed: "pure", version: "1.3" }],
      entrypoint: ["bun", "scripts/run.ts"],
    },
  };
  fs.writeFileSync(path.join(draftData.draftDir, "spec.yaml"), YAML.stringify(spec), "utf8");

  const sealRes = runWpkg(
    ["pkg", "seal", draftData.draftId, "--case", options.caseDir, "--json", "--config", options.configPath],
    { cwd: options.cwd, ...(options.env ? { env: options.env } : {}) },
  );
  if (sealRes.exitCode !== 0) {
    throw new Error(`seal failed (${sealRes.exitCode}): ${sealRes.stdout}\n${sealRes.stderr}`);
  }
  const envParsed = parseEnvelope(sealRes.stdout);
  return {
    seal: SealResultSchema.parse(envParsed.data),
    advisories: envParsed.advisories ?? [],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Ticket 06: Closure Copy, Seeding, Auto-Pull, Depth, Diff & Trace", () => {
  test("cross-Case wpkg case copy preserves pkg_id verbatim, excludes revised_from & unrequested Verify, re-hardlinks Source, and is idempotent", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });

    const caseA = setupCase(tmp, "kangping", "case-a", configPath);
    const caseB = setupCase(tmp, "dingyuan", "case-b", configPath);

    // 1. Source in Case A
    const rawDir = path.join(tmp, "raw-input");
    fs.mkdirSync(rawDir, { recursive: true });
    fs.writeFileSync(path.join(rawDir, "wind.csv"), "t,v\n1,8.5\n", "utf8");
    const srcPkg = ingestSource(caseA, "raw-wind", rawDir, configPath, tmp);

    // 2. Build1 (superseded trial) + Build1Rev (with revised_from pointing to Build1)
    const { seal: build1Old } = buildAndSealScripted({
      caseDir: caseA,
      slug: "step-one",
      role: "build",
      inputs: { raw: { pkg: srcPkg.pkgId } },
      params: { scale: 1 },
      scriptBody: `
        import fs from "node:fs";
        import path from "node:path";
        const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
        fs.writeFileSync(path.join(ctx.out_dir, "b1.txt"), "old-b1", "utf8");
      `,
      configPath,
      cwd: tmp,
    });

    // Create Build1Rev manually with revised_from pointing to build1Old
    const revDraftRes = runWpkg(
      ["pkg", "draft", "new", "step-one", "--role", "build", "--mode", "scripted", "--case", caseA, "--json", "--config", configPath],
      { cwd: tmp },
    );
    const revDraft = parseEnvelope(revDraftRes.stdout).data as { draftId: string; draftDir: string };
    const revMetaPath = path.join(revDraft.draftDir, ".draft.json");
    const revMeta = JSON.parse(fs.readFileSync(revMetaPath, "utf8")) as Record<string, unknown>;
    revMeta.revised_from = build1Old.pkgId;
    fs.writeFileSync(revMetaPath, JSON.stringify(revMeta, null, 2), "utf8");
    fs.writeFileSync(
      path.join(revDraft.draftDir, "scripts", "run.ts"),
      `
        import fs from "node:fs";
        import path from "node:path";
        const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
        fs.writeFileSync(path.join(ctx.out_dir, "b1.txt"), "new-b1", "utf8");
      `,
      "utf8",
    );
    fs.writeFileSync(
      path.join(revDraft.draftDir, "spec.yaml"),
      YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "build",
        inputs: { raw: { pkg: srcPkg.pkgId } },
        params: { scale: 2 },
        impl: {
          mode: "scripted",
          runtime: { kind: "system", name: "bun", version: "1.3" },
          externals: [{ name: "bun", assumed: "pure", version: "1.3" }],
          entrypoint: ["bun", "scripts/run.ts"],
        },
      }),
      "utf8",
    );
    const build1Rev = SealResultSchema.parse(
      parseEnvelope(
        runWpkg(["pkg", "seal", revDraft.draftId, "--case", caseA, "--json", "--config", configPath], { cwd: tmp }).stdout,
      ).data,
    );

    // 3. Build2 depending on Build1Rev
    const { seal: build2 } = buildAndSealScripted({
      caseDir: caseA,
      slug: "step-two",
      role: "build",
      inputs: { b1: { pkg: build1Rev.pkgId } },
      params: { mode: "final" },
      title: "Build Two Title",
      configFiles: { "settings.json": '{"k":1}\n' },
      checkPy: "import sys\nsys.exit(0)\n",
      scriptBody: `
        import fs from "node:fs";
        import path from "node:path";
        const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
        const b1 = fs.readFileSync(path.join(ctx.inputs.b1.out_dir, "b1.txt"), "utf8");
        fs.writeFileSync(path.join(ctx.out_dir, "b2.txt"), b1 + "+b2", "utf8");
      `,
      configPath,
      cwd: tmp,
    });

    // 4. Verify1 attached to Build1Rev (should NOT be copied when targeting Build2)
    const { seal: verify1 } = buildAndSealScripted({
      caseDir: caseA,
      slug: "qa-b1",
      role: "verify",
      inputs: { target: { pkg: build1Rev.pkgId } },
      scriptBody: `
        import fs from "node:fs";
        import path from "node:path";
        const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
        fs.writeFileSync(path.join(ctx.out_dir, "report.md"), "# QA OK\\n", "utf8");
      `,
      configPath,
      cwd: tmp,
    });

    // Copy Build2 cross-Case into Case B (omitting --from-case, using --project kangping + short prefix)
    const build2Short = build2.pkgId.slice("sha256:".length, "sha256:".length + 10);
    const copyRes = runWpkg(
      ["case", "copy", build2Short, "--project", "kangping", "--case", caseB, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(copyRes.exitCode).toBe(0);
    const copyData = CaseCopyResultSchema.parse(parseEnvelope(copyRes.stdout).data);

    expect(copyData.targetCaseDir).toBe(caseB);
    expect(copyData.copiedCount).toBe(3); // srcPkg, build1Rev, build2
    expect(copyData.reusedCount).toBe(0);
    expect(copyData.packages.map((p) => p.pkgId)).toEqual([srcPkg.pkgId, build1Rev.pkgId, build2.pkgId]);
    expect(copyData.packages.map((p) => p.role)).toEqual(["source", "build", "build"]);

    // Store in Case B must NOT contain build1Old (revised_from sibling) or verify1
    const caseBDirs = fs.readdirSync(path.join(caseB, "store"));
    expect(caseBDirs).toHaveLength(3);
    expect(caseBDirs).not.toContain(build1Old.dirName);
    expect(caseBDirs).not.toContain(verify1.dirName);

    // Identical manifest.json and pkg_id preserved verbatim (not flattened to Source)
    const copiedBuild2Manifest = PackageManifestSchema.parse(
      JSON.parse(fs.readFileSync(path.join(caseB, "store", build2.dirName, "manifest.json"), "utf8")),
    );
    expect(copiedBuild2Manifest.pkg_id).toBe(build2.pkgId);
    expect(copiedBuild2Manifest.identity.role).toBe("build");
    expect(fs.readFileSync(path.join(caseB, "store", build2.dirName, "README.md"), "utf8")).toContain("Build Two Title");
    expect(fs.existsSync(path.join(caseB, "store", build2.dirName, "check.py"))).toBe(true);

    // Source in Case B is hardlinked to .wpkg-blobs/ with nlink > 1 and 0444 mode
    const copiedSrcOut = path.join(caseB, "store", srcPkg.dirName, "out", "wind.csv");
    const srcStat = fs.statSync(copiedSrcOut);
    expect(srcStat.nlink).toBeGreaterThan(1);
    expect(srcStat.mode & 0o222).toBe(0);

    // Second copy is idempotent (reusedCount = 3, copiedCount = 0)
    const copyAgain = runWpkg(
      ["case", "copy", build2.pkgId, "--from-case", caseA, "--case", caseB, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(copyAgain.exitCode).toBe(0);
    const copyAgainData = CaseCopyResultSchema.parse(parseEnvelope(copyAgain.stdout).data);
    expect(copyAgainData.copiedCount).toBe(0);
    expect(copyAgainData.reusedCount).toBe(3);

    // Explicitly targeting Verify1 copies Verify1 (reusing Source + Build1Rev already in Case B)
    const copyVerify = runWpkg(
      ["case", "copy", verify1.pkgId, "--from-case", caseA, "--case", caseB, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(copyVerify.exitCode).toBe(0);
    const copyVerifyData = CaseCopyResultSchema.parse(parseEnvelope(copyVerify.stdout).data);
    expect(copyVerifyData.copiedCount).toBe(1);
    expect(copyVerifyData.reusedCount).toBe(2);
    expect(copyVerifyData.packages.map((p) => p.pkgId)).toEqual([srcPkg.pkgId, build1Rev.pkgId, verify1.pkgId]);

    // Invalid target fails cleanly (non-existent pkg_ref -> Exit 3)
    const missingRes = runWpkg(
      ["case", "copy", "deadbeef", "--from-case", caseA, "--case", caseB, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(missingRes.exitCode).toBe(3);
  });
});
