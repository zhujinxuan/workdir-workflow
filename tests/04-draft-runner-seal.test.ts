import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { DraftMetaSchema, V5ContextSchema } from "../src/schemas/draft.ts";
import { PackageManifestSchema, parseSpecYaml } from "../src/schemas/package.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli", "wpkg.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix = "wpkg-t04-"): string {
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("wpkg pkg draft lifecycle", () => {
  test("draft new, list, discard, concurrent same-slug isolation, and bare-slug ambiguity refusal", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "draft-case", configPath);

    // 1. Create first hosted build draft
    const new1 = runWpkg(
      [
        "pkg",
        "draft",
        "new",
        "ppu-calc",
        "--title",
        "First PPU Run",
        "--case",
        caseDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(new1.exitCode).toBe(0);
    const env1 = parseEnvelope(new1.stdout);
    expect(env1.ok).toBe(true);
    const d1 = env1.data as {
      slug: string;
      draftId: string;
      draft6: string;
      draftDir: string;
      role: string;
      mode: string;
    };
    expect(d1.slug).toBe("ppu-calc");
    expect(d1.draft6).toMatch(/^[0-9a-f]{6}$/);
    expect(d1.draftId).toBe(`ppu-calc-${d1.draft6}`);
    expect(d1.role).toBe("build");
    expect(d1.mode).toBe("hosted");
    expect(fs.existsSync(path.join(d1.draftDir, "out"))).toBe(true);
    expect(fs.existsSync(path.join(d1.draftDir, "work"))).toBe(true);
    expect(fs.existsSync(path.join(d1.draftDir, "config"))).toBe(true);
    expect(fs.existsSync(path.join(d1.draftDir, "scripts"))).toBe(false);
    expect(fs.readFileSync(path.join(d1.draftDir, "README.md"), "utf8")).toBe("# First PPU Run\n");

    const meta1 = DraftMetaSchema.parse(
      JSON.parse(fs.readFileSync(path.join(d1.draftDir, ".draft.json"), "utf8")),
    );
    expect(meta1.draft_id).toBe(d1.draftId);
    const spec1 = parseSpecYaml(fs.readFileSync(path.join(d1.draftDir, "spec.yaml"), "utf8"));
    expect(spec1.role).toBe("build");
    expect(spec1.impl.mode).toBe("hosted");

    // 2. Create second concurrent scripted verify draft with same slug
    const new2 = runWpkg(
      [
        "pkg",
        "draft",
        "new",
        "ppu-calc",
        "--role",
        "verify",
        "--mode",
        "scripted",
        "--case",
        caseDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(new2.exitCode).toBe(0);
    const d2 = parseEnvelope(new2.stdout).data as {
      slug: string;
      draftId: string;
      draft6: string;
      draftDir: string;
      role: string;
      mode: string;
    };
    expect(d2.draftId).not.toBe(d1.draftId);
    expect(d2.role).toBe("verify");
    expect(d2.mode).toBe("scripted");
    expect(fs.existsSync(path.join(d2.draftDir, "scripts"))).toBe(true);
    expect(fs.existsSync(path.join(d2.draftDir, "README.md"))).toBe(false);
    const spec2 = parseSpecYaml(fs.readFileSync(path.join(d2.draftDir, "spec.yaml"), "utf8"));
    expect(spec2.role).toBe("verify");
    expect(spec2.impl.mode).toBe("scripted");

    // 3. List drafts sorted by created_at
    const listRes = runWpkg(
      ["pkg", "draft", "list", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(listRes.exitCode).toBe(0);
    const listData = parseEnvelope(listRes.stdout).data as {
      drafts: Array<{ draft_id: string; slug: string }>;
    };
    expect(listData.drafts.map((x) => x.draft_id)).toEqual([d1.draftId, d2.draftId]);

    // 4. Bare <slug> fails with Exit 2 when ambiguous
    const ambigRes = runWpkg(
      ["pkg", "draft", "discard", "ppu-calc", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(ambigRes.exitCode).toBe(2);
    const ambigEnv = parseEnvelope(ambigRes.stdout);
    expect(ambigEnv.ok).toBe(false);
    expect(ambigEnv.error?.code).toBe("AMBIGUOUS_DRAFT_REF");
    expect(fs.existsSync(d1.draftDir)).toBe(true);
    expect(fs.existsSync(d2.draftDir)).toBe(true);

    // 5. Exact <slug>-<draft6> discards d2
    const discardExact = runWpkg(
      ["pkg", "draft", "discard", d2.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(discardExact.exitCode).toBe(0);
    expect(fs.existsSync(d2.draftDir)).toBe(false);
    expect(fs.existsSync(d1.draftDir)).toBe(true);

    // 6. Now bare <slug> is unambiguous and discards d1
    const discardBare = runWpkg(
      ["pkg", "draft", "discard", "ppu-calc", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(discardBare.exitCode).toBe(0);
    expect(fs.existsSync(d1.draftDir)).toBe(false);

    // 7. Missing draft fails with Exit 3
    const missingRes = runWpkg(
      ["pkg", "draft", "discard", "ppu-calc", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(missingRes.exitCode).toBe(3);
    expect(parseEnvelope(missingRes.stdout).error?.code).toBe("DRAFT_NOT_FOUND");
  });

  test("hosted mode placeholder substitution, atomic seal, work/ exclusion, and cache-hit reuse", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "hosted-case", configPath);

    // Ingest a Source package
    const srcDir = path.join(tmp, "raw-input");
    fs.mkdirSync(path.join(srcDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(srcDir, "sub", "data.txt"), "42", "utf8");
    const ingestRes = runWpkg(
      ["pkg", "ingest", "raw-src", "--from", srcDir, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(ingestRes.exitCode).toBe(0);
    const srcPkgId = (parseEnvelope(ingestRes.stdout).data as { pkgId: string }).pkgId;

    // Create hosted build draft
    const newRes = runWpkg(
      [
        "pkg",
        "draft",
        "new",
        "hosted-build",
        "--title",
        "Hosted Calc",
        "--case",
        caseDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(newRes.exitCode).toBe(0);
    const draft = parseEnvelope(newRes.stdout).data as { draftId: string; draftDir: string };

    // Put config file and scratch work/ file
    fs.writeFileSync(path.join(draft.draftDir, "config", "settings.json"), '{"factor":2}\n', "utf8");
    fs.writeFileSync(path.join(draft.draftDir, "work", "scratch.tmp"), "ignore-me", "utf8");

    const scriptExpr =
      "const fs=require('fs'),path=require('path');" +
      "const [inp,cfg,out,scale]=process.argv.slice(1);" +
      "const val=Number(fs.readFileSync(inp,'utf8').trim());" +
      "const c=JSON.parse(fs.readFileSync(path.join(cfg,'settings.json'),'utf8'));" +
      "fs.writeFileSync(path.join(out,'result.txt'),String(val*c.factor*Number(scale)));";

    const spec = {
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {
        raw: { pkg: srcPkgId, path: "sub/data.txt" },
      },
      params: {
        scale: 3,
      },
      impl: {
        mode: "hosted",
        runtime: { kind: "system", name: "bun", version: "1.3" },
        externals: [{ name: "bun-runtime", assumed: "pure" }],
        commands: [["bun", "-e", scriptExpr, "{inputs.raw}", "{config}", "{out}", "{params.scale}"]],
      },
    };
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify(spec), "utf8");

    // draft run executes command cleanly
    const runRes = runWpkg(
      ["pkg", "draft", "run", "hosted-build", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(runRes.exitCode).toBe(0);
    const runData = parseEnvelope(runRes.stdout).data as {
      draftId: string;
      outputs: Array<{ path: string; size: number; sha256: string }>;
    };
    expect(runData.draftId).toBe(draft.draftId);
    expect(runData.outputs.map((o) => o.path)).toEqual(["result.txt"]);
    expect(fs.readFileSync(path.join(draft.draftDir, "out", "result.txt"), "utf8")).toBe("252");

    // seal commits atomically into store/<slug>-<short8>/ and retires draft
    const sealRes = runWpkg(
      ["pkg", "seal", "hosted-build", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(sealRes.exitCode).toBe(0);
    const sealData = parseEnvelope(sealRes.stdout).data as {
      status: string;
      pkgId: string;
      dirName: string;
      storeDir: string;
    };
    expect(sealData.status).toBe("sealed");
    expect(sealData.dirName).toMatch(/^hosted-build-[0-9a-f]{8}$/);
    expect(fs.existsSync(draft.draftDir)).toBe(false);
    expect(fs.existsSync(path.join(sealData.storeDir, "work"))).toBe(false);
    expect(fs.existsSync(path.join(sealData.storeDir, ".draft.json"))).toBe(false);
    expect(fs.existsSync(path.join(sealData.storeDir, "config", "settings.json"))).toBe(true);
    expect(fs.readFileSync(path.join(sealData.storeDir, "README.md"), "utf8")).toBe("# Hosted Calc\n");
    expect(fs.readFileSync(path.join(sealData.storeDir, "out", "result.txt"), "utf8")).toBe("252");

    const manifest = PackageManifestSchema.parse(
      JSON.parse(fs.readFileSync(path.join(sealData.storeDir, "manifest.json"), "utf8")),
    );
    expect(manifest.pkg_id).toBe(sealData.pkgId);
    expect(manifest.meta.hermeticity).toBe("assumed-pure");
    expect(manifest.identity.out_tree).toBeUndefined();
    expect(manifest.outputs.map((o) => o.path)).toEqual(["result.txt"]);

    // Second draft with identical spec+config hits Store cache without executing broken command
    const newRes2 = runWpkg(
      ["pkg", "draft", "new", "hosted-build", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(newRes2.exitCode).toBe(0);
    const draft2 = parseEnvelope(newRes2.stdout).data as { draftDir: string; draftId: string };
    fs.writeFileSync(path.join(draft2.draftDir, "config", "settings.json"), '{"factor":2}\n', "utf8");
    fs.writeFileSync(path.join(draft2.draftDir, "spec.yaml"), YAML.stringify(spec), "utf8");

    const seal2Res = runWpkg(
      ["pkg", "seal", draft2.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(seal2Res.exitCode).toBe(0);
    const seal2Data = parseEnvelope(seal2Res.stdout).data as {
      status: string;
      pkgId: string;
      storeDir: string;
    };
    expect(seal2Data.status).toBe("reused");
    expect(seal2Data.pkgId).toBe(sealData.pkgId);
    expect(seal2Data.storeDir).toBe(sealData.storeDir);
    expect(fs.existsSync(draft2.draftDir)).toBe(false);

    // Unknown placeholder fails with Exit 2
    const newRes3 = runWpkg(
      ["pkg", "draft", "new", "bad-ph", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    const draft3 = parseEnvelope(newRes3.stdout).data as { draftDir: string };
    const badSpec = {
      ...spec,
      impl: {
        ...spec.impl,
        commands: [["bun", "-e", "console.log(process.argv[1])", "{params.missing_key}"]],
      },
    };
    fs.writeFileSync(path.join(draft3.draftDir, "spec.yaml"), YAML.stringify(badSpec), "utf8");
    const badRun = runWpkg(
      ["pkg", "draft", "run", "bad-ph", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(badRun.exitCode).toBe(2);
    expect(parseEnvelope(badRun.stdout).error?.code).toBe("UNKNOWN_PLACEHOLDER");
  });

  test("scripted mode V5_CONTEXT, scripts/ junk filtering, uv repo pinning, and dirty-repo refusal at seal", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });

    // Create temporary clean git repo with uv.lock
    const repoDir = path.join(tmp, "fake-toolshed");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "uv.lock"), "version = 1\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "README.md"), "toolshed\n", "utf8");

    const runGit = (args: string[]) => {
      const proc = Bun.spawnSync(["git", "-C", repoDir, ...args], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
      }
      return proc.stdout.toString("utf8").trim();
    };
    runGit(["init", "-b", "main"]);
    runGit(["config", "user.email", "test@example.com"]);
    runGit(["config", "user.name", "Test User"]);
    runGit(["add", "."]);
    runGit(["commit", "-m", "init"]);
    const headCommit = runGit(["rev-parse", "HEAD"]);

    const configPath = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      repos: { "jz-toolshed": repoDir },
    });
    const caseDir = setupCase(tmp, "kangping", "scripted-case", configPath);

    // Ingest a Source package
    const srcDir = path.join(tmp, "met");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, "obs.csv"), "v\n10\n", "utf8");
    const ingestRes = runWpkg(
      ["pkg", "ingest", "obs-src", "--from", srcDir, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(ingestRes.exitCode).toBe(0);
    const srcPkgId = (parseEnvelope(ingestRes.stdout).data as { pkgId: string }).pkgId;

    // Create scripted draft
    const newRes = runWpkg(
      [
        "pkg",
        "draft",
        "new",
        "scripted-calc",
        "--mode",
        "scripted",
        "--case",
        caseDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(newRes.exitCode).toBe(0);
    const draft = parseEnvelope(newRes.stdout).data as { draftId: string; draftDir: string };

    // Add script and junk directories that must be ignored by scripts_tree
    const scriptsDir = path.join(draft.draftDir, "scripts");
    fs.mkdirSync(path.join(scriptsDir, "__pycache__"), { recursive: true });
    fs.mkdirSync(path.join(scriptsDir, ".venv", "lib"), { recursive: true });
    fs.writeFileSync(path.join(scriptsDir, "__pycache__", "run.cpython-312.pyc"), "pyc", "utf8");
    fs.writeFileSync(path.join(scriptsDir, "helper.pyc"), "pyc2", "utf8");
    fs.writeFileSync(path.join(scriptsDir, ".venv", "lib", "site.py"), "venv", "utf8");
    fs.writeFileSync(
      path.join(scriptsDir, "run.ts"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const ctxPath = process.env.V5_CONTEXT;',
        'if (!ctxPath) throw new Error("Missing V5_CONTEXT");',
        'const ctx = JSON.parse(fs.readFileSync(ctxPath, "utf8"));',
        'const raw = fs.readFileSync(ctx.inputs.obs.resolved_path, "utf8");',
        'fs.writeFileSync(path.join(ctx.out_dir, "summary.json"), JSON.stringify({ role: ctx.role, tag: ctx.params.tag, len: raw.length }));',
      ].join("\n"),
      "utf8",
    );

    const spec = {
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {
        obs: { pkg: srcPkgId, path: "obs.csv" },
      },
      params: {
        tag: "v5-test",
      },
      impl: {
        mode: "scripted",
        runtime: { kind: "uv", repo_id: "jz-toolshed", commit: headCommit },
        entrypoint: ["bun", "scripts/run.ts"],
      },
    };
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify(spec), "utf8");

    // Make external repo dirty: draft run should still succeed and report repoDirty: true
    fs.writeFileSync(path.join(repoDir, "untracked.txt"), "wip", "utf8");
    const dirtyRun = runWpkg(
      ["pkg", "draft", "run", "scripted-calc", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(dirtyRun.exitCode).toBe(0);
    const dirtyRunData = parseEnvelope(dirtyRun.stdout).data as { repoDirty: boolean };
    expect(dirtyRunData.repoDirty).toBe(true);

    // Validate V5ContextSchema on work/.v5-context.json
    const v5Ctx = V5ContextSchema.parse(
      JSON.parse(fs.readFileSync(path.join(draft.draftDir, "work", ".v5-context.json"), "utf8")),
    );
    expect(v5Ctx.slug).toBe("scripted-calc");
    expect(v5Ctx.runtime.kind).toBe("uv");

    // seal MUST hard-refuse dirty repo with Exit 3 and preserve Draft
    const dirtySeal = runWpkg(
      ["pkg", "seal", "scripted-calc", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(dirtySeal.exitCode).toBe(3);
    expect(parseEnvelope(dirtySeal.stdout).error?.code).toBe("DIRTY_EXTERNAL_REPO");
    expect(fs.existsSync(draft.draftDir)).toBe(true);

    // Clean external repo and seal -> succeeds
    fs.rmSync(path.join(repoDir, "untracked.txt"));
    const cleanSeal = runWpkg(
      ["pkg", "seal", "scripted-calc", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(cleanSeal.exitCode).toBe(0);
    const sealData = parseEnvelope(cleanSeal.stdout).data as {
      status: string;
      storeDir: string;
    };
    expect(sealData.status).toBe("sealed");
    expect(fs.existsSync(draft.draftDir)).toBe(false);

    const manifest = PackageManifestSchema.parse(
      JSON.parse(fs.readFileSync(path.join(sealData.storeDir, "manifest.json"), "utf8")),
    );
    expect(manifest.meta.hermeticity).toBe("pure");
    expect(manifest.meta.git_branch).toBe("main");
    expect(manifest.identity.impl.mode).toBe("scripted");
    if (manifest.identity.impl.mode === "scripted") {
      expect(manifest.identity.impl.scripts_tree.map((e) => e.path)).toEqual(["run.ts"]);
      expect(manifest.identity.impl.runtime.kind).toBe("uv");
      if (manifest.identity.impl.runtime.kind === "uv") {
        expect(manifest.identity.impl.runtime.git_commit).toBe(headCommit);
        expect(manifest.identity.impl.runtime.uv_lock_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
      }
    }
    expect(fs.existsSync(path.join(sealData.storeDir, "scripts", "__pycache__"))).toBe(false);
    expect(fs.existsSync(path.join(sealData.storeDir, "scripts", ".venv"))).toBe(false);
    expect(fs.existsSync(path.join(sealData.storeDir, "scripts", "helper.pyc"))).toBe(false);
    expect(fs.existsSync(path.join(sealData.storeDir, "scripts", "run.ts"))).toBe(true);
  });

  test("closed root stray-file guard (including hosted scripts/) and strict terminal-leaf Verify enforcement", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "guard-case", configPath);

    // 1. Stray file at Draft root -> Exit 2 STRAY_PACKAGE_ENTRY, Draft preserved
    const hostedNew = runWpkg(
      ["pkg", "draft", "new", "stray-test", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    const hostedDraft = parseEnvelope(hostedNew.stdout).data as { draftDir: string };
    fs.writeFileSync(path.join(hostedDraft.draftDir, "notes.txt"), "stray", "utf8");
    const strayRun = runWpkg(
      ["pkg", "draft", "run", "stray-test", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(strayRun.exitCode).toBe(2);
    expect(parseEnvelope(strayRun.stdout).error?.code).toBe("STRAY_PACKAGE_ENTRY");
    expect(fs.existsSync(hostedDraft.draftDir)).toBe(true);
    fs.rmSync(path.join(hostedDraft.draftDir, "notes.txt"));

    // 2. scripts/ directory inside hosted Draft -> Exit 2 STRAY_PACKAGE_ENTRY
    fs.mkdirSync(path.join(hostedDraft.draftDir, "scripts"), { recursive: true });
    const hostedScriptsSeal = runWpkg(
      ["pkg", "seal", "stray-test", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(hostedScriptsSeal.exitCode).toBe(2);
    expect(parseEnvelope(hostedScriptsSeal.stdout).error?.code).toBe("STRAY_PACKAGE_ENTRY");
    expect(fs.existsSync(hostedDraft.draftDir)).toBe(true);

    // 3. Seal a valid Verify package
    const verifyNew = runWpkg(
      [
        "pkg",
        "draft",
        "new",
        "qa-plots",
        "--role",
        "verify",
        "--case",
        caseDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    const verifyDraft = parseEnvelope(verifyNew.stdout).data as { draftDir: string };
    fs.writeFileSync(
      path.join(verifyDraft.draftDir, "spec.yaml"),
      YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "verify",
        inputs: {},
        params: {},
        impl: {
          mode: "hosted",
          runtime: { kind: "system", name: "bun", version: "1.3" },
          commands: [
            ["bun", "-e", "require('fs').writeFileSync(process.argv[1]+'/report.md','# OK\\n')", "{out}"],
          ],
        },
      }),
      "utf8",
    );
    const verifySeal = runWpkg(
      ["pkg", "seal", "qa-plots", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(verifySeal.exitCode).toBe(0);
    const verifyPkgId = (parseEnvelope(verifySeal.stdout).data as { pkgId: string }).pkgId;

    // 4. Build consuming Verify -> Exit 2 VERIFY_TERMINAL_LEAF_VIOLATION
    const badBuildNew = runWpkg(
      ["pkg", "draft", "new", "consume-verify-b", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    const badBuildDraft = parseEnvelope(badBuildNew.stdout).data as { draftDir: string };
    fs.writeFileSync(
      path.join(badBuildDraft.draftDir, "spec.yaml"),
      YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "build",
        inputs: { qa: { pkg: verifyPkgId } },
        params: {},
        impl: {
          mode: "hosted",
          runtime: { kind: "system", name: "bun", version: "1.3" },
          commands: [],
        },
      }),
      "utf8",
    );
    const badBuildRun = runWpkg(
      ["pkg", "draft", "run", "consume-verify-b", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(badBuildRun.exitCode).toBe(2);
    expect(parseEnvelope(badBuildRun.stdout).error?.code).toBe("VERIFY_TERMINAL_LEAF_VIOLATION");

    // 5. Verify consuming Verify -> Exit 2 VERIFY_TERMINAL_LEAF_VIOLATION
    const badVerifyNew = runWpkg(
      [
        "pkg",
        "draft",
        "new",
        "consume-verify-v",
        "--role",
        "verify",
        "--case",
        caseDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    const badVerifyDraft = parseEnvelope(badVerifyNew.stdout).data as { draftDir: string };
    fs.writeFileSync(
      path.join(badVerifyDraft.draftDir, "spec.yaml"),
      YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "verify",
        inputs: { qa: { pkg: verifyPkgId } },
        params: {},
        impl: {
          mode: "hosted",
          runtime: { kind: "system", name: "bun", version: "1.3" },
          commands: [],
        },
      }),
      "utf8",
    );
    const badVerifySeal = runWpkg(
      ["pkg", "seal", "consume-verify-v", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(badVerifySeal.exitCode).toBe(2);
    expect(parseEnvelope(badVerifySeal.stdout).error?.code).toBe("VERIFY_TERMINAL_LEAF_VIOLATION");
  });

  test("env_required fail-fast without secret persistence, non-empty out/ enforcement, and impure out_tree folding", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "env-out-case", configPath);

    // 1. Non-empty out/ invariant at seal
    const emptyNew = runWpkg(
      ["pkg", "draft", "new", "empty-out", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    const emptyDraft = parseEnvelope(emptyNew.stdout).data as { draftDir: string };
    const emptySeal = runWpkg(
      ["pkg", "seal", "empty-out", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(emptySeal.exitCode).toBe(3);
    expect(parseEnvelope(emptySeal.stdout).error?.code).toBe("EMPTY_OUTPUT");
    expect(fs.existsSync(emptyDraft.draftDir)).toBe(true);

    // 2. env_required missing -> Exit 3; present -> succeeds without leaking secret value
    const secretNew = runWpkg(
      [
        "pkg",
        "draft",
        "new",
        "secret-verify",
        "--role",
        "verify",
        "--mode",
        "scripted",
        "--case",
        caseDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    const secretDraft = parseEnvelope(secretNew.stdout).data as { draftDir: string };
    fs.writeFileSync(
      path.join(secretDraft.draftDir, "scripts", "fetch.ts"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));',
        'const token = process.env.TIANDITU_API_KEY;',
        'if (!token) throw new Error("Missing token");',
        'fs.writeFileSync(path.join(ctx.out_dir, "map.txt"), `rendered:${process.env.OUT_VARIANT ?? "a"}`);',
      ].join("\n"),
      "utf8",
    );
    const secretSpec = {
      schema: "workdir-pkg-spec/v5",
      role: "verify",
      inputs: {},
      params: {},
      impl: {
        mode: "scripted",
        runtime: { kind: "system", name: "tianditu-fetch", version: "1.0" },
        entrypoint: ["bun", "scripts/fetch.ts"],
        env_required: ["TIANDITU_API_KEY"],
      },
    };
    fs.writeFileSync(path.join(secretDraft.draftDir, "spec.yaml"), YAML.stringify(secretSpec), "utf8");

    const missingEnvRun = runWpkg(
      ["pkg", "draft", "run", "secret-verify", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp, env: { TIANDITU_API_KEY: "" } },
    );
    expect(missingEnvRun.exitCode).toBe(3);
    expect(parseEnvelope(missingEnvRun.stdout).error?.code).toBe("MISSING_REQUIRED_ENV");

    const secretValue = "SUPER_SECRET_TOKEN_XYZ_987654";
    const okSealA = runWpkg(
      ["pkg", "seal", "secret-verify", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp, env: { TIANDITU_API_KEY: secretValue, OUT_VARIANT: "a" } },
    );
    expect(okSealA.exitCode).toBe(0);
    const dataA = parseEnvelope(okSealA.stdout).data as { pkgId: string; storeDir: string };
    const manifestText = fs.readFileSync(path.join(dataA.storeDir, "manifest.json"), "utf8");
    const specText = fs.readFileSync(path.join(dataA.storeDir, "spec.yaml"), "utf8");
    expect(manifestText).not.toContain(secretValue);
    expect(specText).not.toContain(secretValue);
    const manifestA = PackageManifestSchema.parse(JSON.parse(manifestText));
    expect(manifestA.meta.hermeticity).toBe("impure");
    expect(manifestA.identity.out_tree).toBeDefined();

    // Re-running identical impure spec with different output produces distinct pkg_id
    const secretNewB = runWpkg(
      [
        "pkg",
        "draft",
        "new",
        "secret-verify",
        "--role",
        "verify",
        "--mode",
        "scripted",
        "--case",
        caseDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    const secretDraftB = parseEnvelope(secretNewB.stdout).data as { draftDir: string };
    fs.copyFileSync(
      path.join(dataA.storeDir, "scripts", "fetch.ts"),
      path.join(secretDraftB.draftDir, "scripts", "fetch.ts"),
    );
    fs.writeFileSync(path.join(secretDraftB.draftDir, "spec.yaml"), YAML.stringify(secretSpec), "utf8");

    const okSealB = runWpkg(
      ["pkg", "seal", "secret-verify", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp, env: { TIANDITU_API_KEY: secretValue, OUT_VARIANT: "b" } },
    );
    expect(okSealB.exitCode).toBe(0);
    const dataB = parseEnvelope(okSealB.stdout).data as { status: string; pkgId: string };
    expect(dataB.status).toBe("sealed");
    expect(dataB.pkgId).not.toBe(dataA.pkgId);
  });
});
