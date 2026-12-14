import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { BlobStatusResultSchema } from "../src/schemas/blob.ts";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import {
  DraftCreateResultSchema,
  DraftListResultSchema,
  DraftMetaSchema,
  DraftRunResultSchema,
  SealResultSchema,
  V5ContextSchema,
} from "../src/schemas/draft.ts";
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
  return CaseNewResultSchema.parse(parseEnvelope(res.stdout).data).caseDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test.each(["complete", "interrupt"])("a live Draft protects Source bytes without pinning them after %s", async (finish) => {
  const tmp = makeTempDir();
  const root = path.join(tmp, "workdirs");
  const config = writeTempConfig(tmp, { defaultRoot: root, blobCache: { budgetBytes: 1, lowWaterBytes: 0 } });
  const caseDir = setupCase(tmp, "kangping", "active-source", config);
  const source = path.join(tmp, "source.txt");
  fs.writeFileSync(source, "Draft consumption fixture\n");
  const run = (args: readonly string[]) => runWpkg([...args, "--json", "--config", config], { cwd: tmp });
  const ingested = IngestResultSchema.parse(parseEnvelope(run([
    "pkg", "ingest", "source", "--from", source, "--case", caseDir, "--local-only",
  ]).stdout).data);
  const created = DraftCreateResultSchema.parse(parseEnvelope(run([
    "pkg", "draft", "new", "use", "--mode", "scripted", "--case", caseDir,
  ]).stdout).data);
  const { promise: ready, resolve: notify } = Promise.withResolvers<void>();
  const { promise: gate, resolve: release } = Promise.withResolvers<Response>();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    notify();
    return gate;
  } });
  fs.writeFileSync(path.join(created.draftDir, "spec.yaml"), YAML.stringify({
    schema: "workdir-pkg-spec/v5", role: "build",
    params: {},
    inputs: { first: { pkg: ingested.pkgId, path: "source.txt" }, second: { pkg: ingested.pkgId, path: "source.txt" } },
    impl: { mode: "scripted", runtime: { kind: "system", name: "bun" }, entrypoint: ["bun", "scripts/use.ts"] },
  }));
  const script = path.join(created.draftDir, "scripts", "use.ts");
  fs.writeFileSync(script, `
    import path from "node:path";
    const ctx = await Bun.file(process.env.V5_CONTEXT).json();
    const first = await Bun.file(ctx.inputs.first.resolved_path).text();
    if (!(await fetch(${JSON.stringify(server.url.href)})).ok) process.exit(8);
    const second = await Bun.file(ctx.inputs.second.resolved_path).text();
    await Bun.write(path.join(ctx.out_dir, "read.txt"), first + second);
  `);
  const planArgs = ["blob", "prune", "--budget", "0B"];
  const runArgs = ["pkg", "draft", "run", created.draftId, "--case", caseDir];
  const child = Bun.spawn(["bun", CLI_ENTRY, ...runArgs, "--json", "--config", config], { cwd: tmp, stdout: "pipe" });
  const output = new Response(child.stdout).text();
  try {
    await Promise.race([ready, child.exited.then(async code => { throw Error(`Draft exited before reading (${code}): ${await output}`); })]);
    expect(parseEnvelope(run([...planArgs, "--plan"]).stdout).data).toMatchObject({ activeBlobCount: 1, candidates: [] });
    const pruned = run(planArgs);
    expect(pruned.exitCode).toBe(0);
    expect(parseEnvelope(pruned.stdout).data).toMatchObject({ status: "partial", activeBlobCount: 1, evictedBlobs: 0 });
    const confirmed = run(["blob", "prune", "--confirm"]);
    expect(confirmed.exitCode).toBe(0);
    const deadline = Date.now() + 8_000;
    for (;;) {
      const status = parseEnvelope(run(["blob", "status"]).stdout);
      const { work } = BlobStatusResultSchema.parse(status.data);
      const prune = work.find(task => task.kind === "prune");
      if (prune?.state === "completed") {
        expect(prune.result).toMatchObject({ status: "partial", activeBlobCount: 1, evictedBlobs: 0 });
        break;
      }
      if (Date.now() > deadline || prune?.state === "failed") throw new Error(`Unexpected active-Draft prune result: ${JSON.stringify(prune)}`);
    }
    expect(fs.readFileSync(path.join(ingested.storeDir, "out", "source.txt"), "utf8")).toBe("Draft consumption fixture\n");
    const sha256 = ingested.manifest.outputs[0]!.sha256;
    if (finish === "interrupt") {
      child.kill("SIGKILL");
      await child.exited;
      release(new Response("interrupted", { status: 409 }));
      expect(parseEnvelope(run([...planArgs, "--plan"]).stdout).data).toMatchObject({
        activeBlobCount: 0, candidates: [{ sha256, usesInLast30Days: 0, lastUsedSource: "mtime" }],
      });
      return;
    }
    release(new Response("continue"));
    expect(await child.exited).toBe(0);
    expect(fs.readFileSync(path.join(created.draftDir, "out", "read.txt"), "utf8")).toBe("Draft consumption fixture\n".repeat(2));
    const once = { activeBlobCount: 0, candidates: [{ sha256, usesInLast30Days: 1, lastUsedSource: "usage" }] };
    expect(parseEnvelope(run([...planArgs, "--plan"]).stdout).data).toMatchObject(once);
    fs.writeFileSync(script, `await Bun.file(${JSON.stringify(path.join(ingested.storeDir, "out", "source.txt"))}).text(); process.exit(8);`);
    expect(run(runArgs).exitCode).not.toBe(0);
    expect(parseEnvelope(run([...planArgs, "--plan"]).stdout).data).toMatchObject(once);
  } finally {
    release(new Response("cleanup", { status: 409 }));
    child.kill("SIGKILL");
    await server.stop(true);
    await child.exited;
    fs.chmodSync(path.join(ingested.storeDir, "out", "source.txt"), 0o666);
  }
}, 20_000);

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
    const d1 = DraftCreateResultSchema.parse(env1.data);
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
    const d2 = DraftCreateResultSchema.parse(parseEnvelope(new2.stdout).data);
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
    const listData = DraftListResultSchema.parse(parseEnvelope(listRes.stdout).data);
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

  test("Draft run, Seal, and discard refuse nested frozen trees before changing any Draft files", () => {
    const tmp = makeTempDir();
    const root = path.join(tmp, "workdirs");
    fs.mkdirSync(root);
    const configPath = writeTempConfig(tmp, { defaultRoot: root });
    const caseDir = setupCase(tmp, "kangping", "frozen-draft", configPath);
    const flags = ["--case", caseDir, "--json", "--config", configPath];
    const options = { cwd: tmp };
    const created = runWpkg(["pkg", "draft", "new", "frozen-draft", ...flags], options);
    expect(created.exitCode).toBe(0);
    const draft = DraftCreateResultSchema.parse(parseEnvelope(created.stdout).data);
    const calls = path.join(tmp, "recipe-calls.txt");
    const spec = YAML.stringify({
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {},
      params: {},
      impl: {
        mode: "hosted",
        runtime: { kind: "system", name: "bun" },
        commands: [["bun", "-e",
          "const fs=require('node:fs');fs.appendFileSync(process.argv[2],'run\\n');fs.writeFileSync(process.argv[1]+'/artifact.txt','computed')",
          "{out}", calls]],
      },
    });
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), spec);
    const run = () => runWpkg(["pkg", "draft", "run", draft.draftId, ...flags], options);
    expect(run().exitCode).toBe(0);
    const witnessPath = path.join(draft.draftDir, ".run-witness.json");
    const witness = fs.readFileSync(witnessPath, "utf8");
    const artifact = path.join(draft.draftDir, "out", "artifact.txt");
    const scratch = path.join(draft.draftDir, "work", "aaa-scratch.txt");
    fs.writeFileSync(scratch, "keep scratch");

    const outNested = path.join(draft.draftDir, "out", "zzz-nested");
    const workNested = path.join(draft.draftDir, "work", "zzz-nested");
    const legacy = "historical marker (not parsed)";
    fs.mkdirSync(path.join(outNested, "frozen"), { recursive: true });
    fs.writeFileSync(path.join(outNested, "frozen", "workdir-dag.yaml"), legacy);
    fs.writeFileSync(path.join(outNested, "frozen", "archive.txt"), "keep archive");

    const assertRefused = (result: { exitCode: number; stdout: string }, nested: string) => {
      expect(result.exitCode).toBe(2);
      expect(parseEnvelope(result.stdout).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
      expect(fs.readFileSync(path.join(nested, "frozen", "workdir-dag.yaml"), "utf8")).toBe(legacy);
      expect(fs.readFileSync(path.join(nested, "frozen", "archive.txt"), "utf8")).toBe("keep archive");
      expect(fs.readFileSync(artifact, "utf8")).toBe("computed");
      expect(fs.readFileSync(witnessPath, "utf8")).toBe(witness);
      expect(fs.readFileSync(scratch, "utf8")).toBe("keep scratch");
      expect(fs.readFileSync(path.join(draft.draftDir, "spec.yaml"), "utf8")).toBe(spec);
      expect(fs.readFileSync(calls, "utf8")).toBe("run\n");
      expect(fs.readdirSync(path.join(caseDir, "store"))).toEqual([]);
    };

    assertRefused(run(), outNested);
    fs.renameSync(outNested, workNested);
    assertRefused(runWpkg(["pkg", "seal", draft.draftId, ...flags], options), workNested);
    const discard = () => runWpkg(["pkg", "draft", "discard", draft.draftId, ...flags], options);
    assertRefused(discard(), workNested);

    // A directory alias is only unlinked; its external target is not walked or removed.
    const external = path.join(tmp, "external-history");
    fs.renameSync(workNested, external);
    fs.mkdirSync(workNested);
    fs.symlinkSync(external, path.join(workNested, "alias"), process.platform === "win32" ? "junction" : "dir");
    expect(discard().exitCode).toBe(0);
    expect(fs.existsSync(draft.draftDir)).toBe(false);
    expect(fs.readFileSync(path.join(external, "frozen", "workdir-dag.yaml"), "utf8")).toBe(legacy);
    expect(fs.readFileSync(path.join(external, "frozen", "archive.txt"), "utf8")).toBe("keep archive");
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
    const srcPkgId = IngestResultSchema.parse(parseEnvelope(ingestRes.stdout).data).pkgId;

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
    const draft = DraftCreateResultSchema.parse(parseEnvelope(newRes.stdout).data);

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
    const runData = DraftRunResultSchema.parse(parseEnvelope(runRes.stdout).data);
    expect(runData.draftId).toBe(draft.draftId);
    expect(runData.outputs.map((o) => o.path)).toEqual(["result.txt"]);
    expect(fs.readFileSync(path.join(draft.draftDir, "out", "result.txt"), "utf8")).toBe("252");

    // seal commits atomically into store/<slug>-<short8>/ and retires draft
    const sealRes = runWpkg(
      ["pkg", "seal", "hosted-build", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(sealRes.exitCode).toBe(0);
    const sealData = SealResultSchema.parse(parseEnvelope(sealRes.stdout).data);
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
    const draft2 = DraftCreateResultSchema.parse(parseEnvelope(newRes2.stdout).data);
    fs.writeFileSync(path.join(draft2.draftDir, "config", "settings.json"), '{"factor":2}\n', "utf8");
    fs.writeFileSync(path.join(draft2.draftDir, "spec.yaml"), YAML.stringify(spec), "utf8");

    const seal2Res = runWpkg(
      ["pkg", "seal", draft2.draftId, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(seal2Res.exitCode).toBe(0);
    const seal2Data = SealResultSchema.parse(parseEnvelope(seal2Res.stdout).data);
    expect(seal2Data.status).toBe("reused");
    expect(seal2Data.pkgId).toBe(sealData.pkgId);
    expect(seal2Data.storeDir).toBe(sealData.storeDir);
    expect(fs.existsSync(draft2.draftDir)).toBe(false);

    // Unknown placeholder fails with Exit 2
    const newRes3 = runWpkg(
      ["pkg", "draft", "new", "bad-ph", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    const draft3 = DraftCreateResultSchema.parse(parseEnvelope(newRes3.stdout).data);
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

  test("Hosted repo and uv Recipes run in the mapped checkout; uv refuses a stale lock", () => {
    const tmp = makeTempDir();
    const root = path.join(tmp, "workdirs");
    const repo = path.join(tmp, "mapped checkout");
    fs.mkdirSync(root);
    fs.mkdirSync(repo);
    const configPath = writeTempConfig(tmp, { defaultRoot: root, repos: { toolbox: repo } });
    const caseDir = setupCase(tmp, "kangping", "hosted-runtime", configPath);
    const pyproject = path.join(repo, "pyproject.toml");
    const projectToml = '[project]\nname = "wpkg-fixture"\nversion = "0.1.0"\nrequires-python = ">=3.10"\n';
    fs.writeFileSync(pyproject, projectToml);
    fs.writeFileSync(path.join(repo, ".gitignore"), ".venv/\n");
    fs.writeFileSync(path.join(repo, "compute.py"), [
      "from pathlib import Path",
      "import sys",
      "if sys.argv[2] == 'uv':",
      "    assert sys.prefix != sys.base_prefix",
      "assert Path('pyproject.toml').is_file()",
      "Path(sys.argv[1], 'result.txt').write_text('from resolved checkout')",
    ].join("\n"));
    const env = {
      ...process.env,
      UV_OFFLINE: "1",
      UV_PYTHON_DOWNLOADS: "never",
      UV_PYTHON: Bun.which("python") ?? "python",
      UV_CACHE_DIR: path.join(tmp, "uv-cache"),
      UV_PROJECT_ENVIRONMENT: path.join(tmp, "other-environment"),
      VIRTUAL_ENV: "",
    };
    const lock = Bun.spawnSync(["uv", "lock", "--offline", "--no-python-downloads"], {
      cwd: repo, env, stdout: "pipe", stderr: "pipe",
    });
    if (lock.exitCode !== 0) throw new Error(`uv lock failed: ${lock.stderr.toString()}`);
    const git = (...args: string[]) => {
      const proc = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
      if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
      return proc.stdout.toString().trim();
    };
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("add", ".");
    git("commit", "-m", "temporary locked tool");
    const commit = git("rev-parse", "HEAD");
    const lockPath = path.join(repo, "uv.lock");
    const lockBytes = fs.readFileSync(lockPath);

    for (const kind of ["repo", "uv", "stale-uv"]) {
      const runtimeKind = kind === "repo" ? "repo" : "uv";
      if (kind === "stale-uv") {
        fs.writeFileSync(pyproject, projectToml.replace("0.1.0", "0.2.0"));
        git("add", "pyproject.toml");
        git("commit", "-m", "change the project without refreshing its lock");
      }
      const created = runWpkg(["pkg", "draft", "new", kind, "--case", caseDir, "--json", "--config", configPath], { cwd: tmp });
      expect(created.exitCode).toBe(0);
      const draft = DraftCreateResultSchema.parse(parseEnvelope(created.stdout).data);
      fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify({
        schema: "workdir-pkg-spec/v5",
        role: "build",
        inputs: {},
        params: {},
        impl: {
          mode: "hosted",
          runtime: { kind: runtimeKind, repo_id: "toolbox", commit: git("rev-parse", "HEAD") },
          commands: [["python", "compute.py", "{out}", runtimeKind]],
        },
      }));
      const sealed = runWpkg(["pkg", "seal", draft.draftId, "--case", caseDir, "--json", "--config", configPath], { cwd: tmp, env });
      expect(fs.readFileSync(lockPath)).toEqual(lockBytes);
      if (kind === "stale-uv") {
        expect(sealed.exitCode).toBe(3);
        expect(parseEnvelope(sealed.stdout).error?.code).toBe("RECIPE_EXECUTION_FAILED");
        expect(fs.existsSync(draft.draftDir)).toBe(true);
        continue;
      }
      expect(sealed.exitCode).toBe(0);
      const result = SealResultSchema.parse(parseEnvelope(sealed.stdout).data);
      const resolved = result.manifest.identity.impl.runtime;
      expect(resolved).toMatchObject({ kind, repo_id: "toolbox", git_commit: commit });
      if (resolved.kind === "uv") {
        expect(resolved.uv_lock_sha256).toBe(`sha256:${new Bun.CryptoHasher("sha256").update(lockBytes).digest("hex")}`);
      }
      expect(JSON.stringify(result.manifest.identity)).not.toContain("mapped checkout");
      expect(fs.readFileSync(path.join(result.storeDir, "out", "result.txt"), "utf8")).toBe("from resolved checkout");
    }
  });

  test("Build Seal refuses an outbound archive beside expanded files in out/", () => {
    const tmp = makeTempDir();
    const root = path.join(tmp, "workdirs");
    fs.mkdirSync(root);
    const configPath = writeTempConfig(tmp, { defaultRoot: root });
    const caseDir = setupCase(tmp, "kangping", "archive-case", configPath);
    const created = runWpkg(["pkg", "draft", "new", "with-archive", "--case", caseDir, "--json", "--config", configPath], { cwd: tmp });
    expect(created.exitCode).toBe(0);
    const draft = DraftCreateResultSchema.parse(parseEnvelope(created.stdout).data);
    const makeArchive = [
      "from pathlib import Path",
      "import sys, zipfile",
      "out = Path(sys.argv[1])",
      "(out / 'map.tif').write_bytes(b'example raster')",
      "with zipfile.ZipFile(out / 'maps.ZIP', 'w') as archive:",
      "    archive.write(out / 'map.tif', 'map.tif')",
    ].join("\n");
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify({
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: {},
      params: {},
      impl: {
        mode: "hosted",
        runtime: { kind: "system", name: "python" },
        commands: [["python", "-c", makeArchive, "{out}"]],
      },
    }));
    const seal = runWpkg(["pkg", "seal", draft.draftId, "--case", caseDir, "--json", "--config", configPath], { cwd: tmp });
    expect(seal.exitCode).toBe(3);
    expect(parseEnvelope(seal.stdout).error?.code).toBe("BUILD_OUTPUT_ARCHIVE");
    expect(fs.existsSync(path.join(draft.draftDir, "out", "maps.ZIP"))).toBe(true);
    expect(fs.readdirSync(path.join(caseDir, "store"))).toEqual([]);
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
    const srcPkgId = IngestResultSchema.parse(parseEnvelope(ingestRes.stdout).data).pkgId;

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
    const draft = DraftCreateResultSchema.parse(parseEnvelope(newRes.stdout).data);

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
    const dirtyRunData = DraftRunResultSchema.parse(parseEnvelope(dirtyRun.stdout).data);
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
    const sealData = SealResultSchema.parse(parseEnvelope(cleanSeal.stdout).data);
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
    const hostedDraft = DraftCreateResultSchema.parse(parseEnvelope(hostedNew.stdout).data);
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
    const verifyDraft = DraftCreateResultSchema.parse(parseEnvelope(verifyNew.stdout).data);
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
    const verifyPkgId = SealResultSchema.parse(parseEnvelope(verifySeal.stdout).data).pkgId;

    // 4. Build consuming Verify -> Exit 2 VERIFY_TERMINAL_LEAF_VIOLATION
    const badBuildNew = runWpkg(
      ["pkg", "draft", "new", "consume-verify-b", "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    const badBuildDraft = DraftCreateResultSchema.parse(parseEnvelope(badBuildNew.stdout).data);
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
    const badVerifyDraft = DraftCreateResultSchema.parse(parseEnvelope(badVerifyNew.stdout).data);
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
    const emptyDraft = DraftCreateResultSchema.parse(parseEnvelope(emptyNew.stdout).data);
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
    const secretDraft = DraftCreateResultSchema.parse(parseEnvelope(secretNew.stdout).data);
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
    const dataA = SealResultSchema.parse(parseEnvelope(okSealA.stdout).data);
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
    const secretDraftB = DraftCreateResultSchema.parse(parseEnvelope(secretNewB.stdout).data);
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
    const dataB = SealResultSchema.parse(parseEnvelope(okSealB.stdout).data);
    expect(dataB.status).toBe("sealed");
    expect(dataB.pkgId).not.toBe(dataA.pkgId);
  });
});
