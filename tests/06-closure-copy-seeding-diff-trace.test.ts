import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { BlobPruneResultSchema, BlobPullResultSchema } from "../src/schemas/blob.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { DeliverResultSchema, SlotSetResultSchema } from "../src/schemas/delivery.ts";
import { DraftCreateResultSchema, DraftMetaSchema, DraftRunResultSchema, SealResultSchema } from "../src/schemas/draft.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import {
  CaseCopyResultSchema,
  PackageDiffResultSchema,
  PackageManifestSchema,
  PackageTraceResultSchema,
  type PackageManifest,
} from "../src/schemas/package.ts";
import { createRemovableMirrorFixture } from "./fixtures/removable-mirror.ts";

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

type CliRunOptions = { cwd?: string; env?: Record<string, string | undefined>; preload?: string };

function runWpkg(
  args: readonly string[],
  options: CliRunOptions = {},
) {
  const preload = options.preload === undefined ? [] : ["--preload", options.preload];
  const proc = Bun.spawnSync(["bun", ...preload, CLI_ENTRY, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: { ...process.env, TZ: "UTC", WPKG_MIRROR_SCAN_DIRS: "", ...options.env },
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

function cli(cwd: string | CliRunOptions, configPath: string, ...args: string[]) {
  const result = runWpkg([...args, "--json", "--config", configPath], typeof cwd === "string" ? { cwd } : cwd);
  if (result.exitCode !== 0) {
    throw new Error(`${args.join(" ")} failed (${result.exitCode}): ${result.stdout}\n${result.stderr}`);
  }
  return parseEnvelope(result.stdout);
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
  return IngestResultSchema.parse(parseEnvelope(res.stdout).data);
}

function createScriptedDraft(options: {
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
  const draftData = DraftCreateResultSchema.parse(parseEnvelope(createRes.stdout).data);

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
  return draftData;
}

function buildAndSealScripted(options: Parameters<typeof createScriptedDraft>[0]) {
  const draftData = createScriptedDraft(options);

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

function closureFreezeFixture() {
  const tmp = makeTempDir();
  const root = path.join(tmp, "workdirs");
  const hdd = createRemovableMirrorFixture(tmp);
  const config = writeTempConfig(tmp, { defaultRoot: root, mirrors: hdd.mirrors });
  const origin = setupCase(tmp, "origin", "closure", config);
  const rawFirst = path.join(tmp, "first.txt");
  const rawLast = path.join(tmp, "last-input");
  fs.writeFileSync(rawFirst, "first Source bytes");
  fs.mkdirSync(path.join(rawLast, "nested"), { recursive: true });
  fs.writeFileSync(path.join(rawLast, "nested", "last.txt"), "last Source bytes");
  const first = ingestSource(origin, "first", rawFirst, config, tmp);
  const last = ingestSource(origin, "last", rawLast, config, tmp);
  cli(hdd.options, config, "blob", "push", origin);
  const recipe = {
    caseDir: origin,
    slug: "closure",
    role: "build" as const,
    inputs: { first: { pkg: first.pkgId, path: "first.txt" }, last: { pkg: last.pkgId } },
    scriptBody: `
      import fs from "node:fs";
      import path from "node:path";
      const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
      fs.copyFileSync(ctx.inputs.first.resolved_path, path.join(ctx.out_dir, "result.txt"));
    `,
    configPath: config,
    cwd: tmp,
  };
  const { seal: build } = buildAndSealScripted(recipe);
  const frozen = path.join(tmp, "legacy");
  fs.mkdirSync(frozen);
  fs.writeFileSync(path.join(frozen, "workdir-dag.yaml"), "format: 4\n");
  return { tmp, root, config, origin, first, last, recipe, build, frozen, hdd };
}

function blobPath(root: string, manifest: PackageManifest): string {
  const hex = manifest.outputs[0]!.sha256.slice("sha256:".length);
  return path.join(root, ".wpkg-blobs", "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
}

function expectFreeze(config: string, cwd: string | CliRunOptions, ...args: string[]) {
  const result = runWpkg([...args, "--json", "--config", config], typeof cwd === "string" ? { cwd } : cwd);
  expect(result.exitCode).toBe(2);
  expect(parseEnvelope(result.stdout).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
}

const directoryLink = process.platform === "win32" ? "junction" : "dir";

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
    const revDraft = DraftCreateResultSchema.parse(parseEnvelope(revDraftRes.stdout).data);
    const revMetaPath = path.join(revDraft.draftDir, ".draft.json");
    const revMeta = DraftMetaSchema.parse(JSON.parse(fs.readFileSync(revMetaPath, "utf8")));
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

    expect(fs.readFileSync(path.join(caseB, "store", build2.dirName, "manifest.json"))).toEqual(
      fs.readFileSync(path.join(build2.storeDir, "manifest.json")),
    );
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
    expect(srcStat.ino).toBe(fs.statSync(path.join(srcPkg.storeDir, "out", "wind.csv")).ino);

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

    for (const fromPath of [build2.storeDir, path.join(build2.storeDir, "out", "b2.txt")]) {
      const flatten = runWpkg(
        ["pkg", "ingest", "fake-source", "--from", fromPath, "--case", caseB, "--json", "--config", configPath],
        { cwd: tmp },
      );
      expect(flatten.exitCode).toBe(2);
      expect(parseEnvelope(flatten.stdout).error?.code).toBe("INGEST_STORE_PACKAGE");
    }
  }, 30_000);

  test("Delivery and Current Slot refs work for closure copy, draft seeding, diff, trace, and blob pull", () => {
    const tmp = makeTempDir();
    const config = writeTempConfig(tmp, { defaultRoot: path.join(tmp, "workdirs") });
    const origin = setupCase(tmp, "origin", "original", config);
    const originSibling = setupCase(tmp, "origin", "sibling", config);
    const target = setupCase(tmp, "consumer", "seeded", config);
    const detachedTarget = setupCase(tmp, "consumer", "detached", config);
    const copyCase = setupCase(tmp, "consumer", "copied", config);
    const raw = path.join(tmp, "raw.txt");
    fs.writeFileSync(raw, "source payload");
    const src = ingestSource(origin, "raw", raw, config, tmp);
    const { seal: upstream } = buildAndSealScripted({
      caseDir: origin,
      slug: "upstream",
      role: "build",
      inputs: { raw: { pkg: src.pkgId } },
      scriptBody: `
        import fs from "node:fs";
        import path from "node:path";
        const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
        fs.writeFileSync(path.join(ctx.out_dir, "input.txt"), "input");
      `,
      configPath: config,
      cwd: tmp,
    });
    const recipe = {
      caseDir: origin,
      slug: "recipe",
      role: "build" as const,
      inputs: { upstream: { pkg: upstream.pkgId } },
      params: { scale: 1 },
      configFiles: { "nested/settings.txt": "unchanged\n" },
      checkPy: "raise SystemExit(0)\n",
      title: "Do not inherit",
      scriptBody: `
        import fs from "node:fs";
        import path from "node:path";
        const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
        fs.writeFileSync(path.join(ctx.out_dir, "result.txt"), String(ctx.params.scale));
      `,
      configPath: config,
      cwd: tmp,
    };
    const { seal: a } = buildAndSealScripted(recipe);
    const { seal: b } = buildAndSealScripted({ ...recipe, params: { scale: 2 } });
    const delivery = DeliverResultSchema.parse(cli(origin, config, "project", "deliver", a.pkgId, "--slug", "export").data);
    const deliveryRef = `delivery:${delivery.folderName}`;
    const currentRef = "current:preferred";
    SlotSetResultSchema.parse(cli(origin, config, "project", "slot", "set", "preferred", b.pkgId, "--note", "latest").data);

    for (const [ref, pkg, detach] of [[deliveryRef, a, false], [currentRef, b, true]] as const) {
      const pull = BlobPullResultSchema.parse(cli(tmp, config, "blob", "pull", ref).data);
      expect(pull.packages.map(pulled => pulled.pkgId)).toEqual([pkg.pkgId]);
      const caseDir = detach ? detachedTarget : target;
      const seed = DraftCreateResultSchema.parse(cli(caseDir, config,
        "pkg", "draft", "new", "seed", "--from", ref, ...(detach ? ["--detach"] : []),
      ).data);
      expect(seed.revisedFrom).toBe(detach ? undefined : pkg.pkgId);
      const meta = DraftMetaSchema.parse(JSON.parse(fs.readFileSync(path.join(seed.draftDir, ".draft.json"), "utf8")));
      expect(Object.hasOwn(meta, "revised_from")).toBe(!detach);
      for (const rel of ["spec.yaml", "config/nested/settings.txt", "scripts/run.ts", "check.py"]) {
        expect(fs.readFileSync(path.join(seed.draftDir, rel))).toEqual(fs.readFileSync(path.join(pkg.storeDir, rel)));
      }
      expect(fs.existsSync(path.join(seed.draftDir, "README.md"))).toBe(false);
      expect(fs.readdirSync(path.join(seed.draftDir, "out"))).toEqual([]);
      expect(fs.readdirSync(path.join(caseDir, "store")).sort()).toEqual([src.dirName, upstream.dirName].sort());
      const sealed = SealResultSchema.parse(cli(caseDir, config, "pkg", "seal", seed.draftId).data);
      expect(sealed.pkgId).toBe(pkg.pkgId);
      expect(sealed.manifest.meta.revised_from).toBe(detach ? undefined : pkg.pkgId);

      const copied = CaseCopyResultSchema.parse(cli(copyCase, config, "case", "copy", ref,
        ...(detach ? ["--from-case", originSibling] : ["--project", "origin"]),
      ).data);
      expect(copied.targetPkgId).toBe(pkg.pkgId);
      const trace = PackageTraceResultSchema.parse(cli(tmp, config, "pkg", "trace", ref).data);
      expect(trace.rootPkgId).toBe(pkg.pkgId);
      expect(trace.nodes.map(({ pkgId, depth, hermeticity }) => [pkgId, depth, hermeticity])).toEqual([
        [pkg.pkgId, 2, "assumed-pure"], [upstream.pkgId, 1, "assumed-pure"], [src.pkgId, 0, "pure"],
      ]);
    }

    const diff = PackageDiffResultSchema.parse(cli(origin, config, "pkg", "diff", deliveryRef, currentRef).data);
    expect(diff).toEqual({
      pkgA: a.pkgId,
      pkgB: b.pkgId,
      sections: {
        spec: {
          a: { params: { scale: 1 }, config_tree: a.manifest.identity.config_tree },
          b: { params: { scale: 2 }, config_tree: a.manifest.identity.config_tree },
        },
      },
    });
    const changed = buildAndSealScripted({
      ...recipe,
      inputs: {},
      scriptBody: `${recipe.scriptBody}\n// changed implementation`,
    }).seal;
    const expanded = PackageDiffResultSchema.parse(cli(origin, config, "pkg", "diff", deliveryRef, changed.pkgId).data);
    expect(Object.keys(expanded.sections)).toEqual(["inputs", "impl"]);
    expect(expanded.sections.inputs?.b.inputs).toEqual({});
    expect(expanded.sections.impl?.a).not.toEqual(expanded.sections.impl?.b);
    expect(PackageDiffResultSchema.parse(cli(origin, config, "pkg", "diff", deliveryRef, a.pkgId).data).sections).toEqual({});
  }, 30_000);

  test("draft run, seal, and closure copy hydrate Source bytes online and fail with mount guidance offline", () => {
    const tmp = makeTempDir();
    const root = path.join(tmp, "workdirs");
    const hdd = createRemovableMirrorFixture(tmp);
    const mount = path.join(tmp, "simulated-rustfs");
    const keep = path.join(mount, ".keep");
    const config = writeTempConfig(tmp, {
      defaultRoot: root,
      mirrors: { ...hdd.mirrors, rustfsRoot: path.join(mount, "wpkg-blobs"), rustfsKeepPath: keep },
    });
    const origin = setupCase(tmp, "origin", "dehydrate", config);
    const target = setupCase(tmp, "consumer", "hydrate", config);
    const raw = path.join(tmp, "raw.txt");
    const payload = "exact source bytes\n";
    fs.writeFileSync(raw, payload);
    const source = ingestSource(origin, "hydrate-me", raw, config, tmp, { WPKG_MIRROR_SCAN_DIRS: "" });
    cli(hdd.options, config, "blob", "push", origin);
    const mounted = path.join(mount, "wpkg-blobs", path.relative(path.join(root, ".wpkg-blobs"), blobPath(root, source.manifest)));
    fs.mkdirSync(path.dirname(mounted), { recursive: true });
    fs.copyFileSync(raw, mounted);
    const srcOut = path.join(source.storeDir, "out", "raw.txt");
    const draft = createScriptedDraft({
      caseDir: origin,
      slug: "consume",
      role: "build",
      inputs: { raw: { pkg: source.pkgId, path: "raw.txt" } },
      scriptBody: `
        import fs from "node:fs";
        import path from "node:path";
        const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
        fs.copyFileSync(ctx.inputs.raw.resolved_path, path.join(ctx.out_dir, "result.txt"));
      `,
      configPath: config,
      cwd: tmp,
    });

    const commands = [
      { cwd: origin, args: ["pkg", "draft", "run", draft.draftId] },
      { cwd: origin, args: ["pkg", "seal", draft.draftId] },
      { cwd: target, args: ["case", "copy", source.pkgId] },
    ];
    for (const { cwd, args } of commands) {
      BlobPruneResultSchema.parse(cli(hdd.options, config, "blob", "prune", "--budget", "0B").data);
      expect(fs.existsSync(srcOut)).toBe(false);
      const offline = runWpkg([...args, "--json", "--config", config], { cwd, env: { WPKG_MIRROR_SCAN_DIRS: "" } });
      expect(offline.exitCode).toBe(3);
      const error = parseEnvelope(offline.stdout).error;
      expect(error?.code).toBe("MIRROR_OFFLINE");
      expect(error?.message).toContain("Mount rustfs");
      expect(fs.existsSync(srcOut)).toBe(false);
      fs.writeFileSync(keep, "");
      const online = cli(cwd, config, ...args);
      expect(fs.readFileSync(srcOut, "utf8")).toBe(payload);
      if (online.command === "pkg draft run") {
        const run = DraftRunResultSchema.parse(online.data);
        expect(fs.readFileSync(path.join(run.outDir, "result.txt"), "utf8")).toBe(payload);
      } else if (online.command === "pkg seal") {
        const seal = SealResultSchema.parse(online.data);
        expect(seal.witnessUsed).toBe(true);
        expect(fs.readFileSync(path.join(seal.storeDir, "out", "result.txt"), "utf8")).toBe(payload);
      } else {
        const copy = CaseCopyResultSchema.parse(online.data);
        expect(copy.targetPkgId).toBe(source.pkgId);
        expect(fs.readFileSync(path.join(target, "store", source.dirName, "out", "raw.txt"), "utf8")).toBe(payload);
      }
      fs.unlinkSync(keep);
    }
  }, 30_000);

  test("Draft run, Seal, and Closure Copy refuse a later frozen Source output before rehydrating an earlier Source", () => {
    const { tmp, root, config, origin, first, last, recipe, build, frozen, hdd } = closureFreezeFixture();
    const target = setupCase(tmp, "target", "closure", config);
    const draft = createScriptedDraft(recipe);
    const draftOut = path.join(draft.draftDir, "out");
    fs.writeFileSync(path.join(draftOut, "keep.txt"), "existing draft output");
    const originStore = path.join(origin, "store");
    const originEntries = fs.readdirSync(originStore);

    cli(hdd.options, config, "blob", "prune", "--budget", "0B");
    const firstOut = path.join(first.storeDir, "out", "first.txt");
    const firstBlob = blobPath(root, first.manifest);
    expect(fs.existsSync(firstOut)).toBe(false);
    expect(fs.existsSync(firstBlob)).toBe(false);
    const linkedOut = path.join(last.storeDir, "out", "nested");
    fs.rmdirSync(linkedOut);
    fs.symlinkSync(frozen, linkedOut, directoryLink);

    for (const [cwd, ...args] of [
      [origin, "pkg", "draft", "run", draft.draftId],
      [origin, "pkg", "seal", draft.draftId],
      [target, "case", "copy", build.pkgId, "--from-case", origin],
    ] as const) {
      expectFreeze(config, { ...hdd.options, cwd }, ...args);
      expect(fs.existsSync(firstOut)).toBe(false);
      expect(fs.existsSync(firstBlob)).toBe(false);
      expect(fs.readdirSync(originStore)).toEqual(originEntries);
      expect(fs.readdirSync(path.join(target, "store"))).toEqual([]);
      expect(fs.readdirSync(draftOut)).toEqual(["keep.txt"]);
      expect(fs.readFileSync(path.join(draftOut, "keep.txt"), "utf8")).toBe("existing draft output");
      expect(fs.existsSync(path.join(draft.draftDir, ".run-witness.json"))).toBe(false);
      expect(fs.readdirSync(frozen)).toEqual(["workdir-dag.yaml"]);
    }
  }, 30_000);

  test("Draft run and Seal preflight a selected Input Slot path through a frozen output alias", () => {
    const { root, config, origin, first, build, recipe, frozen, hdd } = closureFreezeFixture();
    const draft = createScriptedDraft({
      ...recipe,
      inputs: { first: recipe.inputs.first, last: { pkg: build.pkgId, path: "linked/missing.txt" } },
    });
    const outAlias = path.join(build.storeDir, "out", "linked");
    fs.symlinkSync(frozen, outAlias, directoryLink);
    cli(hdd.options, config, "blob", "prune", "--budget", "0B");
    const firstOut = path.join(first.storeDir, "out", "first.txt");
    const firstBlob = blobPath(root, first.manifest);
    expect(fs.existsSync(firstOut)).toBe(false);
    expect(fs.existsSync(firstBlob)).toBe(false);

    for (const command of [["pkg", "draft", "run"], ["pkg", "seal"]]) {
      expectFreeze(config, { ...hdd.options, cwd: origin }, ...command, draft.draftId);
      expect(fs.existsSync(firstOut)).toBe(false);
      expect(fs.existsSync(firstBlob)).toBe(false);
      expect(fs.readdirSync(path.join(draft.draftDir, "out"))).toEqual([]);
      expect(fs.readdirSync(frozen)).toEqual(["workdir-dag.yaml"]);
    }
  }, 30_000);

  test("Closure Copy preflights later reused Source outputs before hydrating or installing a missing Source", () => {
    const { tmp, root, config, origin, first, last, build, frozen, hdd } = closureFreezeFixture();
    const target = setupCase(tmp, "target", "closure", config);
    cli(target, config, "case", "copy", last.pkgId, "--from-case", origin);
    cli(hdd.options, config, "blob", "prune", "--budget", "0B");
    const targetStore = path.join(target, "store");
    const linkedOut = path.join(targetStore, last.dirName, "out", "nested");
    fs.rmdirSync(linkedOut);
    fs.symlinkSync(frozen, linkedOut, directoryLink);
    const firstOut = path.join(first.storeDir, "out", "first.txt");
    const firstBlob = blobPath(root, first.manifest);
    expect(fs.existsSync(firstOut)).toBe(false);
    expect(fs.existsSync(firstBlob)).toBe(false);

    expectFreeze(config, { ...hdd.options, cwd: target }, "case", "copy", build.pkgId, "--from-case", origin);
    expect(fs.existsSync(firstOut)).toBe(false);
    expect(fs.existsSync(firstBlob)).toBe(false);
    expect(fs.readdirSync(targetStore)).toEqual([last.dirName]);
    expect(fs.readdirSync(frozen)).toEqual(["workdir-dag.yaml"]);
  }, 30_000);

  test("Closure Copy preflights the destination cache for later Sources in another Workdirs root", () => {
    const { tmp, root, config, origin, first, last, build, frozen, hdd } = closureFreezeFixture();
    const targetRoot = path.join(tmp, "other-workdirs");
    const targetConfig = writeTempConfig(tmp, { defaultRoot: targetRoot }, "target.config.json");
    const target = setupCase(tmp, "target", "closure", targetConfig);
    const frozenShard = path.dirname(blobPath(targetRoot, last.manifest));
    fs.mkdirSync(path.dirname(frozenShard), { recursive: true });
    fs.symlinkSync(frozen, frozenShard, directoryLink);
    cli(hdd.options, config, "blob", "prune", "--budget", "0B");
    const firstOut = path.join(first.storeDir, "out", "first.txt");
    expect(fs.existsSync(firstOut)).toBe(false);
    expect(fs.existsSync(blobPath(root, first.manifest))).toBe(false);

    // Use the online origin config: the early Source would otherwise hydrate from its verified mirror.
    expectFreeze(config, { ...hdd.options, cwd: target }, "case", "copy", build.pkgId, "--from-case", origin);
    expect(fs.existsSync(firstOut)).toBe(false);
    expect(fs.existsSync(blobPath(root, first.manifest))).toBe(false);
    expect(fs.existsSync(blobPath(targetRoot, first.manifest))).toBe(false);
    expect(fs.readdirSync(path.join(target, "store"))).toEqual([]);
    expect(fs.readdirSync(frozen)).toEqual(["workdir-dag.yaml"]);
  }, 30_000);

  test("Closure Copy reserves colliding planned Store names in lineage order", () => {
    const tmp = makeTempDir();
    const config = writeTempConfig(tmp, { defaultRoot: path.join(tmp, "workdirs") });
    const origin = setupCase(tmp, "origin", "colliding-sources", config);
    const target = setupCase(tmp, "target", "colliding-sources", config);

    // These two distinct Source identities for sample.txt share the short prefix ecc2e5f7.
    const raw = path.join(tmp, "sample.txt");
    fs.writeFileSync(raw, "61531");
    const first = ingestSource(origin, "sample", raw, config, tmp);
    fs.writeFileSync(raw, "115690");
    const second = ingestSource(origin, "sample", raw, config, tmp);
    const { seal: build } = buildAndSealScripted({
      caseDir: origin,
      slug: "combine",
      role: "build",
      inputs: { first: { pkg: first.pkgId }, second: { pkg: second.pkgId } },
      scriptBody: `
        import fs from "node:fs";
        import path from "node:path";
        const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
        fs.writeFileSync(path.join(ctx.out_dir, "result.txt"), "combined");
      `,
      configPath: config,
      cwd: tmp,
    });
    const copied = CaseCopyResultSchema.parse(cli(target, config, "case", "copy", build.pkgId, "--from-case", origin).data);
    expect(copied.packages.map(({ pkgId, dirName }) => [pkgId, dirName])).toEqual([
      [first.pkgId, "sample-ecc2e5f7"],
      [second.pkgId, "sample-ecc2e5f73b24"],
      [build.pkgId, build.dirName],
    ]);
    expect(fs.readFileSync(path.join(target, "store", "sample-ecc2e5f7", "out", "sample.txt"), "utf8")).toBe("61531");
    expect(fs.readFileSync(path.join(target, "store", "sample-ecc2e5f73b24", "out", "sample.txt"), "utf8")).toBe("115690");
  }, 30_000);

  test("lineage counts Build hops, uses the longest input path, and warns only above four at seal", () => {
    const tmp = makeTempDir();
    const config = writeTempConfig(tmp, { defaultRoot: path.join(tmp, "workdirs") });
    const cwd = setupCase(tmp, "depth", "chain", config);
    const raw = path.join(tmp, "raw.txt");
    fs.writeFileSync(raw, "payload");
    const src = ingestSource(cwd, "raw", raw, config, tmp);
    const recipe = {
      caseDir: cwd,
      role: "build" as const,
      scriptBody: `
        import fs from "node:fs";
        import path from "node:path";
        const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
        fs.writeFileSync(path.join(ctx.out_dir, "result.txt"), "output");
      `,
      configPath: config,
      cwd,
    };
    let prior = src.pkgId;
    for (let depth = 1; depth <= 5; depth++) {
      const result = buildAndSealScripted({
        ...recipe, slug: `build-${depth}`, inputs: { upstream: { pkg: prior }, raw: { pkg: src.pkgId } },
      });
      expect(result.seal.depth).toBe(depth);
      expect(result.advisories.some((message) => message.includes("Shallow Lineage"))).toBe(depth === 5);
      prior = result.seal.pkgId;
    }
    const verify = buildAndSealScripted({ ...recipe, slug: "qa", role: "verify", inputs: { target: { pkg: prior } } });
    expect(verify.seal.depth).toBe(5);
    expect(verify.advisories).toEqual([]);
    const trace = PackageTraceResultSchema.parse(cli(cwd, config, "pkg", "trace", verify.seal.pkgId).data);
    expect(trace.nodes.map((node) => node.depth).sort((a, b) => b - a)).toEqual([5, 5, 4, 3, 2, 1, 0]);
    expect(trace.nodes.filter((node) => node.pkgId === src.pkgId)).toHaveLength(1);
  }, 30_000);
});
