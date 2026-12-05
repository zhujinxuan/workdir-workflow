import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { DeliveryYamlSchema, SlotYamlSchema, TimelineEntrySchema } from "../src/schemas/delivery.ts";
import { parseTimelineMarkdown } from "../src/core/delivery.ts";
import { resolvePkgRef } from "../src/core/store.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli", "wpkg.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix = "wpkg-t07-"): string {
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
  fileName: string,
  content: string,
  configPath: string,
): { pkgId: string; dirName: string; storeDir: string } {
  const tmpSrcDir = makeTempDir("wpkg-t07-src-");
  const filePath = path.join(tmpSrcDir, fileName);
  fs.writeFileSync(filePath, content, "utf8");
  const res = runWpkg(
    ["pkg", "ingest", slug, "--from", filePath, "--case", caseDir, "--json", "--config", configPath],
    { cwd: caseDir },
  );
  if (res.exitCode !== 0) {
    throw new Error(`pkg ingest failed (${res.exitCode}): ${res.stdout}\n${res.stderr}`);
  }
  const data = parseEnvelope(res.stdout).data as {
    pkgId: string;
    dirName: string;
    storeDir: string;
  };
  return data;
}

function sealScriptedPackage(
  caseDir: string,
  options: {
    slug: string;
    role: "build" | "verify";
    inputs?: Record<string, { pkg: string; path?: string }>;
    scriptBody: string;
    title?: string;
  },
  configPath: string,
): { pkgId: string; dirName: string; storeDir: string } {
  const newArgs = [
    "pkg",
    "draft",
    "new",
    options.slug,
    "--role",
    options.role,
    "--mode",
    "scripted",
    "--case",
    caseDir,
    "--json",
    "--config",
    configPath,
  ];
  if (options.title !== undefined) {
    newArgs.push("--title", options.title);
  }
  const newRes = runWpkg(newArgs, { cwd: caseDir });
  if (newRes.exitCode !== 0) {
    throw new Error(`draft new failed (${newRes.exitCode}): ${newRes.stdout}\n${newRes.stderr}`);
  }
  const draftData = parseEnvelope(newRes.stdout).data as { draftId: string; draftDir: string };

  fs.writeFileSync(
    path.join(draftData.draftDir, "scripts", "run.ts"),
    options.scriptBody,
    "utf8",
  );
  const spec = {
    schema: "workdir-pkg-spec/v5",
    role: options.role,
    inputs: options.inputs ?? {},
    params: {},
    impl: {
      mode: "scripted",
      runtime: { kind: "system", name: "bun", version: "1.x" },
      entrypoint: ["bun", "scripts/run.ts"],
    },
  };
  fs.writeFileSync(path.join(draftData.draftDir, "spec.yaml"), YAML.stringify(spec), "utf8");

  const sealRes = runWpkg(
    ["pkg", "seal", draftData.draftId, "--case", caseDir, "--json", "--config", configPath],
    { cwd: caseDir },
  );
  if (sealRes.exitCode !== 0) {
    throw new Error(`pkg seal failed (${sealRes.exitCode}): ${sealRes.stdout}\n${sealRes.stderr}`);
  }
  const sealed = parseEnvelope(sealRes.stdout).data as {
    pkgId: string;
    dirName: string;
    storeDir: string;
  };
  return sealed;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("wpkg project Delivery Zone, Registry, Links, and Retitle", () => {
  test("deliver creates <=40-char folder, deliverable/ Link, and delivery.yaml; attach-verify appends verification/<name>/ and rejects wrong roles", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "ppu-run", configPath);

    const src = ingestSource(caseDir, "raw-wind", "wind.csv", "ws,freq\n5,0.2\n", configPath);
    const buildPkg = sealScriptedPackage(
      caseDir,
      {
        slug: "ppu-table",
        role: "build",
        inputs: { wind: { pkg: src.pkgId } },
        title: "PPU Output Table",
        scriptBody: `
import fs from "node:fs";
import path from "node:path";
const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
fs.writeFileSync(path.join(ctx.out_dir, "result.csv"), "a,b\\n1,2\\n", "utf8");
`,
      },
      configPath,
    );
    const verifyPkg = sealScriptedPackage(
      caseDir,
      {
        slug: "qa-plot",
        role: "verify",
        inputs: { target: { pkg: buildPkg.pkgId } },
        scriptBody: `
import fs from "node:fs";
import path from "node:path";
const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
fs.writeFileSync(path.join(ctx.out_dir, "index.html"), "<h1>OK</h1>", "utf8");
`,
      },
      configPath,
    );

    // 1. Slug causing YYYY-MM-DD-<slug> > 40 chars must fail with Exit 2
    const longSlugRes = runWpkg(
      [
        "project",
        "deliver",
        buildPkg.pkgId,
        "--slug",
        "this-slug-is-far-too-long-for-forty-chars",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(longSlugRes.exitCode).toBe(2);
    expect(parseEnvelope(longSlugRes.stdout).error?.code).toBe("INVALID_DELIVERY_SLUG");

    // 2. Delivering a Source or Verify package must fail with Exit 2
    const deliverSrcRes = runWpkg(
      [
        "project",
        "deliver",
        src.pkgId,
        "--slug",
        "bad-src",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(deliverSrcRes.exitCode).toBe(2);

    const deliverVerifyRes = runWpkg(
      [
        "project",
        "deliver",
        verifyPkg.pkgId,
        "--slug",
        "bad-ver",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(deliverVerifyRes.exitCode).toBe(2);

    // 3. Valid deliver (with short prefix!) creates delivery folder + deliverable/ link + delivery.yaml
    const pkg8 = buildPkg.pkgId.slice("sha256:".length, "sha256:".length + 8);
    const deliverRes = runWpkg(
      [
        "project",
        "deliver",
        pkg8,
        "--slug",
        "uh20338-r1",
        "--title",
        "20338产线初版",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(deliverRes.exitCode).toBe(0);
    const deliverEnv = parseEnvelope(deliverRes.stdout);
    expect(deliverEnv.ok).toBe(true);
    const deliverData = deliverEnv.data as {
      folderName: string;
      deliveryDir: string;
      deliverableLink: string;
      linkKind: "symlink" | "junction";
      delivery: unknown;
    };
    expect(deliverData.folderName).toMatch(/^\d{4}-\d{2}-\d{2}-uh20338-r1$/);
    expect(deliverData.folderName.length).toBeLessThanOrEqual(40);
    expect(fs.lstatSync(deliverData.deliverableLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(deliverData.deliverableLink, "result.csv"), "utf8")).toBe(
      "a,b\n1,2\n",
    );

    const parsedYaml = DeliveryYamlSchema.parse(
      YAML.parse(fs.readFileSync(path.join(deliverData.deliveryDir, "delivery.yaml"), "utf8")),
    );
    expect(parsedYaml.schema).toBe("workdir-delivery/v5");
    expect(parsedYaml.title).toBe("20338产线初版");
    expect(parsedYaml.build.pkg_id).toBe(buildPkg.pkgId);
    expect(parsedYaml.verifications).toEqual([]);
    expect(parsedYaml.dispatches).toEqual([]);

    // 4. attach-verify rejects non-verify role with Exit 2
    const badAttachRes = runWpkg(
      [
        "project",
        "deliver",
        "attach-verify",
        deliverData.folderName,
        buildPkg.pkgId,
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(badAttachRes.exitCode).toBe(2);

    // 5. attach-verify attaches Verify package under verification/<name>/
    const attachRes = runWpkg(
      [
        "project",
        "deliver",
        "attach-verify",
        deliverData.folderName,
        verifyPkg.pkgId,
        "--name",
        "qa-main",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(attachRes.exitCode).toBe(0);
    const verifyLink = path.join(deliverData.deliveryDir, "verification", "qa-main");
    expect(fs.lstatSync(verifyLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(verifyLink, "index.html"), "utf8")).toBe("<h1>OK</h1>");

    const updatedYaml = DeliveryYamlSchema.parse(
      YAML.parse(fs.readFileSync(path.join(deliverData.deliveryDir, "delivery.yaml"), "utf8")),
    );
    expect(updatedYaml.verifications).toHaveLength(1);
    expect(updatedYaml.verifications[0]?.name).toBe("qa-main");
    expect(updatedYaml.verifications[0]?.pkg_id).toBe(verifyPkg.pkgId);

    // 6. Duplicate verification name is rejected
    const dupAttachRes = runWpkg(
      [
        "project",
        "deliver",
        "attach-verify",
        deliverData.folderName,
        verifyPkg.pkgId,
        "--name",
        "qa-main",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(dupAttachRes.exitCode).toBe(3);
  });

  test("1-to-N dispatch appends d01/d02 and deliver pack exports dereferenced zip with exact bundle_sha256", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "pack-case", configPath);

    const buildPkg = sealScriptedPackage(
      caseDir,
      {
        slug: "bundle-build",
        role: "build",
        scriptBody: `
import fs from "node:fs";
import path from "node:path";
const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
fs.mkdirSync(path.join(ctx.out_dir, "nested"), { recursive: true });
fs.writeFileSync(path.join(ctx.out_dir, "summary.csv"), "k,v\\nx,42\\n", "utf8");
fs.writeFileSync(path.join(ctx.out_dir, "nested", "detail.txt"), "real-payload-bytes", "utf8");
`,
      },
      configPath,
    );
    const verifyPkg = sealScriptedPackage(
      caseDir,
      {
        slug: "bundle-verify",
        role: "verify",
        inputs: { target: { pkg: buildPkg.pkgId } },
        scriptBody: `
import fs from "node:fs";
import path from "node:path";
const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
fs.writeFileSync(path.join(ctx.out_dir, "qa.html"), "<html>verified</html>", "utf8");
`,
      },
      configPath,
    );

    const deliverRes = runWpkg(
      [
        "project",
        "deliver",
        buildPkg.pkgId,
        "--slug",
        "pack-demo",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(deliverRes.exitCode).toBe(0);
    const deliverData = parseEnvelope(deliverRes.stdout).data as {
      folderName: string;
      deliveryDir: string;
    };

    const attachRes = runWpkg(
      [
        "project",
        "deliver",
        "attach-verify",
        deliverData.folderName,
        verifyPkg.pkgId,
        "--name",
        "qa",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(attachRes.exitCode).toBe(0);

    // 1-to-N dispatch: d01 then d02
    const d1Res = runWpkg(
      [
        "project",
        "dispatch",
        deliverData.folderName,
        "--channel",
        "wechat",
        "--recipient",
        "张工",
        "--operator",
        "zhu_j",
        "--note",
        "初版交付",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(d1Res.exitCode).toBe(0);
    const d1Data = parseEnvelope(d1Res.stdout).data as { dispatch: { id: string } };
    expect(d1Data.dispatch.id).toBe("d01");

    const d2Res = runWpkg(
      [
        "project",
        "dispatch",
        deliverData.folderName,
        "--channel",
        "email",
        "--recipient",
        "李工",
        "--operator",
        "zhu_j",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(d2Res.exitCode).toBe(0);
    const d2Data = parseEnvelope(d2Res.stdout).data as { dispatch: { id: string } };
    expect(d2Data.dispatch.id).toBe("d02");

    // Pack default (deliverable/ only, attaching bundle metadata onto d01)
    const pkg8 = buildPkg.pkgId.slice("sha256:".length, "sha256:".length + 8);
    const packDefaultRes = runWpkg(
      [
        "project",
        "deliver",
        "pack",
        deliverData.folderName,
        "--dispatch-id",
        "d01",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(packDefaultRes.exitCode).toBe(0);
    const packDefault = parseEnvelope(packDefaultRes.stdout).data as {
      bundleFile: string;
      bundleAbsPath: string;
      bundleSha256: string;
      includedVerify: boolean;
      dispatchId?: string;
    };
    expect(packDefault.bundleFile).toBe(`outbound/${deliverData.folderName}-${pkg8}.zip`);
    expect(packDefault.includedVerify).toBe(false);
    expect(packDefault.dispatchId).toBe("d01");
    expect(fs.existsSync(packDefault.bundleAbsPath)).toBe(true);

    const actualDefaultSha = `sha256:${crypto
      .createHash("sha256")
      .update(fs.readFileSync(packDefault.bundleAbsPath))
      .digest("hex")}`;
    expect(packDefault.bundleSha256).toBe(actualDefaultSha);

    // Extract zip in isolated temp folder and check real dereferenced bytes and NO verification/
    const extractDefaultDir = makeTempDir("wpkg-t07-ext1-");
    const unzipDefault = Bun.spawnSync(
      ["7z", "x", packDefault.bundleAbsPath, `-o${extractDefaultDir}`, "-y"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(unzipDefault.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(extractDefaultDir, "deliverable", "summary.csv"), "utf8")).toBe(
      "k,v\nx,42\n",
    );
    expect(
      fs.readFileSync(path.join(extractDefaultDir, "deliverable", "nested", "detail.txt"), "utf8"),
    ).toBe("real-payload-bytes");
    expect(fs.lstatSync(path.join(extractDefaultDir, "deliverable")).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(extractDefaultDir, "verification"))).toBe(false);

    // Pack with --include-verify + inline dispatch flags -> creates d03 and +verify.zip
    const packVerifyRes = runWpkg(
      [
        "project",
        "deliver",
        "pack",
        deliverData.folderName,
        "--include-verify",
        "--channel",
        "portal",
        "--recipient",
        "业主审核",
        "--operator",
        "zhu_j",
        "--note",
        "含校核附件",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(packVerifyRes.exitCode).toBe(0);
    const packVerify = parseEnvelope(packVerifyRes.stdout).data as {
      bundleFile: string;
      bundleAbsPath: string;
      bundleSha256: string;
      includedVerify: boolean;
      dispatchId?: string;
    };
    expect(packVerify.bundleFile).toBe(`outbound/${deliverData.folderName}-${pkg8}+verify.zip`);
    expect(packVerify.includedVerify).toBe(true);
    expect(packVerify.dispatchId).toBe("d03");

    const actualVerifySha = `sha256:${crypto
      .createHash("sha256")
      .update(fs.readFileSync(packVerify.bundleAbsPath))
      .digest("hex")}`;
    expect(packVerify.bundleSha256).toBe(actualVerifySha);

    const extractVerifyDir = makeTempDir("wpkg-t07-ext2-");
    const unzipVerify = Bun.spawnSync(
      ["7z", "x", packVerify.bundleAbsPath, `-o${extractVerifyDir}`, "-y"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(unzipVerify.exitCode).toBe(0);
    expect(
      fs.readFileSync(path.join(extractVerifyDir, "verification", "qa", "qa.html"), "utf8"),
    ).toBe("<html>verified</html>");

    const finalYaml = DeliveryYamlSchema.parse(
      YAML.parse(fs.readFileSync(path.join(deliverData.deliveryDir, "delivery.yaml"), "utf8")),
    );
    expect(finalYaml.dispatches).toHaveLength(3);
    expect(finalYaml.dispatches[0]?.bundle_sha256).toBe(actualDefaultSha);
    expect(finalYaml.dispatches[0]?.included_verify).toBe(false);
    expect(finalYaml.dispatches[1]?.bundle_sha256).toBeUndefined();
    expect(finalYaml.dispatches[2]?.id).toBe("d03");
    expect(finalYaml.dispatches[2]?.bundle_sha256).toBe(actualVerifySha);
    expect(finalYaml.dispatches[2]?.included_verify).toBe(true);
  });

  test("WPKG_FORCE_JUNCTION fallback, project rename/move recovery via repair-links, and REAL_PATH_CONFLICT refusal", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "move-case", configPath);

    const buildPkg = sealScriptedPackage(
      caseDir,
      {
        slug: "move-build",
        role: "build",
        scriptBody: `
import fs from "node:fs";
import path from "node:path";
const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
fs.writeFileSync(path.join(ctx.out_dir, "report.txt"), "survivor-payload", "utf8");
`,
      },
      configPath,
    );

    // 1. Normal mode creates relative symlink
    const symDeliverRes = runWpkg(
      [
        "project",
        "deliver",
        buildPkg.pkgId,
        "--slug",
        "sym-deliv",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(symDeliverRes.exitCode).toBe(0);
    const symData = parseEnvelope(symDeliverRes.stdout).data as {
      folderName: string;
      linkKind: string;
      usedFallback: boolean;
      deliverableLink: string;
    };
    expect(symData.linkKind).toBe("symlink");
    expect(symData.usedFallback).toBe(false);
    expect(path.isAbsolute(fs.readlinkSync(symData.deliverableLink))).toBe(false);

    // 2. WPKG_FORCE_JUNCTION=1 creates absolute-target Junction
    const juncDeliverRes = runWpkg(
      [
        "project",
        "deliver",
        buildPkg.pkgId,
        "--slug",
        "junc-deliv",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp, env: { WPKG_FORCE_JUNCTION: "1" } },
    );
    expect(juncDeliverRes.exitCode).toBe(0);
    const juncData = parseEnvelope(juncDeliverRes.stdout).data as {
      folderName: string;
      linkKind: string;
      usedFallback: boolean;
      deliverableLink: string;
    };
    expect(juncData.linkKind).toBe("junction");
    expect(juncData.usedFallback).toBe(true);
    expect(path.isAbsolute(fs.readlinkSync(juncData.deliverableLink))).toBe(true);
    expect(
      fs.readFileSync(path.join(juncData.deliverableLink, "report.txt"), "utf8"),
    ).toBe("survivor-payload");

    // 3. Rename project directory kangping -> kangping-moved
    const oldProjectDir = path.join(workdirsRoot, "kangping");
    const movedProjectDir = path.join(workdirsRoot, "kangping-moved");
    fs.renameSync(oldProjectDir, movedProjectDir);

    const movedSymLink = path.join(
      movedProjectDir,
      "deliveries",
      symData.folderName,
      "deliverable",
    );
    const movedJuncLink = path.join(
      movedProjectDir,
      "deliveries",
      juncData.folderName,
      "deliverable",
    );

    // Relative symlink survives project move automatically
    expect(fs.existsSync(movedSymLink)).toBe(true);
    expect(fs.readFileSync(path.join(movedSymLink, "report.txt"), "utf8")).toBe(
      "survivor-payload",
    );
    // Junction pointing to old absolute path is now broken (lstat true, exists false)
    expect(fs.lstatSync(movedJuncLink).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(movedJuncLink)).toBe(false);

    // 4. repair-links restores the broken junction (and leaves healthy symlink unchanged)
    const repairRes = runWpkg(
      [
        "project",
        "repair-links",
        "--project",
        "kangping-moved",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(repairRes.exitCode).toBe(0);
    const repairData = parseEnvelope(repairRes.stdout).data as {
      checkedCount: number;
      repairedCount: number;
      createdCount: number;
      unchangedCount: number;
    };
    expect(repairData.checkedCount).toBe(2);
    expect(repairData.repairedCount).toBe(1);
    expect(repairData.unchangedCount).toBe(1);
    expect(fs.existsSync(movedJuncLink)).toBe(true);
    expect(fs.readFileSync(path.join(movedJuncLink, "report.txt"), "utf8")).toBe(
      "survivor-payload",
    );

    // 5. Real non-link directory occupying linkPath must trigger Exit 3 REAL_PATH_CONFLICT without data loss
    fs.rmdirSync(movedSymLink);
    fs.mkdirSync(movedSymLink, { recursive: true });
    const preciousFile = path.join(movedSymLink, "precious.txt");
    fs.writeFileSync(preciousFile, "do-not-delete", "utf8");

    const conflictRes = runWpkg(
      [
        "project",
        "repair-links",
        "--project",
        movedProjectDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(conflictRes.exitCode).toBe(3);
    expect(parseEnvelope(conflictRes.stdout).error?.code).toBe("REAL_PATH_CONFLICT");
    expect(fs.readFileSync(preciousFile, "utf8")).toBe("do-not-delete");

    // 6. Also verify pkg_id mismatch triggers Exit 3
    fs.rmSync(movedSymLink, { recursive: true, force: true });
    const symYamlPath = path.join(
      movedProjectDir,
      "deliveries",
      symData.folderName,
      "delivery.yaml",
    );
    const parsedSymYaml = DeliveryYamlSchema.parse(
      YAML.parse(fs.readFileSync(symYamlPath, "utf8")),
    );
    fs.writeFileSync(
      symYamlPath,
      YAML.stringify({
        ...parsedSymYaml,
        build: {
          ...parsedSymYaml.build,
          pkg_id: `sha256:${"0".repeat(64)}`,
        },
      }),
      "utf8",
    );
    const mismatchRes = runWpkg(
      [
        "project",
        "repair-links",
        "--project",
        "kangping-moved",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(mismatchRes.exitCode).toBe(3);
  });

  test("slot set/list updates slot.yaml with previous_pkg_id + out/ Link, rejects verify, and delivery:/current: sugar works", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseA = setupCase(tmp, "kangping", "slot-a", configPath);
    const caseB = setupCase(tmp, "kangping", "slot-b", configPath);

    const src = ingestSource(caseA, "official-dem", "dem.txt", "DEM_V1", configPath);
    const buildPkg = sealScriptedPackage(
      caseA,
      {
        slug: "baseline-calc",
        role: "build",
        inputs: { dem: { pkg: src.pkgId } },
        scriptBody: `
import fs from "node:fs";
import path from "node:path";
const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
fs.writeFileSync(path.join(ctx.out_dir, "base.csv"), "id,val\\n1,99\\n", "utf8");
`,
      },
      configPath,
    );
    const verifyPkg = sealScriptedPackage(
      caseA,
      {
        slug: "baseline-qa",
        role: "verify",
        inputs: { base: { pkg: buildPkg.pkgId } },
        scriptBody: `
import fs from "node:fs";
import path from "node:path";
const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
fs.writeFileSync(path.join(ctx.out_dir, "ok.txt"), "ok", "utf8");
`,
      },
      configPath,
    );

    // 1. slot set rejects verify package (Exit 2)
    const badSlotRes = runWpkg(
      [
        "project",
        "slot",
        "set",
        "main-baseline",
        verifyPkg.pkgId,
        "--note",
        "should fail",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(badSlotRes.exitCode).toBe(2);

    // 2. slot set with official Source package succeeds
    const slotSrcRes = runWpkg(
      [
        "project",
        "slot",
        "set",
        "main-baseline",
        src.pkgId,
        "--note",
        "Official DEM v1",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(slotSrcRes.exitCode).toBe(0);
    const slotSrcData = parseEnvelope(slotSrcRes.stdout).data as {
      slotDir: string;
      outLink: string;
      slotData: unknown;
    };
    const slotYaml1 = SlotYamlSchema.parse(slotSrcData.slotData);
    expect(slotYaml1.slot).toBe("main-baseline");
    expect(slotYaml1.pkg_id).toBe(src.pkgId);
    expect(slotYaml1.previous_pkg_id).toBeUndefined();
    expect(fs.lstatSync(slotSrcData.outLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(slotSrcData.outLink, "dem.txt"), "utf8")).toBe("DEM_V1");
    expect(fs.existsSync(path.join(workdirsRoot, "kangping", "registry", "assets"))).toBe(false);

    // 3. Deliver buildPkg and then update slot via delivery:<folder> sugar
    const deliverRes = runWpkg(
      [
        "project",
        "deliver",
        buildPkg.pkgId,
        "--slug",
        "base-r1",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(deliverRes.exitCode).toBe(0);
    const deliverFolder = (parseEnvelope(deliverRes.stdout).data as { folderName: string })
      .folderName;

    const slotBuildRes = runWpkg(
      [
        "project",
        "slot",
        "set",
        "main-baseline",
        `delivery:${deliverFolder}`,
        "--note",
        "Promoted baseline build",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(slotBuildRes.exitCode).toBe(0);
    const slotYaml2 = SlotYamlSchema.parse(
      YAML.parse(fs.readFileSync(path.join(slotSrcData.slotDir, "slot.yaml"), "utf8")),
    );
    expect(slotYaml2.pkg_id).toBe(buildPkg.pkgId);
    expect(slotYaml2.previous_pkg_id).toBe(src.pkgId);
    expect(fs.readFileSync(path.join(slotSrcData.outLink, "base.csv"), "utf8")).toBe(
      "id,val\n1,99\n",
    );

    // 4. slot list returns main-baseline cleanly
    const listRes = runWpkg(
      ["project", "slot", "list", "--project", "kangping", "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(listRes.exitCode).toBe(0);
    const listData = parseEnvelope(listRes.stdout).data as {
      slots: Array<{ slot: string; linkHealthy: boolean; slotData: { pkg_id: string } }>;
    };
    expect(listData.slots).toHaveLength(1);
    expect(listData.slots[0]?.slot).toBe("main-baseline");
    expect(listData.slots[0]?.linkHealthy).toBe(true);
    expect(listData.slots[0]?.slotData.pkg_id).toBe(buildPkg.pkgId);

    // 5. current:<slot> sugar works in deliver and resolvePkgRef across Cases
    const redeliverRes = runWpkg(
      [
        "project",
        "deliver",
        "current:main-baseline",
        "--slug",
        "from-slot",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(redeliverRes.exitCode).toBe(0);
    const redeliverData = parseEnvelope(redeliverRes.stdout).data as {
      delivery: { build: { pkg_id: string } };
    };
    expect(redeliverData.delivery.build.pkg_id).toBe(buildPkg.pkgId);

    const resolvedFromCaseB = resolvePkgRef(caseB, `delivery:${deliverFolder}`);
    expect(resolvedFromCaseB.pkgId).toBe(buildPkg.pkgId);
    const resolvedSlotFromCaseB = resolvePkgRef(caseB, "current:main-baseline");
    expect(resolvedSlotFromCaseB.pkgId).toBe(buildPkg.pkgId);

    // 6. Retired registry/assets reference is refused with Exit 2
    const assetsRes = runWpkg(
      [
        "project",
        "slot",
        "set",
        "assets",
        src.pkgId,
        "--note",
        "retired",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(assetsRes.exitCode).toBe(2);
  });

  test("retitle syncs README.md H1 across all Case copies of pkg_id and updates delivery.yaml title", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseA = setupCase(tmp, "kangping", "case-a", configPath);
    const caseB = setupCase(tmp, "kangping", "case-b", configPath);

    // Produce identical pkg_id in both Case A and Case B
    const srcA = ingestSource(caseA, "shared-csv", "data.csv", "x\n1\n", configPath);
    const srcB = ingestSource(caseB, "shared-csv", "data.csv", "x\n1\n", configPath);
    expect(srcA.pkgId).toBe(srcB.pkgId);

    // Give Case A copy an existing README.md with H1 + body; leave Case B copy without README.md
    fs.writeFileSync(
      path.join(srcA.storeDir, "README.md"),
      "# Old Title\n\nBody notes preserved.\n",
      "utf8",
    );
    expect(fs.existsSync(path.join(srcB.storeDir, "README.md"))).toBe(false);

    // Retitle package across project via short prefix
    const short8 = srcA.pkgId.slice("sha256:".length, "sha256:".length + 8);
    const retitlePkgRes = runWpkg(
      [
        "project",
        "retitle",
        short8,
        "康平官方风资源 V2",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(retitlePkgRes.exitCode).toBe(0);
    const retitlePkgData = parseEnvelope(retitlePkgRes.stdout).data as {
      targetKind: string;
      pkgId: string;
      updatedPaths: string[];
    };
    expect(retitlePkgData.targetKind).toBe("package");
    expect(retitlePkgData.pkgId).toBe(srcA.pkgId);
    expect(retitlePkgData.updatedPaths).toHaveLength(2);

    expect(fs.readFileSync(path.join(srcA.storeDir, "README.md"), "utf8")).toBe(
      "# 康平官方风资源 V2\n\nBody notes preserved.\n",
    );
    expect(fs.readFileSync(path.join(srcB.storeDir, "README.md"), "utf8")).toBe(
      "# 康平官方风资源 V2\n",
    );

    // Build + deliver + retitle delivery:<folder>
    const buildPkg = sealScriptedPackage(
      caseA,
      {
        slug: "retitle-build",
        role: "build",
        inputs: { raw: { pkg: srcA.pkgId } },
        scriptBody: `
import fs from "node:fs";
import path from "node:path";
const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT!, "utf8"));
fs.writeFileSync(path.join(ctx.out_dir, "out.txt"), "ok", "utf8");
`,
      },
      configPath,
    );
    const deliverRes = runWpkg(
      [
        "project",
        "deliver",
        buildPkg.pkgId,
        "--slug",
        "rev-one",
        "--title",
        "Initial Delivery Title",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(deliverRes.exitCode).toBe(0);
    const deliverData = parseEnvelope(deliverRes.stdout).data as {
      folderName: string;
      deliveryDir: string;
      deliverableLink: string;
    };

    const retitleDelivRes = runWpkg(
      [
        "project",
        "retitle",
        `delivery:${deliverData.folderName}`,
        "Updated Delivery Title",
        "--project",
        "kangping",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(retitleDelivRes.exitCode).toBe(0);
    const updatedYaml = DeliveryYamlSchema.parse(
      YAML.parse(fs.readFileSync(path.join(deliverData.deliveryDir, "delivery.yaml"), "utf8")),
    );
    expect(updatedYaml.title).toBe("Updated Delivery Title");
    expect(updatedYaml.build.pkg_id).toBe(buildPkg.pkgId);
    expect(fs.lstatSync(deliverData.deliverableLink).isSymbolicLink()).toBe(true);
  });

  test("parseTimelineMarkdown parses YYYY-MM-DD and YYYY-MM headings and extracts delivery cross-links", () => {
    const md = `\uFEFF# Project Timeline

Intro paragraph ignored.

## 2026-11-24 — 20338产线初版交付
First milestone body.
See [delivery bundle](../deliveries/2026-11-24-uh20338-r1/deliverable) and [delivery:2026-11-24-uh20338-r1] plus [alt](../deliveries/2026-11-25-alt).

### Sub-note
Details under milestone.

## 2026-12 | 发改委收口调整
- Updated boundary
- Ref [delivery:2026-12-01-final]
`;

    const entries = parseTimelineMarkdown(md);
    expect(entries).toHaveLength(2);
    for (const e of entries) {
      TimelineEntrySchema.parse(e);
    }
    expect(entries[0]?.headingDate).toBe("2026-11-24");
    expect(entries[0]?.title).toBe("20338产线初版交付");
    expect(entries[0]?.lineNumber).toBe(5);
    expect(entries[0]?.deliveryRefs).toEqual([
      "2026-11-24-uh20338-r1",
      "2026-11-25-alt",
    ]);
    expect(entries[0]?.bodyMarkdown).toContain("### Sub-note");

    expect(entries[1]?.headingDate).toBe("2026-12");
    expect(entries[1]?.title).toBe("发改委收口调整");
    expect(entries[1]?.lineNumber).toBe(12);
    expect(entries[1]?.deliveryRefs).toEqual(["2026-12-01-final"]);
  });
});
