import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { PackageManifestSchema, parseSpecYaml } from "../src/schemas/package.ts";
import { WpkgError } from "../src/core/exit.ts";
import { jcsStringify } from "../src/core/jcs.ts";
import { computePackageHashesAndId, hashDirectoryTree } from "../src/core/hash.ts";
import { resolvePkgRef } from "../src/core/store.ts";
import { createRemovableMirrorFixture } from "./fixtures/removable-mirror.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli", "wpkg.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix = "wpkg-t02-"): string {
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
  options: { cwd?: string; env?: Record<string, string | undefined>; preload?: string } = {},
) {
  const bunArgs = options.preload === undefined ? [] : ["--preload", options.preload];
  const proc = Bun.spawnSync(["bun", ...bunArgs, CLI_ENTRY, ...args], {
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

function setupCase(rootDir: string, project: string, slug: string, configPath: string): string {
  const res = runWpkg(
    ["case", "new", slug, "--project", project, "--json", "--config", configPath],
    { cwd: rootDir },
  );
  if (res.exitCode !== 0) {
    throw new Error(`case new failed (${res.exitCode}): ${res.stdout}\n${res.stderr}`);
  }
  const env = CliEnvelopeSchema.parse(JSON.parse(res.stdout));
  return CaseNewResultSchema.parse(env.data).caseDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("wpkg pkg ingest and Source Blob Cache", () => {
  test("single-file ingest creates immutable Source package, hardlinks read-only blob, leaves source untouched, and rejects --move", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "wind-data", configPath);

    const externalDir = path.join(tmp, "downloads");
    fs.mkdirSync(externalDir, { recursive: true });
    const sourceFile = path.join(externalDir, "metmast-2026.csv");
    const rawContent = "ts,speed\n2026-01-01T00:00:00Z,7.4\n";
    fs.writeFileSync(sourceFile, rawContent, "utf8");
    const sourceStatBefore = fs.statSync(sourceFile);

    // Rejects --move (exit 2)
    const moveRes = runWpkg(
      [
        "pkg",
        "ingest",
        "met-csv",
        "--from",
        sourceFile,
        "--case",
        caseDir,
        "--move",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(moveRes.exitCode).toBe(2);
    expect(fs.existsSync(sourceFile)).toBe(true);

    // Valid single-file ingest
    const res = runWpkg(
      [
        "pkg",
        "ingest",
        "met-csv",
        "--from",
        sourceFile,
        "--case",
        caseDir,
        "--title",
        "Metmast 2026 CSV",
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(res.exitCode).toBe(0);
    const envelope = CliEnvelopeSchema.parse(JSON.parse(res.stdout));
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe("pkg ingest");

    const data = IngestResultSchema.parse(envelope.data);
    expect(data.status).toBe("ingested");
    expect(data.pkgId).toMatch(/^sha256:[0-9a-f]{64}$/);
    const short8 = data.pkgId.slice("sha256:".length, "sha256:".length + 8);
    expect(data.dirName).toBe(`met-csv-${short8}`);
    expect(data.storeDir).toBe(path.join(caseDir, "store", `met-csv-${short8}`));

    // Files inside store package
    expect(fs.existsSync(path.join(data.storeDir, "spec.yaml"))).toBe(true);
    expect(fs.existsSync(path.join(data.storeDir, "manifest.json"))).toBe(true);
    expect(fs.readFileSync(path.join(data.storeDir, "README.md"), "utf8")).toBe("# Metmast 2026 CSV\n");
    const outFile = path.join(data.storeDir, "out", "metmast-2026.csv");
    expect(fs.existsSync(outFile)).toBe(true);
    expect(fs.readFileSync(outFile, "utf8")).toBe(rawContent);

    // Blob cache path & hardlink parity
    expect(data.manifest.outputs).toHaveLength(1);
    const outEntry = data.manifest.outputs[0]!;
    expect(outEntry.path).toBe("metmast-2026.csv");
    const hex = outEntry.sha256.slice("sha256:".length);
    const blobPath = path.join(workdirsRoot, ".wpkg-blobs", "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
    expect(fs.existsSync(blobPath)).toBe(true);

    const outStat = fs.statSync(outFile);
    const blobStat = fs.statSync(blobPath);
    expect(outStat.ino).toBe(blobStat.ino);
    expect(outStat.nlink).toBeGreaterThanOrEqual(2);
    expect(outStat.mode & 0o222).toBe(0);
    expect(blobStat.mode & 0o222).toBe(0);
    expect(() => fs.writeFileSync(outFile, "tamper")).toThrow();
    expect(() => fs.writeFileSync(blobPath, "tamper")).toThrow();

    // Original source file untouched (not hardlinked to blob, content & mtime intact)
    const sourceStatAfter = fs.statSync(sourceFile);
    expect(fs.readFileSync(sourceFile, "utf8")).toBe(rawContent);
    expect(sourceStatAfter.ino).toBe(sourceStatBefore.ino);
    expect(sourceStatAfter.ino).not.toBe(blobStat.ino);
    expect(sourceStatAfter.nlink).toBe(1);
  });

  test("ingest refuses a late Source change without publishing and succeeds when retried on stable inputs", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "kangping", "source-drift", configPath);
    const sourceDir = path.join(tmp, "source");
    fs.mkdirSync(sourceDir);
    const first = path.join(sourceDir, "a.txt");
    const source = path.join(sourceDir, "z.txt");
    const preload = path.join(tmp, "source-writer.mjs");
    const initial = "original bytes\n";
    const replacement = "modified bytes\n";
    fs.writeFileSync(first, "stable bytes\n");
    fs.writeFileSync(source, initial);
    fs.writeFileSync(preload, `
      import fs from "node:fs";
      const copy = fs.copyFileSync;
      fs.copyFileSync = (from, ...args) => {
        if (from === ${JSON.stringify(source)}) fs.writeFileSync(from, ${JSON.stringify(replacement)});
        return copy(from, ...args);
      };
    `);

    const args = ["pkg", "ingest", "changing", "--from", sourceDir, "--case", caseDir, "--json", "--config", configPath];
    const result = runWpkg(args, { cwd: tmp, preload });
    expect(result.exitCode).toBe(3);
    const error = CliEnvelopeSchema.parse(JSON.parse(result.stdout)).error;
    expect(error).toMatchObject({ code: "SOURCE_CHANGED", details: { fromPath: source } });
    expect(error?.message).toContain(source);
    expect(error?.message).toMatch(/retry/i);
    const cache = path.join(workdirsRoot, ".wpkg-blobs");
    expect(fs.existsSync(cache)).toBe(false);
    expect(fs.readdirSync(path.join(caseDir, "store"))).toEqual([]);
    expect(fs.readFileSync(first, "utf8")).toBe("stable bytes\n");
    expect(fs.readFileSync(source, "utf8")).toBe(replacement);

    const retry = runWpkg(args, { cwd: tmp });
    expect(retry.exitCode).toBe(0);
    const data = IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(retry.stdout)).data);
    const stored = fs.readFileSync(path.join(data.storeDir, "out", "z.txt"));
    const hex = createHash("sha256").update(replacement).digest("hex");
    const staleHex = createHash("sha256").update(initial).digest("hex");
    const expected = { path: "z.txt", sha256: `sha256:${hex}`, size: Buffer.byteLength(replacement) };
    expect(stored.toString("utf8")).toBe(replacement);
    expect(data.manifest.outputs).toContainEqual(expected);
    expect(data.manifest.identity.source_tree).toEqual(data.manifest.outputs);
    expect(fs.readFileSync(path.join(cache, "sha256", hex.slice(0, 2), hex.slice(2, 4), hex))).toEqual(stored);
    expect(fs.existsSync(path.join(cache, "sha256", staleHex.slice(0, 2), staleHex.slice(2, 4), staleHex))).toBe(false);
  });

  test.each(["cache", "mirror"])("ingest preflights local addresses only when a later %s destination is frozen", (target) => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const cache = path.join(workdirsRoot, ".wpkg-blobs");
    const hdd = createRemovableMirrorFixture(tmp);
    const mirror = hdd.mountRoot;
    const config = writeTempConfig(tmp, { defaultRoot: workdirsRoot, mirrors: hdd.mirrors });
    const caseDir = setupCase(tmp, "kangping", "preflight", config);
    const source = path.join(tmp, "source");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "a.txt"), "first Source entry");
    fs.writeFileSync(path.join(source, "z.txt"), "last Source entry");

    const frozen = path.join(tmp, "frozen");
    fs.mkdirSync(frozen);
    fs.writeFileSync(path.join(frozen, "workdir-dag.yaml"), "format: 4\n");
    const lastHex = createHash("sha256").update("last Source entry").digest("hex");
    const shard = path.join(target === "cache" ? cache : mirror, "sha256", lastHex.slice(0, 2));
    fs.mkdirSync(path.dirname(shard), { recursive: true });
    fs.symlinkSync(frozen, shard, process.platform === "win32" ? "junction" : "dir");

    const scratch = path.join(tmp, "os-temp");
    fs.mkdirSync(scratch);
    const preload = path.join(tmp, "guard-os-temp.mjs");
    fs.writeFileSync(preload, `
      import ${JSON.stringify(`./${path.basename(hdd.options.preload)}`)};
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      const scratch = ${JSON.stringify(fs.realpathSync(scratch))};
      if (path.relative(os.tmpdir(), scratch) !== "") throw new Error("Temporary root override did not reach ingest");
      const mkdtemp = fs.mkdtempSync;
      fs.mkdtempSync = (prefix, ...args) => {
        if (path.dirname(String(prefix)) === scratch) {
          throw new Error("Attempted to create OS scratch before ingest preflight");
        }
        return mkdtemp(prefix, ...args);
      };
    `);

    const result = runWpkg(
      ["pkg", "ingest", "blocked", "--from", source, "--case", caseDir, "--json", "--config", config],
      target === "cache" ? { ...hdd.options, preload, env: { ...hdd.options.env, TEMP: scratch, TMP: scratch, TMPDIR: scratch } } : hdd.options,
    );
    const envelope = CliEnvelopeSchema.parse(JSON.parse(result.stdout));
    if (target === "cache") {
      expect(result.exitCode).toBe(2);
      expect(envelope.error?.code).toBe("FROZEN_V1_V4_WORKTREE");
      expect(fs.readdirSync(scratch)).toEqual([]);
      expect(fs.readdirSync(path.join(caseDir, "store"))).toEqual([]);
      expect(fs.existsSync(path.join(mirror, "sha256"))).toBe(false);
    } else {
      expect(result.exitCode).toBe(0);
      const data = IngestResultSchema.parse(envelope.data);
      expect(fs.readFileSync(path.join(data.storeDir, "out", "z.txt"), "utf8")).toBe("last Source entry");
      const push = runWpkg(["blob", "push", caseDir, "--json", "--config", config], hdd.options);
      expect(push.exitCode).toBe(2);
      expect(CliEnvelopeSchema.parse(JSON.parse(push.stdout)).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
    }
    expect(fs.readdirSync(path.dirname(shard))).toEqual([path.basename(shard)]);
    expect(fs.readdirSync(frozen)).toEqual(["workdir-dag.yaml"]);
  });

  test("directory ingest preserves relative POSIX paths, auto-detects Case from cwd, refuses empty/missing source, and blocks frozen v1-v4 --from/--case", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const caseDir = setupCase(tmp, "dingyuan", "hourly-raw", configPath);

    // Nested directory source
    const srcTree = path.join(tmp, "raw-bundle");
    fs.mkdirSync(path.join(srcTree, "nested", "deeper"), { recursive: true });
    fs.writeFileSync(path.join(srcTree, "root.txt"), "root-data", "utf8");
    fs.writeFileSync(path.join(srcTree, "nested", "a.csv"), "a,1\n", "utf8");
    fs.writeFileSync(path.join(srcTree, "nested", "deeper", "b.csv"), "b,2\n", "utf8");

    // Run from inside caseDir without --case (human mode)
    const dirRes = runWpkg(
      ["pkg", "ingest", "turbine-raw", "--from", srcTree, "--config", configPath],
      { cwd: caseDir },
    );
    expect(dirRes.exitCode).toBe(0);
    expect(dirRes.stdout).toContain("Ingested Source package turbine-raw-");

    const storeEntries = fs.readdirSync(path.join(caseDir, "store"));
    expect(storeEntries).toHaveLength(1);
    const pkgDir = path.join(caseDir, "store", storeEntries[0]!);
    const manifest = PackageManifestSchema.parse(
      JSON.parse(fs.readFileSync(path.join(pkgDir, "manifest.json"), "utf8")),
    );
    expect(manifest.outputs.map((o) => o.path)).toEqual([
      "nested/a.csv",
      "nested/deeper/b.csv",
      "root.txt",
    ]);
    expect(fs.readFileSync(path.join(pkgDir, "out", "nested", "a.csv"), "utf8")).toBe("a,1\n");
    expect(fs.readFileSync(path.join(pkgDir, "out", "nested", "deeper", "b.csv"), "utf8")).toBe("b,2\n");
    expect(fs.readFileSync(path.join(pkgDir, "out", "root.txt"), "utf8")).toBe("root-data");
    // No leftover .staging-* dirs
    expect(storeEntries.some((name) => name.startsWith(".staging-"))).toBe(false);

    // Empty directory refused (exit 2)
    const emptyDir = path.join(tmp, "empty-dir");
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyRes = runWpkg(
      ["pkg", "ingest", "empty-src", "--from", emptyDir, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(emptyRes.exitCode).toBe(2);
    const emptyEnv = CliEnvelopeSchema.parse(JSON.parse(emptyRes.stdout));
    expect(emptyEnv.error?.code).toBe("EMPTY_SOURCE_DIR");

    // Missing --from path refused (exit 3)
    const missingRes = runWpkg(
      [
        "pkg",
        "ingest",
        "missing-src",
        "--from",
        path.join(tmp, "does-not-exist.csv"),
        "--case",
        caseDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(missingRes.exitCode).toBe(3);
    const missingEnv = CliEnvelopeSchema.parse(JSON.parse(missingRes.stdout));
    expect(missingEnv.error?.code).toBe("SOURCE_NOT_FOUND");

    // Frozen v1-v4 check on --from and --case
    const frozenDir = path.join(tmp, "legacy-v4");
    fs.mkdirSync(path.join(frozenDir, "step-00"), { recursive: true });
    fs.writeFileSync(path.join(frozenDir, "workdir-dag.yaml"), "format: 4\n", "utf8");
    fs.writeFileSync(path.join(frozenDir, "step-00", "raw.txt"), "legacy", "utf8");

    const frozenFromRes = runWpkg(
      [
        "pkg",
        "ingest",
        "from-v4",
        "--from",
        path.join(frozenDir, "step-00", "raw.txt"),
        "--case",
        caseDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(frozenFromRes.exitCode).toBe(2);
    expect(CliEnvelopeSchema.parse(JSON.parse(frozenFromRes.stdout)).error?.code).toBe(
      "FROZEN_V1_V4_WORKTREE",
    );

    const frozenCaseRes = runWpkg(
      [
        "pkg",
        "ingest",
        "into-v4",
        "--from",
        path.join(srcTree, "root.txt"),
        "--case",
        frozenDir,
        "--json",
        "--config",
        configPath,
      ],
      { cwd: tmp },
    );
    expect(frozenCaseRes.exitCode).toBe(2);
    expect(CliEnvelopeSchema.parse(JSON.parse(frozenCaseRes.stdout)).error?.code).toBe(
      "FROZEN_V1_V4_WORKTREE",
    );
  });

  test("repeated ingests deduplicate blobs across Cases via hardlinks and are idempotent within the same Case", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });

    const caseA = setupCase(tmp, "kangping", "case-a", configPath);
    const caseB = setupCase(tmp, "dingyuan", "case-b", configPath);

    const copy1 = path.join(tmp, "copy1", "turbine.wtg");
    const copy2 = path.join(tmp, "copy2", "turbine.wtg");
    fs.mkdirSync(path.dirname(copy1), { recursive: true });
    fs.mkdirSync(path.dirname(copy2), { recursive: true });
    const bytes = "WTG_POWER_CURVE_V1\n3.5,120\n10.0,6250\n";
    fs.writeFileSync(copy1, bytes, "utf8");
    fs.writeFileSync(copy2, bytes, "utf8");
    // Touch copy2 mtime to differ from copy1
    fs.utimesSync(copy2, new Date("2025-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"));

    const resA = runWpkg(
      ["pkg", "ingest", "wtg-curve", "--from", copy1, "--case", caseA, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(resA.exitCode).toBe(0);
    const dataA = IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(resA.stdout)).data);
    expect(dataA.status).toBe("ingested");
    expect(dataA.newBlobCount).toBe(1);

    // Re-ingest identical bytes (from a different host path & mtime) into the SAME Case -> idempotent hit
    const resA2 = runWpkg(
      ["pkg", "ingest", "other-slug", "--from", copy2, "--case", caseA, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(resA2.exitCode).toBe(0);
    const dataA2 = IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(resA2.stdout)).data);
    expect(dataA2.status).toBe("reused");
    expect(dataA2.pkgId).toBe(dataA.pkgId);
    expect(dataA2.storeDir).toBe(dataA.storeDir);
    expect(dataA2.newBlobCount).toBe(0);
    expect(fs.readdirSync(path.join(caseA, "store"))).toHaveLength(1);

    // Ingest into Case B (different Project) -> identical pkg_id, shares single blob inode (zero extra blobs)
    const resB = runWpkg(
      ["pkg", "ingest", "wtg-curve", "--from", copy2, "--case", caseB, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(resB.exitCode).toBe(0);
    const dataB = IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(resB.stdout)).data);
    expect(dataB.status).toBe("ingested");
    expect(dataB.pkgId).toBe(dataA.pkgId);
    expect(dataB.newBlobCount).toBe(0);

    const outA = path.join(dataA.storeDir, "out", "turbine.wtg");
    const outB = path.join(dataB.storeDir, "out", "turbine.wtg");
    const hex = dataB.manifest.outputs[0]!.sha256.slice("sha256:".length);
    const blobPath = path.join(workdirsRoot, ".wpkg-blobs", "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);

    const statA = fs.statSync(outA);
    const statB = fs.statSync(outB);
    const statBlob = fs.statSync(blobPath);
    expect(statA.ino).toBe(statBlob.ino);
    expect(statB.ino).toBe(statBlob.ino);
    expect(statBlob.nlink).toBeGreaterThanOrEqual(3);

    // Verify only 1 blob file exists under .wpkg-blobs/sha256
    const blobFiles: string[] = [];
    const walkBlobs = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walkBlobs(p);
        else blobFiles.push(p);
      }
    };
    walkBlobs(path.join(workdirsRoot, ".wpkg-blobs", "sha256"));
    expect(blobFiles).toEqual([blobPath]);
  });

  test("short8 collision auto-extends to short12 and resolvePkgRef resolves unique prefixes cleanly", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    const configPath = writeTempConfig(tmp, { defaultRoot: workdirsRoot });
    const case1 = setupCase(tmp, "kangping", "probe", configPath);
    const case2 = setupCase(tmp, "kangping", "collision", configPath);

    const srcFile = path.join(tmp, "sample.txt");
    fs.writeFileSync(srcFile, "collision-test-payload", "utf8");

    // Probe real pkg_id in case1
    const probeRes = runWpkg(
      ["pkg", "ingest", "sample", "--from", srcFile, "--case", case1, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(probeRes.exitCode).toBe(0);
    const probeData = IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(probeRes.stdout)).data);
    const realHex = probeData.pkgId.slice("sha256:".length);
    const short8 = realHex.slice(0, 8);
    const short12 = realHex.slice(0, 12);

    // Plant synthetic colliding package in case2/store/ with identical short8 but different tail
    const flipChar = realHex[8] === "f" ? "0" : "f";
    const fakeHex = `${short8}${flipChar}${"a".repeat(55)}`;
    const fakePkgId = `sha256:${fakeHex}`;
    const fakeDir = path.join(case2, "store", `sample-${short8}`);
    fs.mkdirSync(fakeDir, { recursive: true });
    const fakeManifest = PackageManifestSchema.parse({
      ...probeData.manifest,
      pkg_id: fakePkgId,
    });
    fs.writeFileSync(path.join(fakeDir, "manifest.json"), JSON.stringify(fakeManifest, null, 2), "utf8");

    // Ingest real payload into case2 -> auto-extends directory name to <slug>-<short12>
    const ingestRes = runWpkg(
      ["pkg", "ingest", "sample", "--from", srcFile, "--case", case2, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(ingestRes.exitCode).toBe(0);
    const ingestData = IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(ingestRes.stdout)).data);
    expect(ingestData.dirName).toBe(`sample-${short12}`);
    expect(fs.existsSync(path.join(case2, "store", `sample-${short12}`, "manifest.json"))).toBe(true);

    // resolvePkgRef tests:
    // 1. Ambiguous 8-hex prefix -> Exit 2
    expect(() => resolvePkgRef(case2, short8)).toThrow();
    try {
      resolvePkgRef(case2, short8);
    } catch (err) {
      if (!(err instanceof WpkgError)) throw err;
      expect(err.exitCode).toBe(2);
      expect(err.code).toBe("AMBIGUOUS_PKG_REF");
    }

    // 2. Unique 12-hex prefix -> resolves real package
    const resolvedBy12 = resolvePkgRef(case2, short12);
    expect(resolvedBy12.pkgId).toBe(probeData.pkgId);
    expect(resolvedBy12.dirName).toBe(`sample-${short12}`);

    // 3. Full sha256: pkg_id and exact dirName resolve cleanly
    expect(resolvePkgRef(case2, probeData.pkgId).dirName).toBe(`sample-${short12}`);
    expect(resolvePkgRef(case2, `sample-${short12}`).pkgId).toBe(probeData.pkgId);

    // 4. Too-short prefix (< 4 hex chars) -> Exit 2
    try {
      resolvePkgRef(case2, realHex.slice(0, 3));
      expect.unreachable();
    } catch (err) {
      if (!(err instanceof WpkgError)) throw err;
      expect(err.exitCode).toBe(2);
      expect(err.code).toBe("INVALID_PKG_REF");
    }

    // 5. Missing package -> Exit 3
    try {
      resolvePkgRef(case2, "deadbeefcafe");
      expect.unreachable();
    } catch (err) {
      if (!(err instanceof WpkgError)) throw err;
      expect(err.exitCode).toBe(3);
      expect(err.code).toBe("PKG_NOT_FOUND");
    }
  });
});

describe("RFC 8785 JCS, spec.yaml JSON-subset validation, and tree hashing", () => {
  test("YAML comments and key ordering do not change pkg_id; non-JSON YAML types are rejected", () => {
    const yamlA = `
# Leading comment
schema: workdir-pkg-spec/v5
role: build
inputs:
  wind:
    pkg: sha256:${"1".repeat(64)}
    path: metmast.csv
params:
  alpha: 0.14
  nested:
    z: true
    a: null
    m: [3, 2, 1]
impl:
  mode: hosted
  runtime:
    kind: uv
    repo_id: jz-toolshed
  commands:
    - ["ppu-pipeline", "calculate"]
`;

    const yamlB = `
impl:
  commands:
    - ["ppu-pipeline", "calculate"] # inline comment
  runtime:
    repo_id: jz-toolshed
    kind: uv
  mode: hosted
params:
  nested:
    a: null
    m: [3, 2, 1]
    z: true
  alpha: 0.14
inputs:
  wind:
    path: metmast.csv
    pkg: sha256:${"1".repeat(64)}
role: build
schema: workdir-pkg-spec/v5
`;

    const specA = parseSpecYaml(yamlA);
    const specB = parseSpecYaml(yamlB);

    const buildIdentity = (spec: ReturnType<typeof parseSpecYaml>) => ({
      schema: spec.schema,
      role: spec.role,
      inputs: spec.inputs,
      params: spec.params,
      config_tree: [],
      impl: {
        mode: "hosted" as const,
        runtime: {
          kind: "uv" as const,
          repo_id: "jz-toolshed",
          git_commit: "a".repeat(40),
          uv_lock_sha256: `sha256:${"2".repeat(64)}`,
        },
        ...(spec.impl.mode === "hosted" && spec.impl.commands ? { commands: spec.impl.commands } : {}),
      },
    });

    const idA = computePackageHashesAndId(buildIdentity(specA));
    const idB = computePackageHashesAndId(buildIdentity(specB));
    expect(idA.pkg_id).toBe(idB.pkg_id);
    expect(idA.hashes).toEqual(idB.hashes);

    // Non-JSON YAML constructs must be rejected
    const badSpecs = [
      // NaN
      `schema: workdir-pkg-spec/v5\nrole: build\ninputs: {}\nparams:\n  x: .nan\nimpl:\n  mode: hosted\n  runtime:\n    kind: system\n    name: tool\n`,
      // Infinity
      `schema: workdir-pkg-spec/v5\nrole: build\ninputs: {}\nparams:\n  x: .inf\nimpl:\n  mode: hosted\n  runtime:\n    kind: system\n    name: tool\n`,
      // Explicit YAML timestamp tag -> Date
      `schema: workdir-pkg-spec/v5\nrole: build\ninputs: {}\nparams:\n  d: !!timestamp 2026-01-01\nimpl:\n  mode: hosted\n  runtime:\n    kind: system\n    name: tool\n`,
      // Explicit JS regexp tag
      `schema: workdir-pkg-spec/v5\nrole: build\ninputs: {}\nparams:\n  r: !!js/regexp /abc/\nimpl:\n  mode: hosted\n  runtime:\n    kind: system\n    name: tool\n`,
      // Non-string mapping key
      `schema: workdir-pkg-spec/v5\nrole: build\ninputs: {}\nparams:\n  1: numeric-key\nimpl:\n  mode: hosted\n  runtime:\n    kind: system\n    name: tool\n`,
      // Unknown top-level key (.strict())
      `schema: workdir-pkg-spec/v5\nrole: build\ninputs: {}\nparams: {}\ntitle: unhashed-leak\nimpl:\n  mode: hosted\n  runtime:\n    kind: system\n    name: tool\n`,
      // Source role with non-empty inputs
      `schema: workdir-pkg-spec/v5\nrole: source\ninputs:\n  raw:\n    pkg: sha256:${"3".repeat(64)}\nparams: {}\nimpl:\n  mode: hosted\n  runtime:\n    kind: system\n    name: ingest\n`,
    ];
    for (const bad of badSpecs) {
      expect(() => parseSpecYaml(bad)).toThrow();
    }
  });

  test("jcsStringify enforces RFC 8785 key order, -0 normalization, and rejects invalid JS values", () => {
    // Known RFC 8785 ordering & -0 normalization
    expect(jcsStringify({ b: 2, a: -0, "\uE000": 1, "\uD83D\uDE00": 2 })).toBe(
      '{"a":0,"b":2,"\uD83D\uDE00":2,"\uE000":1}',
    );
    expect(() => jcsStringify({ bad: Number.NaN })).toThrow();
    expect(() => jcsStringify({ bad: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => jcsStringify({ bad: undefined })).toThrow();
    expect(() => jcsStringify({ bad: new Date() })).toThrow();
    expect(() => jcsStringify({ bad: /regex/ })).toThrow();
    expect(() => jcsStringify([1, undefined])).toThrow();
  });

  test("hashDirectoryTree sorts POSIX paths deterministically, ignores mtime, and skips scripts junk when enabled", () => {
    const tmp = makeTempDir();
    const scriptsDir = path.join(tmp, "scripts");
    fs.mkdirSync(path.join(scriptsDir, "__pycache__"), { recursive: true });
    fs.mkdirSync(path.join(scriptsDir, ".venv", "bin"), { recursive: true });
    fs.mkdirSync(path.join(scriptsDir, "lib"), { recursive: true });

    const runPy = path.join(scriptsDir, "run.py");
    const helperPy = path.join(scriptsDir, "lib", "helper.py");
    fs.writeFileSync(runPy, "print('hi')\n", "utf8");
    fs.writeFileSync(helperPy, "x = 1\n", "utf8");
    fs.writeFileSync(path.join(scriptsDir, "__pycache__", "run.cpython-312.pyc"), "bytecode", "utf8");
    fs.writeFileSync(path.join(scriptsDir, "stray.pyc"), "bytecode2", "utf8");
    fs.writeFileSync(path.join(scriptsDir, ".venv", "bin", "python"), "venv-bin", "utf8");

    const tree1 = hashDirectoryTree(scriptsDir, { ignoreScriptsJunk: true });
    expect(tree1.map((e) => e.path)).toEqual(["lib/helper.py", "run.py"]);

    // Change mtime and re-hash -> identical result
    fs.utimesSync(runPy, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    const tree2 = hashDirectoryTree(scriptsDir, { ignoreScriptsJunk: true });
    expect(tree2).toEqual(tree1);
  });
});
