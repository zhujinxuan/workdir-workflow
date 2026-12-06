import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { DraftCreateResultSchema, DraftRunResultSchema, RunWitnessSchema, SealResultSchema } from "../src/schemas/draft.ts";
import { PackageManifestSchema, SelfCheckSchema, type SelfCheck } from "../src/schemas/package.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli", "wpkg.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix = "wpkg-t05-"): string {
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
  return CaseNewResultSchema.parse(parseEnvelope(res.stdout).data).caseDir;
}

function createDraft(caseDir: string, slug: string, configPath: string, cwd: string, mode: "hosted" | "scripted" = "scripted") {
  const res = runWpkg(
    ["pkg", "draft", "new", slug, "--mode", mode, "--case", caseDir, "--json", "--config", configPath],
    { cwd },
  );
  if (res.exitCode !== 0) {
    throw new Error(`draft new failed (${res.exitCode}): ${res.stdout}\n${res.stderr}`);
  }
  return DraftCreateResultSchema.parse(parseEnvelope(res.stdout).data);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Ticket 05: Run Witness, Purity Assumptions, and Self-Check", () => {
  test("draft run writes .run-witness.json and clean seal fast-seals without re-invoking recipe", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "witness-case", configPath);

    const draft = createDraft(caseDir, "fast-seal", configPath, tmp, "scripted");
    const counterFile = path.join(tmp, "run-count.txt");

    fs.writeFileSync(
      path.join(draft.draftDir, "scripts", "run.ts"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));',
        `const counterPath = ${JSON.stringify(counterFile)};`,
        'const prev = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8")) : 0;',
        'fs.writeFileSync(counterPath, String(prev + 1), "utf8");',
        'fs.writeFileSync(path.join(ctx.work_dir, "run.marker"), String(prev + 1), "utf8");',
        'fs.writeFileSync(path.join(ctx.out_dir, "result.txt"), `value=${ctx.params.val}`, "utf8");',
      ].join("\n"),
      "utf8",
    );

    const spec = {
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {},
      params: { val: 42 },
      impl: {
        mode: "scripted",
        runtime: { kind: "system", name: "bun", version: "1.3" },
        externals: [{ name: "bun", assumed: "pure", version: "1.3" }],
        entrypoint: ["bun", "scripts/run.ts"],
      },
    };
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify(spec), "utf8");

    // Run once via CLI
    const runRes = runWpkg(
      ["pkg", "draft", "run", draft.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(runRes.exitCode).toBe(0);
    expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

    const witnessPath = path.join(draft.draftDir, ".run-witness.json");
    expect(fs.existsSync(witnessPath)).toBe(true);
    const witness = RunWitnessSchema.parse(JSON.parse(fs.readFileSync(witnessPath, "utf8")));
    expect(witness.schema).toBe("workdir-run-witness/v5");
    expect(witness.draft_id).toBe(draft.draftId);
    expect(witness.identity_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(witness.repo_dirty).toBe(false);
    expect(witness.outputs.map((o) => o.path)).toEqual(["result.txt"]);

    // Seal immediately: must fast-seal via Run Witness without re-running scripts/run.ts
    const sealRes = runWpkg(
      ["pkg", "seal", draft.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(sealRes.exitCode).toBe(0);
    expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

    const sealData = SealResultSchema.parse(parseEnvelope(sealRes.stdout).data);
    expect(sealData.status).toBe("sealed");
    expect(sealData.witnessUsed).toBe(true);
    expect(sealData.cacheHit).toBe(false);
    expect(fs.existsSync(path.join(sealData.storeDir, ".run-witness.json"))).toBe(false);
    const manifest = PackageManifestSchema.parse(
      JSON.parse(fs.readFileSync(path.join(sealData.storeDir, "manifest.json"), "utf8")),
    );
    expect(manifest.pkg_id).toBe(sealData.pkgId);
    expect(manifest.meta.hermeticity).toBe("assumed-pure");
  });

  test("manual out/ edits, extra out/ files, and spec/config edits invalidate Run Witness; --trust-out is rejected", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "invalidate-case", configPath);

    // 1. Tampering with out/ after draft run invalidates witness and wipes extra/edited files
    const draftA = createDraft(caseDir, "tamper-out", configPath, tmp, "scripted");
    const counterA = path.join(tmp, "count-a.txt");
    fs.writeFileSync(
      path.join(draftA.draftDir, "scripts", "run.ts"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));',
        `const counterPath = ${JSON.stringify(counterA)};`,
        'const prev = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8")) : 0;',
        'fs.writeFileSync(counterPath, String(prev + 1), "utf8");',
        'fs.writeFileSync(path.join(ctx.out_dir, "clean.txt"), "clean-output", "utf8");',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(draftA.draftDir, "spec.yaml"),
      YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "build",
        inputs: {},
        params: {},
        impl: {
          mode: "scripted",
          runtime: { kind: "system", name: "bun", version: "1.3" },
          externals: [{ name: "bun", assumed: "pure" }],
          entrypoint: ["bun", "scripts/run.ts"],
        },
      }),
      "utf8",
    );

    expect(
      runWpkg(["pkg", "draft", "run", draftA.draftId, "--case", caseDir, "--json", "--config", configPath], {
        cwd: tmp,
      }).exitCode,
    ).toBe(0);
    expect(fs.readFileSync(counterA, "utf8")).toBe("1");

    // --trust-out does not exist and must fail with exit 2
    const trustOutRes = runWpkg(
      ["pkg", "seal", draftA.draftId, "--trust-out", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(trustOutRes.exitCode).toBe(2);

    // Manually tamper with out/ and add an extra file
    fs.writeFileSync(path.join(draftA.draftDir, "out", "clean.txt"), "TAMPERED", "utf8");
    fs.writeFileSync(path.join(draftA.draftDir, "out", "injected.txt"), "SNEAKY", "utf8");

    const sealA = runWpkg(
      ["pkg", "seal", draftA.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(sealA.exitCode).toBe(0);
    expect(fs.readFileSync(counterA, "utf8")).toBe("2");
    const sealAData = SealResultSchema.parse(parseEnvelope(sealA.stdout).data);
    expect(sealAData.witnessUsed).toBe(false);
    expect(fs.readFileSync(path.join(sealAData.storeDir, "out", "clean.txt"), "utf8")).toBe("clean-output");
    expect(fs.existsSync(path.join(sealAData.storeDir, "out", "injected.txt"))).toBe(false);

    // 2. Editing config/ after draft run invalidates witness
    const draftB = createDraft(caseDir, "edit-config", configPath, tmp, "scripted");
    const counterB = path.join(tmp, "count-b.txt");
    fs.writeFileSync(path.join(draftB.draftDir, "config", "k.txt"), "1", "utf8");
    fs.writeFileSync(
      path.join(draftB.draftDir, "scripts", "run.ts"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));',
        `const counterPath = ${JSON.stringify(counterB)};`,
        'const prev = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8")) : 0;',
        'fs.writeFileSync(counterPath, String(prev + 1), "utf8");',
        'const cfg = fs.readFileSync(path.join(ctx.config_dir, "k.txt"), "utf8");',
        'fs.writeFileSync(path.join(ctx.out_dir, "out.txt"), `cfg=${cfg}`, "utf8");',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(draftB.draftDir, "spec.yaml"),
      YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "build",
        inputs: {},
        params: {},
        impl: {
          mode: "scripted",
          runtime: { kind: "system", name: "bun", version: "1.3" },
          externals: [{ name: "bun", assumed: "pure" }],
          entrypoint: ["bun", "scripts/run.ts"],
        },
      }),
      "utf8",
    );
    expect(
      runWpkg(["pkg", "draft", "run", draftB.draftId, "--case", caseDir, "--json", "--config", configPath], {
        cwd: tmp,
      }).exitCode,
    ).toBe(0);
    expect(fs.readFileSync(counterB, "utf8")).toBe("1");

    fs.writeFileSync(path.join(draftB.draftDir, "config", "k.txt"), "2", "utf8");
    const sealB = runWpkg(
      ["pkg", "seal", draftB.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(sealB.exitCode).toBe(0);
    expect(fs.readFileSync(counterB, "utf8")).toBe("2");
    const sealBData = SealResultSchema.parse(parseEnvelope(sealB.stdout).data);
    expect(sealBData.witnessUsed).toBe(false);
    expect(fs.readFileSync(path.join(sealBData.storeDir, "out", "out.txt"), "utf8")).toBe("cfg=2");
  });

  test("dirty external repo during draft run marks repo_dirty: true, refuses seal (exit 3), and forces clean re-exec once clean", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const repoDir = path.join(tmp, "ext-tool-repo");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    const git = (args: readonly string[]) => {
      const proc = Bun.spawnSync(["git", "-C", repoDir, ...args], { stdout: "pipe", stderr: "pipe" });
      if (proc.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
      }
      return proc.stdout.toString("utf8").trim();
    };
    git(["init", "-b", "main"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repoDir, "uv.lock"), "version = 1\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "tool.txt"), "v1\n", "utf8");
    git(["add", "."]);
    git(["commit", "-m", "init"]);

    const configPath = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      repos: { "ext-tool": repoDir },
    });
    const caseDir = setupCase(tmp, "kangping", "dirty-witness-case", configPath);

    const draft = createDraft(caseDir, "dirty-repo-pkg", configPath, tmp, "scripted");
    const counterFile = path.join(tmp, "dirty-count.txt");
    fs.writeFileSync(
      path.join(draft.draftDir, "scripts", "run.ts"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));',
        `const counterPath = ${JSON.stringify(counterFile)};`,
        'const prev = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8")) : 0;',
        'fs.writeFileSync(counterPath, String(prev + 1), "utf8");',
        'const toolVal = fs.readFileSync(path.join(process.env.WPKG_REPO_PATH!, "tool.txt"), "utf8").trim();',
        'fs.writeFileSync(path.join(ctx.out_dir, "tool.out"), `${toolVal}#${prev + 1}`, "utf8");',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(draft.draftDir, "spec.yaml"),
      YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "build",
        inputs: {},
        params: {},
        impl: {
          mode: "scripted",
          runtime: { kind: "uv", repo_id: "ext-tool" },
          entrypoint: ["bun", "scripts/run.ts"],
        },
      }),
      "utf8",
    );

    // Dirty the repo (modifying tool.txt without committing) and run draft run
    fs.writeFileSync(path.join(repoDir, "tool.txt"), "dirty-wip\n", "utf8");
    const runRes = runWpkg(
      ["pkg", "draft", "run", draft.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(runRes.exitCode).toBe(0);
    const runData = DraftRunResultSchema.parse(parseEnvelope(runRes.stdout).data);
    expect(runData.repoDirty).toBe(true);
    expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

    const witness = RunWitnessSchema.parse(
      JSON.parse(fs.readFileSync(path.join(draft.draftDir, ".run-witness.json"), "utf8")),
    );
    expect(witness.repo_dirty).toBe(true);

    // seal while repo still dirty -> Exit 3 DIRTY_EXTERNAL_REPO
    const dirtySeal = runWpkg(
      ["pkg", "seal", draft.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(dirtySeal.exitCode).toBe(3);
    expect(parseEnvelope(dirtySeal.stdout).error?.code).toBe("DIRTY_EXTERNAL_REPO");
    expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

    // Commit v2 so repo is clean again; witness has repo_dirty: true AND stale commit -> forces clean re-exec
    fs.writeFileSync(path.join(repoDir, "tool.txt"), "v2\n", "utf8");
    git(["add", "tool.txt"]);
    git(["commit", "-m", "v2"]);

    const cleanSeal = runWpkg(
      ["pkg", "seal", draft.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(cleanSeal.exitCode).toBe(0);
    expect(fs.readFileSync(counterFile, "utf8")).toBe("2");
    const sealData = SealResultSchema.parse(parseEnvelope(cleanSeal.stdout).data);
    expect(sealData.witnessUsed).toBe(false);
    expect(fs.readFileSync(path.join(sealData.storeDir, "out", "tool.out"), "utf8")).toBe("v2#2");
    expect(sealData.manifest.meta.hermeticity).toBe("pure");

    // Also verify: if repo is reverted to same HEAD (identity_hash unchanged), repo_dirty: true in witness alone forces re-exec
    const draft2 = createDraft(caseDir, "dirty-revert-pkg", configPath, tmp, "scripted");
    const counter2 = path.join(tmp, "dirty-count-2.txt");
    fs.writeFileSync(
      path.join(draft2.draftDir, "scripts", "run.ts"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));',
        `const counterPath = ${JSON.stringify(counter2)};`,
        'const prev = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8")) : 0;',
        'fs.writeFileSync(counterPath, String(prev + 1), "utf8");',
        'fs.writeFileSync(path.join(ctx.out_dir, "unique.out"), `run#${prev + 1}`, "utf8");',
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(draft2.draftDir, "spec.yaml"),
      YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "build",
        inputs: {},
        params: { note: "revert-test" },
        impl: {
          mode: "scripted",
          runtime: { kind: "uv", repo_id: "ext-tool" },
          entrypoint: ["bun", "scripts/run.ts"],
        },
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(repoDir, "untracked.tmp"), "dirty", "utf8");
    expect(
      runWpkg(["pkg", "draft", "run", draft2.draftId, "--case", caseDir, "--json", "--config", configPath], {
        cwd: tmp,
      }).exitCode,
    ).toBe(0);
    expect(fs.readFileSync(counter2, "utf8")).toBe("1");
    fs.rmSync(path.join(repoDir, "untracked.tmp"));

    const seal2 = runWpkg(
      ["pkg", "seal", draft2.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(seal2.exitCode).toBe(0);
    expect(fs.readFileSync(counter2, "utf8")).toBe("2");
    expect(SealResultSchema.parse(parseEnvelope(seal2.stdout).data).witnessUsed).toBe(false);
  });

  test("unhashed check.py: draft run --check and seal abort Exit 1 preserving witness, editing check.py does not re-run compute, and pkg_id matches without check.py", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir1 = setupCase(tmp, "kangping", "check-case-1", configPath);
    const caseDir2 = setupCase(tmp, "kangping", "check-case-2", configPath);

    const counterFile = path.join(tmp, "check-compute-count.txt");
    const runScript = [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));',
      `const counterPath = ${JSON.stringify(counterFile)};`,
      'const prev = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8")) : 0;',
      'fs.writeFileSync(counterPath, String(prev + 1), "utf8");',
      'fs.writeFileSync(path.join(ctx.out_dir, "answer.json"), JSON.stringify({ ok: true, n: 7 }), "utf8");',
    ].join("\n");

    const spec = {
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {},
      params: { seed: 7 },
      impl: {
        mode: "scripted",
        runtime: { kind: "system", name: "bun", version: "1.3" },
        externals: [{ name: "bun", assumed: "pure" }],
        entrypoint: ["bun", "scripts/run.ts"],
      },
    };

    // Baseline package without check.py in caseDir2
    const baselineDraft = createDraft(caseDir2, "checked-pkg", configPath, tmp, "scripted");
    fs.writeFileSync(path.join(baselineDraft.draftDir, "scripts", "run.ts"), runScript, "utf8");
    fs.writeFileSync(path.join(baselineDraft.draftDir, "spec.yaml"), YAML.stringify(spec), "utf8");
    const baseSeal = runWpkg(
      ["pkg", "seal", baselineDraft.draftId, "--case", caseDir2, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(baseSeal.exitCode).toBe(0);
    const baseSealData = SealResultSchema.parse(parseEnvelope(baseSeal.stdout).data);
    expect(baseSealData.manifest.self_check).toBeUndefined();
    expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

    // Reset counter for Draft 1 with check.py
    fs.writeFileSync(counterFile, "0", "utf8");
    const draft = createDraft(caseDir1, "checked-pkg", configPath, tmp, "scripted");
    fs.writeFileSync(path.join(draft.draftDir, "scripts", "run.ts"), runScript, "utf8");
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify(spec), "utf8");

    // Write failing check.py first
    const checkPyPath = path.join(draft.draftDir, "check.py");
    fs.writeFileSync(
      checkPyPath,
      [
        "import os, sys",
        "print('checking out dir:', os.environ.get('WPKG_OUT_DIR'))",
        "print('assertion failed!', file=sys.stderr)",
        "sys.exit(2)",
      ].join("\n"),
      "utf8",
    );

    // 1. draft run --check runs compute, writes .run-witness.json, then fails Exit 1 SELF_CHECK_FAILED
    const runCheckFail = runWpkg(
      ["pkg", "draft", "run", draft.draftId, "--check", "--case", caseDir1, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(runCheckFail.exitCode).toBe(1);
    expect(parseEnvelope(runCheckFail.stdout).error?.code).toBe("SELF_CHECK_FAILED");
    expect(fs.readFileSync(counterFile, "utf8")).toBe("1");
    expect(fs.existsSync(path.join(draft.draftDir, ".run-witness.json"))).toBe(true);
    expect(fs.existsSync(path.join(draft.draftDir, "out", "answer.json"))).toBe(true);

    // 2. Edit check.py (still failing) and run seal -> must NOT re-run compute, aborts Exit 1 keeping Draft + witness intact
    fs.writeFileSync(
      checkPyPath,
      [
        "import json, os, sys",
        "data = json.load(open(os.path.join(os.environ['WPKG_OUT_DIR'], 'answer.json')))",
        "assert data['n'] == 999, 'wrong n'",
      ].join("\n"),
      "utf8",
    );
    const sealFail = runWpkg(
      ["pkg", "seal", draft.draftId, "--case", caseDir1, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(sealFail.exitCode).toBe(1);
    expect(parseEnvelope(sealFail.stdout).error?.code).toBe("SELF_CHECK_FAILED");
    expect(fs.readFileSync(counterFile, "utf8")).toBe("1");
    expect(fs.existsSync(draft.draftDir)).toBe(true);
    expect(fs.existsSync(path.join(draft.draftDir, ".run-witness.json"))).toBe(true);

    // 3. Fix check.py (emit > 5000 bytes to stdout & stderr to verify 4 KB tail truncation) and seal
    const passingCheckPy = [
      "import json, os, sys",
      "ctx = json.load(open(os.environ['V5_CONTEXT']))",
      "data = json.load(open(os.path.join(ctx['out_dir'], 'answer.json')))",
      "assert data['n'] == 7",
      "sys.stdout.write('A' * 5000 + 'STDOUT_END')",
      "sys.stderr.write('B' * 5000 + 'STDERR_END')",
    ].join("\n");
    fs.writeFileSync(checkPyPath, passingCheckPy, "utf8");

    const sealOk = runWpkg(
      ["pkg", "seal", draft.draftId, "--case", caseDir1, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(sealOk.exitCode).toBe(0);
    // Compute was STILL only executed once!
    expect(fs.readFileSync(counterFile, "utf8")).toBe("1");

    const sealOkData = SealResultSchema.parse(parseEnvelope(sealOk.stdout).data);
    expect(sealOkData.status).toBe("sealed");
    expect(sealOkData.witnessUsed).toBe(true);
    // pkg_id MUST be identical to sealing without check.py!
    expect(sealOkData.pkgId).toBe(baseSealData.pkgId);
    expect(sealOkData.selfCheck).toBeDefined();
    expect(sealOkData.selfCheck?.exit_code).toBe(0);
    expect(Buffer.byteLength(sealOkData.selfCheck?.stdout_tail ?? "", "utf8")).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(sealOkData.selfCheck?.stderr_tail ?? "", "utf8")).toBeLessThanOrEqual(4096);
    expect(sealOkData.selfCheck?.stdout_tail.endsWith("STDOUT_END")).toBe(true);
    expect(sealOkData.selfCheck?.stderr_tail.endsWith("STDERR_END")).toBe(true);

    const manifest = PackageManifestSchema.parse(
      JSON.parse(fs.readFileSync(path.join(sealOkData.storeDir, "manifest.json"), "utf8")),
    );
    expect(manifest.self_check).toEqual(sealOkData.selfCheck);
    expect(fs.readFileSync(path.join(sealOkData.storeDir, "check.py"), "utf8")).toBe(passingCheckPy);

    // 4. Hosted mode check.py + draft run --check passing returns selfCheck
    const hostedDraft = createDraft(caseDir1, "hosted-check", configPath, tmp, "hosted");
    fs.writeFileSync(
      path.join(hostedDraft.draftDir, "spec.yaml"),
      YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "verify",
        inputs: {},
        params: { msg: "ok" },
        impl: {
          mode: "hosted",
          runtime: { kind: "system", name: "bun", version: "1.3" },
          externals: [{ name: "bun", assumed: "pure" }],
          commands: [
            [
              "bun",
              "-e",
              "require('fs').writeFileSync(require('path').join(process.argv[1],'report.txt'), process.argv[2])",
              "{out}",
              "{params.msg}",
            ],
          ],
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(hostedDraft.draftDir, "check.py"),
      [
        "import os",
        "out_dir = os.environ['WPKG_OUT_DIR']",
        "cfg_dir = os.environ['WPKG_CONFIG_DIR']",
        "draft_dir = os.environ['WPKG_DRAFT_DIR']",
        "assert os.path.isdir(cfg_dir) and os.path.isdir(draft_dir)",
        "assert open(os.path.join(out_dir, 'report.txt')).read() == 'ok'",
        "print('hosted check ok')",
      ].join("\n"),
      "utf8",
    );
    const hostedRunCheck = runWpkg(
      ["pkg", "draft", "run", hostedDraft.draftId, "--check", "--case", caseDir1, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(hostedRunCheck.exitCode).toBe(0);
    const hostedRunData = DraftRunResultSchema.parse(parseEnvelope(hostedRunCheck.stdout).data);
    expect(hostedRunData.selfCheck?.exit_code).toBe(0);
    expect(hostedRunData.selfCheck?.stdout_tail.trim()).toBe("hosted check ok");
  });

  test("Self-Check redacts required env values before truncating successful and failing diagnostics", () => {
    const tmp = makeTempDir();
    const root = path.join(tmp, "workdirs");
    fs.mkdirSync(root);
    const configPath = writeTempConfig(tmp, { defaultRoot: root });
    const caseDir = setupCase(tmp, "kangping", "check-secrets", configPath);
    const draft = createDraft(caseDir, "check-secrets", configPath, tmp, "hosted");
    const short = "fake-check-secret";
    const boundary = "BOUNDARY_TOKEN";
    const long = `${short}[a+b]温度${boundary}`;
    const stdoutEnd = "|stdout-end|";
    const stderrEnd = "|stderr-end|";
    const padding = 4096 - Buffer.byteLength(boundary + stdoutEnd, "utf8");
    const env = { WPKG_TEST_CHECK_SHORT: short, WPKG_TEST_CHECK_LONG: long };
    const flags = ["--case", caseDir, "--config", configPath];

    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify({
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {},
      params: {},
      impl: {
        mode: "hosted",
        runtime: { kind: "system", name: "bun" },
        env_required: Object.keys(env),
        commands: [["bun", "-e", "require('node:fs').writeFileSync(process.argv[1]+'/data.txt','data')", "{out}"]],
      },
    }));
    fs.writeFileSync(path.join(draft.draftDir, "check.py"), [
      "import os, sys",
      "short = os.environ['WPKG_TEST_CHECK_SHORT']",
      "long = os.environ['WPKG_TEST_CHECK_LONG']",
      `sys.stdout.buffer.write((long + 'a' * ${padding} + '${stdoutEnd}').encode('utf-8'))`,
      `sys.stderr.buffer.write(('b' * 5000 + short + ' ' + long + '${stderrEnd}').encode('utf-8'))`,
      "sys.exit(int(os.environ.get('WPKG_TEST_CHECK_EXIT', '0')))",
    ].join("\n"));

    const assertRedacted = (receipt: SelfCheck) => {
      expect(receipt.stdout_tail).toContain("<REDACTED>");
      expect(receipt.stdout_tail.endsWith(stdoutEnd)).toBe(true);
      expect(receipt.stderr_tail.endsWith(`<REDACTED> <REDACTED>${stderrEnd}`)).toBe(true);
      for (const tail of [receipt.stdout_tail, receipt.stderr_tail]) {
        expect(tail).not.toContain(short);
        expect(tail).not.toContain(boundary);
        expect(Buffer.byteLength(tail, "utf8")).toBeLessThanOrEqual(4096);
      }
    };

    const ran = runWpkg(["pkg", "draft", "run", draft.draftId, "--check", "--json", ...flags], { cwd: tmp, env });
    expect(ran.exitCode).toBe(0);
    assertRedacted(SelfCheckSchema.parse(DraftRunResultSchema.parse(parseEnvelope(ran.stdout).data).selfCheck));
    const sealArgs = ["pkg", "seal", draft.draftId, ...flags];
    const failOptions = { cwd: tmp, env: { ...env, WPKG_TEST_CHECK_EXIT: "7" } };
    const failed = runWpkg([...sealArgs, "--json"], failOptions);
    expect(failed.exitCode).toBe(1);
    const error = parseEnvelope(failed.stdout).error;
    expect(error?.code).toBe("SELF_CHECK_FAILED");
    expect(error?.message).toContain(`<REDACTED> <REDACTED>${stderrEnd}`);
    const failureReceipt = SelfCheckSchema.parse(error?.details);
    expect(failureReceipt.exit_code).toBe(7);
    assertRedacted(failureReceipt);
    const humanFailure = runWpkg(sealArgs, failOptions);
    expect(humanFailure.exitCode).toBe(1);
    expect(humanFailure.stderr).toContain(`<REDACTED> <REDACTED>${stderrEnd}`);
    expect(humanFailure.stderr).not.toContain(short);
    expect(humanFailure.stderr).not.toContain(boundary);

    const markerCollision = runWpkg([...sealArgs, "--json"], {
      ...failOptions,
      env: { ...failOptions.env, WPKG_TEST_CHECK_SHORT: "<REDACTED>" },
    });
    expect(markerCollision.exitCode).toBe(1);
    const collision = parseEnvelope(markerCollision.stdout).error;
    expect(collision?.code).toBe("SELF_CHECK_FAILED");
    expect(SelfCheckSchema.parse(collision?.details).stderr_tail).toBe("");
    expect(markerCollision.stdout).not.toContain("<REDACTED>");

    const sealed = runWpkg([...sealArgs, "--json"], { cwd: tmp, env });
    expect(sealed.exitCode).toBe(0);
    const result = SealResultSchema.parse(parseEnvelope(sealed.stdout).data);
    assertRedacted(SelfCheckSchema.parse(result.selfCheck));
    const manifest = fs.readFileSync(path.join(result.storeDir, "manifest.json"), "utf8");
    expect(manifest).not.toContain(short);
    expect(manifest).not.toContain(boundary);
    expect(PackageManifestSchema.parse(JSON.parse(manifest)).self_check).toEqual(result.selfCheck);
  });

  test("Seal rejects a mutating Self-Check and can retry without redoing compute", () => {
    const tmp = makeTempDir();
    const root = path.join(tmp, "workdirs");
    fs.mkdirSync(root);
    const configPath = writeTempConfig(tmp, { defaultRoot: root });
    const caseDir = setupCase(tmp, "kangping", "check-bytes", configPath);
    const draft = createDraft(caseDir, "check-bytes", configPath, tmp, "hosted");
    const counter = path.join(tmp, "compute-count.txt");
    const seal = () => runWpkg(["pkg", "seal", draft.draftId, "--case", caseDir, "--json", "--config", configPath], { cwd: tmp });
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify({
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {},
      params: {},
      impl: {
        mode: "hosted",
        runtime: { kind: "system", name: "bun" },
        commands: [["bun", "-e",
          "const fs=require('node:fs');fs.appendFileSync(process.argv[2],'run\\n');fs.writeFileSync(process.argv[1]+'/result.txt','computed')",
          "{out}", counter]],
      },
    }));
    const check = path.join(draft.draftDir, "check.py");
    fs.writeFileSync(check, "import os\nfrom pathlib import Path\n(Path(os.environ['WPKG_OUT_DIR']) / 'result.txt').write_text('modified')\n");

    const rejected = seal();
    expect(rejected.exitCode).toBe(1);
    expect(parseEnvelope(rejected.stdout).error?.code).toBe("SELF_CHECK_MUTATED_DRAFT");
    expect(fs.readdirSync(path.join(caseDir, "store"))).toEqual([]);
    expect(fs.readFileSync(path.join(draft.draftDir, "out", "result.txt"), "utf8")).toBe("computed");
    expect(fs.readFileSync(counter, "utf8")).toBe("run\n");

    const successCheck = "import os\nfrom pathlib import Path\nassert (Path(os.environ['WPKG_OUT_DIR']) / 'result.txt').read_text() == 'computed'\n";
    fs.writeFileSync(check, successCheck);
    const sealed = seal();
    expect(sealed.exitCode).toBe(0);
    const result = SealResultSchema.parse(parseEnvelope(sealed.stdout).data);
    const bytes = fs.readFileSync(path.join(result.storeDir, "out", "result.txt"));
    expect(bytes.toString()).toBe("computed");
    expect(result.witnessUsed).toBe(true);
    expect(result.manifest.outputs).toEqual([{
      path: "result.txt",
      size: bytes.length,
      sha256: `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`,
    }]);
    expect(result.manifest.identity.out_tree).toEqual(result.manifest.outputs);
    expect(result.manifest.self_check?.script_sha256).toBe(
      `sha256:${new Bun.CryptoHasher("sha256").update(successCheck).digest("hex")}`,
    );
    expect(fs.readFileSync(counter, "utf8")).toBe("run\n");
    expect(fs.existsSync(draft.draftDir)).toBe(false);
  });

  test("Seal refuses recursive staging cleanup when a Self-Check creates a nested frozen tree", () => {
    const tmp = makeTempDir();
    const root = path.join(tmp, "workdirs");
    fs.mkdirSync(root);
    const configPath = writeTempConfig(tmp, { defaultRoot: root });
    const caseDir = setupCase(tmp, "kangping", "check-frozen", configPath);
    const draft = createDraft(caseDir, "check-frozen", configPath, tmp, "hosted");
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify({
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {},
      params: {},
      impl: {
        mode: "hosted",
        runtime: { kind: "system", name: "bun" },
        commands: [["bun", "-e", "require('node:fs').writeFileSync(process.argv[1]+'/data.txt','data')", "{out}"]],
      },
    }));
    fs.writeFileSync(path.join(draft.draftDir, "check.py"), [
      "import os",
      "from pathlib import Path",
      "work = Path(os.environ['WPKG_DRAFT_DIR']) / 'work'",
      "legacy = work / 'zzz' / 'frozen'",
      "legacy.mkdir(parents=True)",
      "(work / 'aaa-scratch.txt').write_text('untouched scratch')",
      "(legacy / 'workdir-dag.yaml').write_text('untouched history')",
    ].join("\n"));

    const sealed = runWpkg(["pkg", "seal", draft.draftId, "--case", caseDir, "--json", "--config", configPath], { cwd: tmp });
    expect(sealed.exitCode).toBe(2);
    expect(parseEnvelope(sealed.stdout).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
    expect(fs.readFileSync(path.join(draft.draftDir, "out", "data.txt"), "utf8")).toBe("data");
    const store = path.join(caseDir, "store");
    const stages = fs.readdirSync(store);
    expect(stages).toHaveLength(1);
    const [staging] = stages;
    if (staging === undefined) throw new Error("Expected the frozen staging tree to be intact");
    const stage = path.join(store, staging);
    expect(fs.existsSync(path.join(stage, "manifest.json"))).toBe(false);
    expect(fs.readFileSync(path.join(stage, "out", "data.txt"), "utf8")).toBe("data");
    expect(fs.readFileSync(path.join(stage, "work", "aaa-scratch.txt"), "utf8")).toBe("untouched scratch");
    expect(fs.readFileSync(path.join(stage, "work", "zzz", "frozen", "workdir-dag.yaml"), "utf8")).toBe("untouched history");
  });

  test("Seal requires an intact cache hit and runs the current Draft Self-Check against cached bytes", () => {
    const tmp = makeTempDir();
    const root = path.join(tmp, "workdirs");
    fs.mkdirSync(root);
    const configPath = writeTempConfig(tmp, { defaultRoot: root });
    const caseDir = setupCase(tmp, "kangping", "check-hit", configPath);
    const spec = YAML.stringify({
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {},
      params: {},
      impl: {
        mode: "hosted",
        runtime: { kind: "system", name: "bun" },
        externals: [{ name: "bun", assumed: "pure" }],
        commands: [["bun", "-e",
          "if (process.env.WPKG_TEST_NO_COMPUTE) throw Error('must not run');require('fs').writeFileSync(process.argv[1]+'/data.txt','cached bytes')",
          "{out}"]],
      },
    });
    const seal = (draftId: string, forbidRecipe = false) => runWpkg(
      ["pkg", "seal", draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp, env: { WPKG_TEST_NO_COMPUTE: forbidRecipe ? "1" : "" } },
    );
    const original = createDraft(caseDir, "check-hit", configPath, tmp, "hosted");
    fs.writeFileSync(path.join(original.draftDir, "spec.yaml"), spec);
    const originalSeal = seal(original.draftId);
    expect(originalSeal.exitCode).toBe(0);
    const originalResult = SealResultSchema.parse(parseEnvelope(originalSeal.stdout).data);
    const manifestPath = path.join(originalResult.storeDir, "manifest.json");
    const originalManifest = fs.readFileSync(manifestPath, "utf8");
    const cachedOutput = path.join(originalResult.storeDir, "out", "data.txt");

    const next = createDraft(caseDir, "check-hit", configPath, tmp, "hosted");
    fs.writeFileSync(path.join(next.draftDir, "spec.yaml"), spec);
    fs.writeFileSync(path.join(next.draftDir, "out", "data.txt"), "not cached bytes");
    fs.rmSync(cachedOutput);
    for (const corruptBytes of [undefined, "corrupt byte"]) {
      if (corruptBytes !== undefined) fs.writeFileSync(cachedOutput, corruptBytes);
      const corrupt = seal(next.draftId, true);
      expect(corrupt.exitCode).toBe(4);
      expect(parseEnvelope(corrupt.stdout).error?.code).toBe("CORRUPT_STORE_OUTPUT");
      expect(fs.existsSync(next.draftDir)).toBe(true);
    }
    fs.writeFileSync(cachedOutput, "cached bytes");
    const checker = path.join(next.draftDir, "check.py");
    const readsCachedBytes = "import os\nfrom pathlib import Path\nassert (Path(os.environ['WPKG_OUT_DIR']) / 'data.txt').read_text() == 'cached bytes'\n";
    fs.writeFileSync(checker, `${readsCachedBytes}raise SystemExit(7)\n`);
    const failed = seal(next.draftId, true);
    expect(failed.exitCode).toBe(1);
    const error = parseEnvelope(failed.stdout).error;
    expect(error?.code).toBe("SELF_CHECK_FAILED");
    expect(error?.message).toContain("exit code 7");
    expect(fs.readFileSync(path.join(next.draftDir, "out", "data.txt"), "utf8")).toBe("not cached bytes");

    fs.writeFileSync(checker, `${readsCachedBytes}print('checked cache')\n`);
    const reused = seal(next.draftId, true);
    expect(reused.exitCode).toBe(0);
    const result = SealResultSchema.parse(parseEnvelope(reused.stdout).data);
    expect(result.cacheHit).toBe(true);
    expect(result.pkgId).toBe(originalResult.pkgId);
    expect(result.selfCheck?.stdout_tail.trim()).toBe("checked cache");
    expect(fs.readFileSync(manifestPath, "utf8")).toBe(originalManifest);
    expect(fs.existsSync(path.join(originalResult.storeDir, "check.py"))).toBe(false);
    expect(fs.existsSync(next.draftDir)).toBe(false);
  });

  test("hermeticity derivation (pure, assumed-pure, impure) and impure witness fast-seal + out_tree pkg_id folding", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const repoDir = path.join(tmp, "pure-repo");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    const git = (args: readonly string[]) => {
      const proc = Bun.spawnSync(["git", "-C", repoDir, ...args], { stdout: "pipe", stderr: "pipe" });
      if (proc.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
      }
    };
    git(["init", "-b", "main"]);
    git(["config", "user.name", "Test"]);
    git(["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repoDir, "uv.lock"), "version = 1\n", "utf8");
    git(["add", "."]);
    git(["commit", "-m", "init"]);

    const configPath = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      repos: { "pure-tool": repoDir },
    });
    const caseDir = setupCase(tmp, "kangping", "purity-case", configPath);

    // 1. repo without externals -> "pure" + Tier 1 cacheHit reuse
    const pureSpec = {
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {},
      params: { x: 1 },
      impl: {
        mode: "hosted",
        runtime: { kind: "repo", repo_id: "pure-tool" },
        commands: [
          [
            "bun",
            "-e",
            "require('fs').writeFileSync(require('path').join(process.argv[1],'p.txt'),'pure')",
            "{out}",
          ],
        ],
      },
    };
    const pureD1 = createDraft(caseDir, "pure-pkg", configPath, tmp, "hosted");
    fs.writeFileSync(path.join(pureD1.draftDir, "spec.yaml"), YAML.stringify(pureSpec), "utf8");
    const pureSeal1 = SealResultSchema.parse(
      parseEnvelope(
        runWpkg(["pkg", "seal", pureD1.draftId, "--case", caseDir, "--json", "--config", configPath], {
          cwd: tmp,
        }).stdout,
      ).data,
    );
    expect(pureSeal1.manifest.meta.hermeticity).toBe("pure");
    expect(pureSeal1.manifest.identity.out_tree).toBeUndefined();

    const pureD2 = createDraft(caseDir, "pure-pkg", configPath, tmp, "hosted");
    fs.writeFileSync(path.join(pureD2.draftDir, "spec.yaml"), YAML.stringify(pureSpec), "utf8");
    const pureSeal2 = SealResultSchema.parse(
      parseEnvelope(
        runWpkg(["pkg", "seal", pureD2.draftId, "--case", caseDir, "--json", "--config", configPath], {
          cwd: tmp,
        }).stdout,
      ).data,
    );
    expect(pureSeal2.status).toBe("reused");
    expect(pureSeal2.cacheHit).toBe(true);
    expect(pureSeal2.pkgId).toBe(pureSeal1.pkgId);

    // 2. repo with assumed-pure external (including optional version + binary_sha256) -> "assumed-pure"
    const binHash = `sha256:${"a".repeat(64)}`;
    const assumedD = createDraft(caseDir, "assumed-pkg", configPath, tmp, "hosted");
    fs.writeFileSync(
      path.join(assumedD.draftDir, "spec.yaml"),
      YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "build",
        inputs: {},
        params: {},
        impl: {
          mode: "hosted",
          runtime: { kind: "repo", repo_id: "pure-tool" },
          externals: [
            { name: "hydrosim-bin", assumed: "pure", version: "2.4.1", binary_sha256: binHash },
          ],
          commands: [
            [
              "bun",
              "-e",
              "require('fs').writeFileSync(require('path').join(process.argv[1],'a.txt'),'ap')",
              "{out}",
            ],
          ],
        },
      }),
      "utf8",
    );
    const assumedSeal = SealResultSchema.parse(
      parseEnvelope(
        runWpkg(["pkg", "seal", assumedD.draftId, "--case", caseDir, "--json", "--config", configPath], {
          cwd: tmp,
        }).stdout,
      ).data,
    );
    expect(assumedSeal.manifest.meta.hermeticity).toBe("assumed-pure");
    expect(assumedSeal.manifest.identity.out_tree).toBeUndefined();

    // 3. uv with an impure external -> "impure": disables Tier 1 cache-hit, folds out_tree into pkg_id,
    //    honors same-Draft Run Witness fast-seal, and different outputs yield distinct pkg_ids
    const impureCounter = path.join(tmp, "impure-count.txt");
    const impureRunScript = [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));',
      `const counterPath = ${JSON.stringify(impureCounter)};`,
      'const prev = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8")) : 0;',
      'fs.writeFileSync(counterPath, String(prev + 1), "utf8");',
      'fs.writeFileSync(path.join(ctx.out_dir, "val.txt"), process.env.IMPURE_VAL ?? "x", "utf8");',
    ].join("\n");
    const impureSpec = {
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {},
      params: {},
      impl: {
        mode: "scripted",
        runtime: { kind: "uv", repo_id: "pure-tool" },
        externals: [
          { name: "local-helper", assumed: "pure" },
          { name: "live-weather-api", assumed: "impure" },
        ],
        entrypoint: ["bun", "scripts/run.ts"],
      },
    };

    const impD1 = createDraft(caseDir, "impure-ext", configPath, tmp, "scripted");
    fs.writeFileSync(path.join(impD1.draftDir, "scripts", "run.ts"), impureRunScript, "utf8");
    fs.writeFileSync(path.join(impD1.draftDir, "spec.yaml"), YAML.stringify(impureSpec), "utf8");

    // draft run + seal on Draft 1 MUST execute only once (Run Witness honored for impure!)
    expect(
      runWpkg(["pkg", "draft", "run", impD1.draftId, "--case", caseDir, "--json", "--config", configPath], {
        cwd: tmp,
        env: { IMPURE_VAL: "run-one" },
      }).exitCode,
    ).toBe(0);
    expect(fs.readFileSync(impureCounter, "utf8")).toBe("1");

    const impSeal1 = SealResultSchema.parse(
      parseEnvelope(
        runWpkg(["pkg", "seal", impD1.draftId, "--case", caseDir, "--json", "--config", configPath], {
          cwd: tmp,
          env: { IMPURE_VAL: "run-two" },
        }).stdout,
      ).data,
    );
    expect(fs.readFileSync(impureCounter, "utf8")).toBe("1");
    expect(impSeal1.witnessUsed).toBe(true);
    expect(impSeal1.cacheHit).toBe(false);
    expect(impSeal1.manifest.meta.hermeticity).toBe("impure");
    expect(impSeal1.manifest.identity.out_tree).toBeDefined();
    expect(fs.readFileSync(path.join(impSeal1.storeDir, "out", "val.txt"), "utf8")).toBe("run-one");

    // Draft 2 with identical spec+scripts MUST NOT short-circuit via Tier 1; different output -> distinct pkg_id
    const impD2 = createDraft(caseDir, "impure-ext", configPath, tmp, "scripted");
    fs.writeFileSync(path.join(impD2.draftDir, "scripts", "run.ts"), impureRunScript, "utf8");
    fs.writeFileSync(path.join(impD2.draftDir, "spec.yaml"), YAML.stringify(impureSpec), "utf8");
    const impSeal2 = SealResultSchema.parse(
      parseEnvelope(
        runWpkg(["pkg", "seal", impD2.draftId, "--case", caseDir, "--json", "--config", configPath], {
          cwd: tmp,
          env: { IMPURE_VAL: "run-two" },
        }).stdout,
      ).data,
    );
    expect(fs.readFileSync(impureCounter, "utf8")).toBe("2");
    expect(impSeal2.status).toBe("sealed");
    expect(impSeal2.pkgId).not.toBe(impSeal1.pkgId);
    expect(fs.readFileSync(path.join(impSeal2.storeDir, "out", "val.txt"), "utf8")).toBe("run-two");
  });
});
