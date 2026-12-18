import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rehydratePackageIfNeeded } from "../src/core/blobs.ts";
import { SlotSetResultSchema } from "../src/schemas/delivery.ts";
import { BlobPruneResultSchema, BlobPullResultSchema, BlobPushResultSchema, BlobStatusResultSchema } from "../src/schemas/blob.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import {
  BlobCacheConfigSchema,
  DEFAULT_BLOB_CACHE_BUDGET_BYTES,
  MirrorConfigSchema,
  MirrorMarkerSchema,
} from "../src/schemas/config.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { PackageManifestSchema } from "../src/schemas/package.ts";
import { createRemovableMirrorFixture, mountOptions } from "./fixtures/removable-mirror.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli", "wpkg.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix = "wpkg-t03-"): string {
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
  const env: Record<string, string | undefined> = {
    ...process.env,
    TZ: "UTC",
    WPKG_MIRROR_SCAN_DIRS: "",
    ...options.env,
  };
  const bunArgs = options.preload === undefined ? [] : ["--preload", options.preload];
  const proc = Bun.spawnSync(["bun", ...bunArgs, CLI_ENTRY, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env,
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

function blobFixture(online: boolean) {
  const tmp = makeTempDir();
  const workdirsRoot = path.join(tmp, "workdirs");
  const cacheRoot = path.join(workdirsRoot, ".wpkg-blobs");
  const hdd = createRemovableMirrorFixture(tmp);
  const mirror = hdd.mountRoot;
  const config = writeTempConfig(tmp, { defaultRoot: workdirsRoot, mirrors: hdd.mirrors });
  const caseDir = setupCase(tmp, "kangping", "blob-fixture", config);
  const run = (args: readonly string[], options?: Parameters<typeof runWpkg>[1]) =>
    runWpkg([...args, "--json", "--config", config], { cwd: tmp, ...(online ? hdd.options : {}), ...options });
  const ingest = (slug: string, rel: string, content: string) => {
    const source = path.join(tmp, slug);
    const file = path.join(source, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    const result = run(["pkg", "ingest", slug, "--from", source, "--case", caseDir]);
    expect(result.exitCode).toBe(0);
    const data = IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).data);
    const hex = data.manifest.outputs[0]!.sha256.slice("sha256:".length);
    const blobRel = path.join("sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
    return {
      ...data,
      out: path.join(data.storeDir, "out", rel),
      local: path.join(cacheRoot, blobRel),
      remote: path.join(mirror, blobRel),
    };
  };
  return { tmp, workdirsRoot, cacheRoot, mirror, hdd, caseDir, config, run, ingest };
}

function makeFrozenTree(parent: string): string {
  const frozen = path.join(parent, "legacy");
  fs.mkdirSync(frozen);
  fs.writeFileSync(path.join(frozen, "workdir-dag.yaml"), "format: 4\n");
  return frozen;
}

const dirLink = process.platform === "win32" ? "junction" : "dir";


afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      // Ensure +R files can be removed cleanly on Windows
      const makeWritable = (target: string) => {
        for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
          const full = path.join(target, entry.name);
          if (entry.isDirectory()) {
            makeWritable(full);
          } else {
            try {
              fs.chmodSync(full, 0o666);
            } catch {
              // ignore
            }
          }
        }
      };
      try {
        makeWritable(dir);
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("mirror config schemas and explicit Source blob push", () => {
  test("strict Zod schemas validate mirror config, rustfsKeepPath, mirror markers, and blob cache config", () => {
    expect(DEFAULT_BLOB_CACHE_BUDGET_BYTES).toBe(10 * 1024 * 1024 * 1024);

    const parsedMirrorCfg = MirrorConfigSchema.parse({
      rustfsRoot: "~/rustfs-mounted/wpkg-blobs",
      rustfsKeepPath: "~/rustfs-mounted/.keep",
      removableHdds: [{ mirror_uuid: "vol-1234", label: "Field Backup" }],
    });
    expect(parsedMirrorCfg.rustfsKeepPath).toBe("~/rustfs-mounted/.keep");
    expect(() =>
      MirrorConfigSchema.parse({ rustfsRoot: "/tmp/a", unknownKey: true }),
    ).toThrow();

    expect(
      MirrorMarkerSchema.parse({
        schema: "wpkg-mirror/v5",
        mirror_uuid: "vol-1234",
        label: "HDD-1",
      }).mirror_uuid,
    ).toBe("vol-1234");
    expect(() =>
      MirrorMarkerSchema.parse({ mirror_uuid: "vol-1234", extra: 1 }),
    ).toThrow();

    expect(BlobCacheConfigSchema.parse({ budgetBytes: 1024 }).budgetBytes).toBe(1024);
    expect(() => BlobCacheConfigSchema.parse({ budgetBytes: -1 })).toThrow();
    expect(BlobCacheConfigSchema.parse({ budgetBytes: 8, lowWaterBytes: 0 }).lowWaterBytes).toBe(0);
    expect(() => BlobCacheConfigSchema.parse({ budgetBytes: 8, lowWaterBytes: 8 })).toThrow();
    expect(() => BlobCacheConfigSchema.parse({ lowWaterBytes: -1 })).toThrow();
  });

  test("attached HDD is not discovered on ingest or reuse; explicit push preserves Package Identity", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const rustfsMount = path.join(tmp, "rustfs-mounted");
    const rustfsRoot = path.join(rustfsMount, "wpkg-blobs");
    const hdd = createRemovableMirrorFixture(tmp);
    const hddMount = hdd.mountRoot;
    fs.mkdirSync(workdirsRoot, { recursive: true });
    fs.mkdirSync(rustfsMount, { recursive: true });

    const configPath = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      mirrors: { ...hdd.mirrors, rustfsRoot },
    });

    const caseA = setupCase(tmp, "kangping", "offline-ingest", configPath);
    const caseB = setupCase(tmp, "kangping", "online-ingest", configPath);

    const rawFile = path.join(tmp, "input", "wind.csv");
    fs.mkdirSync(path.dirname(rawFile), { recursive: true });
    fs.writeFileSync(rawFile, "ts,ws\n2026-01-01T00:00:00Z,8.1\n", "utf8");

    // 1. Ingest without a discovered HDD.
    const offlineRes = runWpkg(
      ["pkg", "ingest", "wind-raw", "--from", rawFile, "--case", caseA, "--json", "--config", configPath],
      { cwd: tmp, env: { WPKG_MIRROR_SCAN_DIRS: "" } },
    );
    expect(offlineRes.exitCode).toBe(0);
    const offlineEnv = CliEnvelopeSchema.parse(JSON.parse(offlineRes.stdout));
    expect(offlineEnv.ok).toBe(true);

    const offlineData = IngestResultSchema.parse(offlineEnv.data);
    const hex = offlineData.manifest.outputs[0]!.sha256.slice("sha256:".length);
    const mirrorRel = path.join("sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
    expect(fs.existsSync(path.join(rustfsRoot, mirrorRel))).toBe(false);
    expect(fs.existsSync(path.join(hddMount, mirrorRel))).toBe(false);
    const offlineManifestRaw = fs.readFileSync(path.join(offlineData.storeDir, "manifest.json"), "utf8");

    // Observe volume enumeration even when a regression never reaches the marker.
    fs.writeFileSync(path.join(rustfsMount, ".keep"), "", "utf8");
    const audit = path.join(tmp, "discovery.log");
    fs.appendFileSync(hdd.options.preload, `
      import fs from "node:fs";
      const mount = ${JSON.stringify(hddMount)};
      const audit = ${JSON.stringify(audit)};
      const discover = Bun.spawnSync;
      Bun.spawnSync = (command, options) => {
        fs.appendFileSync(audit, command[0] + "\\n");
        return discover(command, options);
      };
      for (const method of ["existsSync", "statSync", "lstatSync", "readdirSync", "readFileSync", "openSync"]) {
        const original = fs[method];
        fs[method] = (file, ...args) => {
          if (typeof file === "string" && file.startsWith(mount)) fs.appendFileSync(audit, method + " " + file + "\\n");
          return original(file, ...args);
        };
      }
    `);
    const onlineRes = runWpkg(
      ["pkg", "ingest", "wind-raw", "--from", rawFile, "--case", caseB, "--json", "--config", configPath],
      hdd.options,
    );
    expect(onlineRes.exitCode).toBe(0);
    const onlineEnv = CliEnvelopeSchema.parse(JSON.parse(onlineRes.stdout));
    expect(onlineEnv.advisories ?? []).toHaveLength(0);

    const onlineData = IngestResultSchema.parse(onlineEnv.data);
    expect(onlineData.pkgId).toBe(offlineData.pkgId);
    const rustfsBlobPath = path.join(rustfsRoot, mirrorRel);
    const hddBlobPath = path.join(hddMount, mirrorRel);
    expect(fs.existsSync(rustfsBlobPath)).toBe(false);
    expect(fs.existsSync(hddBlobPath)).toBe(false);

    // manifest.json pkg_id and identity are identical and never mutated with mirror metadata
    const onlineManifest = PackageManifestSchema.parse(
      JSON.parse(fs.readFileSync(path.join(onlineData.storeDir, "manifest.json"), "utf8")),
    );
    const offlineManifest = PackageManifestSchema.parse(JSON.parse(offlineManifestRaw));
    expect(onlineManifest.pkg_id).toBe(offlineManifest.pkg_id);
    expect(onlineManifest.hashes).toEqual(offlineManifest.hashes);
    expect(onlineManifest.extensions).toBeUndefined();

    const res3 = runWpkg(
      ["pkg", "ingest", "wind-raw", "--from", rawFile, "--case", caseA, "--json", "--config", configPath],
      hdd.options,
    );
    expect(res3.exitCode).toBe(0);
    const reused = IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(res3.stdout)).data);
    expect(reused).toMatchObject({ status: "reused", pkgId: offlineData.pkgId });
    expect(fs.existsSync(audit)).toBe(false);
    expect(fs.readdirSync(hddMount)).toEqual([".wpkg-mirror.json"]);
    expect(fs.readFileSync(path.join(reused.storeDir, "out", "wind.csv"))).toEqual(fs.readFileSync(rawFile));

    const push = () => {
      const result = runWpkg(["blob", "push", caseA, "--json", "--config", configPath], hdd.options);
      expect(result.exitCode, result.stdout).toBe(0);
      return BlobPushResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).data);
    };
    expect(push()).toMatchObject({ copiedBlobs: 1, skippedBlobs: 0 });
    expect(fs.readFileSync(audit, "utf8")).toContain(".wpkg-mirror.json");
    expect(fs.readFileSync(hddBlobPath, "utf8")).toBe("ts,ws\n2026-01-01T00:00:00Z,8.1\n");
    const oldTime = new Date("2022-05-01T00:00:00Z");
    fs.utimesSync(hddBlobPath, oldTime, oldTime);
    expect(push()).toMatchObject({ copiedBlobs: 0, skippedBlobs: 1 });
    expect(Math.abs(fs.statSync(hddBlobPath).mtimeMs - oldTime.getTime())).toBeLessThan(2000);
    expect(fs.readFileSync(path.join(offlineData.storeDir, "manifest.json"), "utf8")).toBe(offlineManifestRaw);
    expect(fs.existsSync(rustfsBlobPath)).toBe(false);
  });

  test("a removable mirror requires matching OS UUID and marker, not a candidate path or cloned marker", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const mountRoot = path.join(tmp, "removable");
    const marker = path.join(mountRoot, ".wpkg-mirror.json");
    const uuid = "11111111-2222-3333-4444-555555555555";
    const wrongUuid = "11111111-2222-3333-4444-555555555556";
    fs.mkdirSync(mountRoot);
    const config = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      mirrors: { rustfsRoot: path.join(tmp, "offline"), removableHdds: [{ mirror_uuid: uuid }] },
    });
    const writeMarker = (value: string) =>
      fs.writeFileSync(marker, JSON.stringify({ schema: "wpkg-mirror/v5", mirror_uuid: value }));
    const push = (options: { cwd: string; env: Record<string, string>; preload?: string }) =>
      runWpkg(["blob", "push", "--json", "--config", config], options);

    writeMarker(uuid);
    expect(push(mountOptions(tmp, [], [mountRoot])).exitCode).toBe(3);
    expect(push(mountOptions(tmp, [{ mountRoot, uuid: wrongUuid }])).exitCode).toBe(3);
    const mounted = mountOptions(tmp, [{ mountRoot, uuid }]);
    writeMarker(wrongUuid);
    expect(push(mounted).exitCode).toBe(3);
    fs.unlinkSync(marker);
    expect(push(mounted).exitCode).toBe(3);
    writeMarker(uuid.toUpperCase());
    const accepted = push(mounted);
    expect(accepted.exitCode).toBe(0);
    expect(BlobPushResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(accepted.stdout)).data).onlineMirrors).toEqual([uuid]);
  });
});

describe("wpkg blob status and wpkg blob push", () => {
  test("blob status reports local usage without probing mirrors; blob push fails offline (exit 3) and syncs scoped/global blobs online", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const rustfsMount = path.join(tmp, "rustfs-mounted");
    const rustfsRoot = path.join(rustfsMount, "wpkg-blobs");
    const hddMount = path.join(tmp, "hdd-drive");
    const strangerMount = path.join(tmp, "stranger-usb");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    fs.mkdirSync(rustfsMount, { recursive: true });
    fs.mkdirSync(hddMount, { recursive: true });
    fs.mkdirSync(strangerMount, { recursive: true });

    const hddUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    fs.writeFileSync(
      path.join(hddMount, ".wpkg-mirror.json"),
      JSON.stringify({ schema: "wpkg-mirror/v5", mirror_uuid: hddUuid, label: "Archive-HDD" }),
      "utf8",
    );
    // Stranger USB with invalid/unconfigured .wpkg-mirror.json should be safely ignored
    fs.writeFileSync(path.join(strangerMount, ".wpkg-mirror.json"), "{not-json", "utf8");

    const configPath = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      blobCache: { budgetBytes: 4096 },
      mirrors: {
        rustfsRoot,
        removableHdds: [{ mirror_uuid: hddUuid, label: "Archive-HDD" }],
      },
    });

    const caseKp1 = setupCase(tmp, "kangping", "kp-one", configPath);
    const caseDy1 = setupCase(tmp, "dingyuan", "dy-one", configPath);

    const fileKp = path.join(tmp, "kp.bin");
    const fileDy = path.join(tmp, "dy.bin");
    fs.writeFileSync(fileKp, "kangping-blob-bytes", "utf8");
    fs.writeFileSync(fileDy, "dingyuan-blob-bytes", "utf8");

    // Ingest both offline
    expect(
      runWpkg(["pkg", "ingest", "kp-src", "--from", fileKp, "--case", caseKp1, "--json", "--config", configPath], {
        cwd: tmp,
        env: { WPKG_MIRROR_SCAN_DIRS: "" },
      }).exitCode,
    ).toBe(0);
    expect(
      runWpkg(["pkg", "ingest", "dy-src", "--from", fileDy, "--case", caseDy1, "--json", "--config", configPath], {
        cwd: tmp,
        env: { WPKG_MIRROR_SCAN_DIRS: "" },
      }).exitCode,
    ).toBe(0);

    // Status while offline
    const stOfflineRes = runWpkg(["blob", "status", "--json", "--config", configPath], {
      cwd: tmp,
      env: { WPKG_MIRROR_SCAN_DIRS: "" },
    });
    expect(stOfflineRes.exitCode).toBe(0);
    const stOffline = BlobStatusResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(stOfflineRes.stdout)).data);
    expect(stOffline.localBlobCount).toBe(2);
    expect(stOffline.localBytes).toBe(
      Buffer.byteLength("kangping-blob-bytes") + Buffer.byteLength("dingyuan-blob-bytes"),
    );
    expect(stOffline.budgetBytes).toBe(4096);
    expect(stOffline.onlineMirrorCount).toBeNull();
    expect(stOffline.unsyncedBlobCount).toBeNull();
    expect(stOffline.dehydratedPackageCount).toBe(0);
    expect(stOffline.mirrors.map((m) => m.online)).toEqual([null, null]);

    // Push while offline -> Exit 3 MIRROR_OFFLINE
    const pushOfflineRes = runWpkg(["blob", "push", "--json", "--config", configPath], {
      cwd: tmp,
      env: { WPKG_MIRROR_SCAN_DIRS: "" },
    });
    expect(pushOfflineRes.exitCode).toBe(3);
    expect(CliEnvelopeSchema.parse(JSON.parse(pushOfflineRes.stdout)).error?.code).toBe("MIRROR_OFFLINE");

    // Frozen v1-v4 refusal on push target
    const frozenDir = path.join(tmp, "frozen-v4");
    fs.mkdirSync(frozenDir, { recursive: true });
    fs.writeFileSync(path.join(frozenDir, "workdir-dag.yaml"), "format: 4\n", "utf8");
    const pushFrozenRes = runWpkg(["blob", "push", frozenDir, "--json", "--config", configPath], {
      cwd: tmp,
      env: { WPKG_MIRROR_SCAN_DIRS: "" },
    });
    expect(pushFrozenRes.exitCode).toBe(2);
    expect(CliEnvelopeSchema.parse(JSON.parse(pushFrozenRes.stdout)).error?.code).toBe(
      "FROZEN_V1_V4_WORKTREE",
    );

    // Mount HDD only (keep rustfs offline), push scoped to kangping project
    const envWithHdd = mountOptions(tmp, [
      { mountRoot: strangerMount, uuid: hddUuid },
      { mountRoot: hddMount, uuid: hddUuid },
    ]);
    const pushProjectRes = runWpkg(["blob", "push", "kangping", "--json", "--config", configPath], {
      ...envWithHdd,
    });
    expect(pushProjectRes.exitCode).toBe(0);
    const pushProjectData = BlobPushResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(pushProjectRes.stdout)).data);
    expect(pushProjectData.scannedBlobs).toBe(1);
    expect(pushProjectData.copiedBlobs).toBe(1);

    // Status still reports configured mirrors, without inspecting the reachable HDD.
    const stPartial = BlobStatusResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(
      runWpkg(["blob", "status", "--json", "--config", configPath], envWithHdd).stdout,
    )).data);
    expect(stPartial.onlineMirrorCount).toBeNull();
    expect(stPartial.unsyncedBlobCount).toBeNull();
    expect(stPartial.mirrors).toEqual(stOffline.mirrors);

    // Bring RustFS online too. Global push still writes only to the HDD.
    fs.writeFileSync(path.join(rustfsMount, ".keep"), "", "utf8");
    const pushAllRes = runWpkg(["blob", "push", "--json", "--config", configPath], {
      ...envWithHdd,
    });
    expect(pushAllRes.exitCode).toBe(0);
    const pushAll = CliEnvelopeSchema.parse(JSON.parse(pushAllRes.stdout));
    expect(pushAll.advisories).toContainEqual(expect.stringMatching(/RustFS.*read-only.*blob backfill/i));
    const pushAllData = BlobPushResultSchema.parse(pushAll.data);
    expect(pushAllData.onlineMirrors).toEqual(["Archive-HDD"]);
    expect(pushAllData.scannedBlobs).toBe(2);
    expect(pushAllData.copiedBlobs).toBe(1);
    expect(pushAllData.skippedBlobs).toBe(1); // kp->hdd already synced
    expect(fs.readdirSync(rustfsMount)).toEqual([".keep"]);

    // Push results, not the local-only status, report what was synced.
    const stSynced = BlobStatusResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(
      runWpkg(["blob", "status", "--json", "--config", configPath], envWithHdd).stdout,
    )).data);
    expect(stSynced.onlineMirrorCount).toBeNull();
    expect(stSynced.unsyncedBlobCount).toBeNull();
    expect(stSynced.mirrors).toEqual(stOffline.mirrors);
  });

  test.each([".", "wpkg-packages"])("a marked HDD overlapping RustFS at %s is not writable", (subdir) => {
    const tmp = makeTempDir();
    const hdd = createRemovableMirrorFixture(tmp);
    const defaultRoot = path.join(tmp, "workdirs");
    const configPath = writeTempConfig(tmp, {
      defaultRoot, mirrors: { ...hdd.mirrors, rustfsRoot: path.join(hdd.mountRoot, subdir) },
    });
    fs.writeFileSync(path.join(hdd.mountRoot, ".keep"), "");
    const caseDir = setupCase(tmp, "kangping", "overlapping-mirrors", configPath);
    const input = path.join(tmp, "data.bin");
    fs.writeFileSync(input, "independent mirror required");

    const ingest = runWpkg(["pkg", "ingest", "raw", "--from", input, "--case", caseDir, "--json", "--config", configPath], hdd.options);
    expect(ingest.exitCode).toBe(0);
    const push = runWpkg(["blob", "push", "--json", "--config", configPath], hdd.options);
    expect(push.exitCode).toBe(3);
    expect(CliEnvelopeSchema.parse(JSON.parse(push.stdout)).error?.code).toBe("MIRROR_OFFLINE");
    expect(fs.readdirSync(hdd.mountRoot).sort()).toEqual([".keep", ".wpkg-mirror.json"]);
  });

  test("push preflights every mirror destination, including a later missing leaf under a junction", () => {
    const { tmp, hdd, caseDir, run, ingest } = blobFixture(false);
    const first = ingest("a-source", "a.txt", "first Source entry");
    const later = ingest("z-source", "z.txt", "last Source entry");
    const frozen = makeFrozenTree(tmp);
    const shard = path.dirname(path.dirname(later.remote));
    fs.mkdirSync(path.dirname(shard), { recursive: true });
    fs.symlinkSync(frozen, shard, dirLink);

    const result = run(["blob", "push", caseDir], hdd.options);
    expect(result.exitCode).toBe(2);
    expect(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
    expect(fs.existsSync(first.remote)).toBe(false);
    expect(fs.readdirSync(frozen)).toEqual(["workdir-dag.yaml"]);
  });

  test("push detects a frozen ancestor beneath the configured root when its fallback target is missing", () => {
    const { tmp, workdirsRoot, run } = blobFixture(false);
    const frozen = makeFrozenTree(tmp);
    fs.symlinkSync(frozen, path.join(workdirsRoot, "history"), dirLink);

    const result = run(["blob", "push", path.join("history", "missing")]);
    expect(result.exitCode).toBe(2);
    expect(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
    expect(fs.readdirSync(frozen)).toEqual(["workdir-dag.yaml"]);
  });

  test.each([
    { scope: "global", replacement: "broken copy!" },
    { scope: "case", replacement: "short" },
  ])("$scope push never publishes a staged copy with a bad digest or size", ({ scope, replacement }) => {
    const { tmp, hdd, caseDir, run, ingest } = blobFixture(false);
    const data = ingest("raw", "data.bin", "source bytes");
    const preload = path.join(tmp, "damage-copy.mjs");
    fs.writeFileSync(preload, `
      import fs from "node:fs";
      import ${JSON.stringify(`./${path.basename(hdd.options.preload)}`)};
      const copy = fs.copyFileSync;
      fs.copyFileSync = (from, to, ...rest) => {
        copy(from, to, ...rest);
        if (from === ${JSON.stringify(data.local)}) {
          fs.chmodSync(to, 0o666);
          fs.writeFileSync(to, ${JSON.stringify(replacement)});
        }
      };
    `);

    const result = run(["blob", "push", ...(scope === "case" ? [caseDir] : [])], { ...hdd.options, preload });
    expect(result.exitCode).toBe(4);
    expect(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).error?.code).toBe("MIRROR_WRITE_ERROR");
    expect(fs.readdirSync(path.dirname(data.remote))).toEqual([]);
    expect(fs.readFileSync(data.local, "utf8")).toBe("source bytes");
  });
});

describe("wpkg blob prune (cold ranking and hard mirror verification)", () => {
  test("plans locally and prunes in Borda order, including averaged ties and mtime fallback", () => {
    const { tmp, cacheRoot, hdd, run, ingest } = blobFixture(true);
    const samples = ["raw alpha", "raw beta", "raw gamma", "raw delta"]
      .map((bytes, i) => ingest(`raw-${i}`, `${i}.txt`, bytes))
      .sort((a, b) => a.local.localeCompare(b.local));
    expect(run(["blob", "push"]).exitCode).toBe(0);
    const [a, b, c, d] = samples as [typeof samples[number], typeof samples[number], typeof samples[number], typeof samples[number]];
    const findDigest = (sample: typeof a) => sample.manifest.outputs[0]!.sha256;
    const mtime = new Date("2026-11-29T00:00:00.000Z");
    for (const sample of samples) fs.utimesSync(sample.local, mtime, mtime);
    const preload = path.join(tmp, "cache-clock.mjs");
    fs.writeFileSync(preload, `
      import ${JSON.stringify("./" + path.basename(hdd!.options.preload))};
      Date.now = () => Number(process.env.TEST_CACHE_CLOCK);
      if (process.env.TEST_FORBID_NETWORK === "yes") {
        globalThis.fetch = () => { throw Error("Unexpected fetch"); };
        Bun.spawnSync = () => { throw Error("Unexpected volume discovery"); };
      }
    `);
    const at = (clock: string, forbidNetwork = false) => ({
      preload,
      env: { ...hdd!.options.env, TEST_CACHE_CLOCK: String(Date.parse(clock)), TEST_FORBID_NETWORK: forbidNetwork ? "yes" : undefined },
    });
    const beforePlan = fs.readdirSync(cacheRoot).sort();
    const policyPath = path.join(cacheRoot, "policy.sqlite");
    const policyBefore = fs.readFileSync(policyPath);
    const first = run(["blob", "prune", "--plan"], at("2026-12-14T00:00:00.000Z", true));
    expect(first.exitCode).toBe(0);
    expect(CliEnvelopeSchema.parse(JSON.parse(first.stdout)).data).toMatchObject({
      usageHistory: "none", candidates: samples.map(sample => ({
        sha256: findDigest(sample), usesInLast30Days: 0, lastUsedSource: "mtime", frequencyRank: 2.5, recencyRank: 2.5, score: 5,
      })),
    });
    expect(fs.readdirSync(cacheRoot).sort()).toEqual(beforePlan);
    expect(fs.readFileSync(policyPath)).toEqual(policyBefore);
    const read = (sample: typeof a, to: string, when: string) => {
      expect(run(["blob", "read", findDigest(sample), "--to", to], at(when)).exitCode).toBe(0);
    };
    read(c, "used-c", "2026-11-14T00:00:00.000Z");
    read(d, "used-d1", "2026-12-07T00:00:00.000Z");
    read(d, "used-d2", "2026-12-13T00:00:00.000Z");
    const planArgs = ["blob", "prune", "--budget", `${a.manifest.outputs[0]!.size + b.manifest.outputs[0]!.size + d.manifest.outputs[0]!.size}B`];
    const plan = run([...planArgs, "--plan"], at("2026-12-14T00:00:00.000Z", true));
    expect(plan.exitCode).toBe(0);
    expect(CliEnvelopeSchema.parse(JSON.parse(plan.stdout)).data).toMatchObject({
      usageHistory: "available",
      candidates: [c, a, b, d].map((sample, i) => ({
        sha256: findDigest(sample), usesInLast30Days: [1, 0, 0, 2][i]!,
        lastUsedSource: ["usage", "mtime", "mtime", "usage"][i]!,
        frequencyRank: [3, 1.5, 1.5, 4][i]!, recencyRank: [1, 2.5, 2.5, 4][i]!, score: [4, 4, 4, 8][i]!,
      })),
    });
    expect(fs.readdirSync(cacheRoot).sort()).toEqual(["in-use", "policy.sqlite", "sha256"]);
    expect(fs.readdirSync(path.join(cacheRoot, "in-use"))).toEqual([]);
    const afterBoundary = run([...planArgs, "--plan"], at("2026-12-14T00:00:00.001Z", true));
    expect(CliEnvelopeSchema.parse(JSON.parse(afterBoundary.stdout)).data).toMatchObject({
      candidates: [expect.objectContaining({
        sha256: findDigest(c), usesInLast30Days: 0, lastUsedAt: "2026-11-14T00:00:00.000Z", lastUsedSource: "usage",
      }), expect.anything(), expect.anything(), expect.anything()],
    });
    const pruned = run(planArgs, at("2026-12-14T00:00:00.000Z"));
    expect(pruned.exitCode).toBe(0);
    expect(fs.existsSync(c.local)).toBe(false);
    expect(fs.existsSync(c.out)).toBe(false);
    for (const kept of [a, b, d]) {
      expect(fs.existsSync(kept.local)).toBe(true);
      expect(fs.existsSync(kept.out)).toBe(true);
    }
  });

  test("hard-refuses evicting un-mirrored or corrupt-mirror blobs (exit 3) and rejects invalid --budget (exit 2)", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const hdd = createRemovableMirrorFixture(tmp);

    const configPath = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      blobCache: { budgetBytes: 10 },
      mirrors: hdd.mirrors,
    });
    const caseDir = setupCase(tmp, "kangping", "prune-safety", configPath);

    const rawFile = path.join(tmp, "payload.bin");
    fs.writeFileSync(rawFile, "0123456789abcdef0123456789abcdef", "utf8"); // 32 bytes > 10B budget

    const ingestRes = runWpkg(
      ["pkg", "ingest", "raw-data", "--from", rawFile, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(ingestRes.exitCode).toBe(0);
    const ingestData = IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(ingestRes.stdout)).data);
    const hex = ingestData.manifest.outputs[0]!.sha256.slice("sha256:".length);
    const localBlobPath = path.join(workdirsRoot, ".wpkg-blobs", "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
    const outFilePath = path.join(ingestData.storeDir, "out", "payload.bin");

    // 1. Invalid --budget -> Exit 2
    const badBudget = runWpkg(["blob", "prune", "--budget", "not-a-size", "--json", "--config", configPath], {
      cwd: tmp,
    });
    expect(badBudget.exitCode).toBe(2);
    expect(CliEnvelopeSchema.parse(JSON.parse(badBudget.stdout)).error?.code).toBe("INVALID_BUDGET");

    // 2. Offline mirror -> Exit 3 PRUNE_UNMIRRORED_REFUSED, files 100% preserved
    const offlinePrune = runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], {
      cwd: tmp,
    });
    expect(offlinePrune.exitCode).toBe(3);
    expect(CliEnvelopeSchema.parse(JSON.parse(offlinePrune.stdout)).error?.code).toBe(
      "PRUNE_UNMIRRORED_REFUSED",
    );
    expect(fs.existsSync(localBlobPath)).toBe(true);
    expect(fs.existsSync(outFilePath)).toBe(true);

    // 3. Online independently admitted HDD, but the digest is absent.
    const missingMirrorPrune = runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], hdd.options);
    expect(missingMirrorPrune.exitCode).toBe(3);
    expect(CliEnvelopeSchema.parse(JSON.parse(missingMirrorPrune.stdout)).error?.code).toBe(
      "PRUNE_UNMIRRORED_REFUSED",
    );
    expect(fs.existsSync(localBlobPath)).toBe(true);
    expect(fs.existsSync(outFilePath)).toBe(true);

    // 4. Online mirror, but mirror blob is tampered/corrupt (same length, wrong bytes) -> Exit 3
    const mirrorBlobPath = path.join(hdd.mountRoot, "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
    fs.mkdirSync(path.dirname(mirrorBlobPath), { recursive: true });
    fs.writeFileSync(mirrorBlobPath, "X".repeat(32), "utf8");
    const corruptMirrorPrune = runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], hdd.options);
    expect(corruptMirrorPrune.exitCode).toBe(3);
    expect(CliEnvelopeSchema.parse(JSON.parse(corruptMirrorPrune.stdout)).error?.code).toBe(
      "PRUNE_UNMIRRORED_REFUSED",
    );
    expect(fs.existsSync(localBlobPath)).toBe(true);
    expect(fs.existsSync(outFilePath)).toBe(true);

    // The same HDD authorizes prune only when a complete SHA-256 read matches.
    fs.unlinkSync(mirrorBlobPath);
    expect(runWpkg(["blob", "push", caseDir, "--json", "--config", configPath], hdd.options).exitCode).toBe(0);
    const verified = runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], hdd.options);
    expect(verified.exitCode).toBe(0);
    expect(BlobPruneResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(verified.stdout)).data)).toMatchObject({
      status: "pruned", remainingBytes: 0, evictedBlobs: 1, unlinkedHardlinks: 1,
    });
    expect(fs.existsSync(localBlobPath)).toBe(false);
    expect(fs.existsSync(outFilePath)).toBe(false);
    expect(fs.readFileSync(mirrorBlobPath)).toEqual(fs.readFileSync(rawFile));
  });

  test("uses mtime for unused mirrored blobs, preserving Source metadata and respecting --case", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const hdd = createRemovableMirrorFixture(tmp);

    const configPath = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      blobCache: { budgetBytes: 150 },
      mirrors: hdd.mirrors,
    });
    const caseA = setupCase(tmp, "kangping", "case-lru-a", configPath);
    const caseB = setupCase(tmp, "kangping", "case-lru-b", configPath);

    const oldFile = path.join(tmp, "old.dat");
    const newFile = path.join(tmp, "new.dat");
    const unmirroredFile = path.join(tmp, "unmirrored.dat");
    fs.writeFileSync(oldFile, "A".repeat(100), "utf8");
    fs.writeFileSync(newFile, "B".repeat(100), "utf8");
    fs.writeFileSync(unmirroredFile, "C".repeat(50), "utf8");

    const oldRes = IngestResultSchema.parse(CliEnvelopeSchema.parse(
      JSON.parse(
        runWpkg(
          [
            "pkg",
            "ingest",
            "old-src",
            "--from",
            oldFile,
            "--case",
            caseA,
            "--title",
            "Old Source",
            "--json",
            "--config",
            configPath,
          ],
          hdd.options,
        ).stdout,
      ),
    ).data);

    const newRes = IngestResultSchema.parse(CliEnvelopeSchema.parse(
      JSON.parse(
        runWpkg(
          [
            "pkg",
            "ingest",
            "new-src",
            "--from",
            newFile,
            "--case",
            caseB,
            "--title",
            "New Source",
            "--json",
            "--config",
            configPath,
          ],
          hdd.options,
        ).stdout,
      ),
    ).data);

    expect(runWpkg(["blob", "push", "--json", "--config", configPath], hdd.options).exitCode).toBe(0);

    // The later Source is not covered by the push.
    const unmirroredRes = IngestResultSchema.parse(CliEnvelopeSchema.parse(
      JSON.parse(
        runWpkg(
          [
            "pkg",
            "ingest",
            "unmirrored-src",
            "--from",
            unmirroredFile,
            "--case",
            caseA,
            "--json",
            "--config",
            configPath,
          ],
          { cwd: tmp },
        ).stdout,
      ),
    ).data);

    const hexOf = (d: { manifest: { outputs: Array<{ sha256: string }> } }) =>
      d.manifest.outputs[0]!.sha256.slice("sha256:".length);
    const blobPathOf = (hex: string) =>
      path.join(workdirsRoot, ".wpkg-blobs", "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);

    const oldBlob = blobPathOf(hexOf(oldRes));
    const newBlob = blobPathOf(hexOf(newRes));
    const unmirroredBlob = blobPathOf(hexOf(unmirroredRes));

    // Access times run in the opposite direction: scans must not make blobs hot.
    fs.utimesSync(unmirroredBlob, new Date("2026-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    fs.utimesSync(oldBlob, new Date("2023-01-01T00:00:00Z"), new Date("2023-01-01T00:00:00Z"));
    fs.utimesSync(newBlob, new Date("2020-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));

    // Manually use the same configured high-water amount: skip unmirroredBlob (50B), evict oldBlob (100B), keep newBlob (100B).
    const pruneRes = runWpkg(["blob", "prune", "--budget", "150B", "--json", "--config", configPath], hdd.options);
    expect(pruneRes.exitCode).toBe(0);
    const pruneData = BlobPruneResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(pruneRes.stdout)).data);
    expect(pruneData.evictedBlobs).toBe(1);
    expect(pruneData.evictedBytes).toBe(100);
    expect(pruneData.remainingBytes).toBe(150);
    expect(pruneData.blockedUnmirroredCount).toBe(1);

    // oldBlob evicted + old-src/out/old.dat unlinked, metadata intact!
    expect(fs.existsSync(oldBlob)).toBe(false);
    expect(fs.existsSync(path.join(oldRes.storeDir, "out", "old.dat"))).toBe(false);
    expect(fs.existsSync(path.join(oldRes.storeDir, "manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(oldRes.storeDir, "spec.yaml"))).toBe(true);
    expect(fs.readFileSync(path.join(oldRes.storeDir, "README.md"), "utf8")).toBe("# Old Source\n");

    // unmirroredBlob & newBlob preserved
    expect(fs.existsSync(unmirroredBlob)).toBe(true);
    expect(fs.existsSync(path.join(unmirroredRes.storeDir, "out", "unmirrored.dat"))).toBe(true);
    expect(fs.existsSync(newBlob)).toBe(true);
    expect(fs.existsSync(path.join(newRes.storeDir, "out", "new.dat"))).toBe(true);

    // Status reflects 1 dehydrated package
    const stAfter = BlobStatusResultSchema.parse(CliEnvelopeSchema.parse(
      JSON.parse(runWpkg(["blob", "status", "--json", "--config", configPath], { cwd: tmp }).stdout),
    ).data);
    expect(stAfter.dehydratedPackageCount).toBe(1);
    expect(stAfter.dehydratedFileCount).toBe(1);
    expect(stAfter.localBytes).toBe(150);

    // Scoped --case prune on caseB with --budget 0B dehydrates new-src too
    const pruneCaseB = runWpkg(
      ["blob", "prune", "--case", caseB, "--budget", "0B", "--json", "--config", configPath],
      hdd.options,
    );
    expect(pruneCaseB.exitCode).toBe(0);
    expect(fs.existsSync(newBlob)).toBe(false);
    expect(fs.existsSync(path.join(newRes.storeDir, "out", "new.dat"))).toBe(false);
    expect(fs.existsSync(unmirroredBlob)).toBe(true);
  });

  test("case-scoped prune dehydrates only the selected Case without reclaiming shared bytes", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const hdd = createRemovableMirrorFixture(tmp);
    const config = writeTempConfig(tmp, { defaultRoot: workdirsRoot, mirrors: hdd.mirrors });
    const caseA = setupCase(tmp, "kangping", "selected", config);
    const caseB = setupCase(tmp, "dingyuan", "retained", config);
    const source = path.join(tmp, "reading.txt");
    const bytes = "shared Source bytes\n";
    fs.writeFileSync(source, bytes);
    const ingest = (caseDir: string) => {
      const result = runWpkg(
        ["pkg", "ingest", "reading", "--from", source, "--case", caseDir, "--json", "--config", config],
        hdd.options,
      );
      expect(result.exitCode).toBe(0);
      return IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).data);
    };
    const a = ingest(caseA);
    const b = ingest(caseB);
    expect(runWpkg(["blob", "push", caseA, "--json", "--config", config], hdd.options).exitCode).toBe(0);
    const aOut = path.join(a.storeDir, "out", "reading.txt");
    const bOut = path.join(b.storeDir, "out", "reading.txt");
    const hex = b.manifest.outputs[0]!.sha256.slice("sha256:".length);
    const cache = path.join(workdirsRoot, ".wpkg-blobs", "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
    const retainedBefore = fs.statSync(bOut, { bigint: true });
    expect(retainedBefore.ino).toBe(fs.statSync(cache, { bigint: true }).ino);

    const result = runWpkg(
      ["blob", "prune", "--case", caseA, "--budget", "0B", "--json", "--config", config],
      hdd.options,
    );
    expect(result.exitCode).toBe(0);
    expect(BlobPruneResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).data)).toMatchObject({
      status: "partial",
      initialBytes: Buffer.byteLength(bytes),
      remainingBytes: Buffer.byteLength(bytes),
      evictedBlobs: 0,
      evictedBytes: 0,
      unlinkedHardlinks: 1,
    });
    expect(fs.existsSync(aOut)).toBe(false);
    expect(fs.readFileSync(bOut, "utf8")).toBe(bytes);
    expect(fs.readFileSync(cache, "utf8")).toBe(bytes);
    const retainedAfter = fs.statSync(bOut, { bigint: true });
    expect(retainedAfter.ino).toBe(retainedBefore.ino);
    expect(retainedAfter.mode & 0o222n).toBe(0n);
    expect(fs.statSync(cache).mode & 0o222).toBe(0);
    expect(retainedAfter.nlink).toBe(retainedBefore.nlink - 1n);
  });

  test("only the published Current Slot generation protects Source bytes, and a lost selection does not fall back", () => {
    const { run, ingest } = blobFixture(true);
    const previous = ingest("previous", "previous.txt", "old official");
    const current = ingest("current", "current.txt", "new official");
    expect(run(["blob", "push"]).exitCode).toBe(0);
    const select = (pkg: typeof current) => {
      const result = run(["project", "slot", "set", "official", pkg.pkgId, "--project", "kangping", "--note", "Approved"]);
      expect(result.exitCode, result.stdout).toBe(0);
      return SlotSetResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).data);
    };
    const first = select(previous);
    const formerGeneration = fs.realpathSync(first.slotDir);
    const active = select(current);
    expect(fs.existsSync(path.join(formerGeneration, "slot.yaml"))).toBe(true);
    const prune = () => BlobPruneResultSchema.parse(CliEnvelopeSchema.parse(
      JSON.parse(run(["blob", "prune", "--budget", "0B"]).stdout),
    ).data);
    expect(prune()).toMatchObject({
      status: "partial", evictedBlobs: 1, unlinkedHardlinks: 1,
      protectedBlobCount: 1, protectedBytes: 12, overBudgetBytes: 12,
    });
    expect(fs.existsSync(previous.local)).toBe(false);
    expect(fs.existsSync(previous.out)).toBe(false);

    const activePointer = path.resolve(path.dirname(active.slotDir), fs.readlinkSync(active.slotDir));
    if (process.platform === "win32") fs.rmdirSync(activePointer);
    else fs.unlinkSync(activePointer);
    const outcome = prune();
    expect(outcome).toMatchObject({
      status: "partial", evictedBlobs: 0, unlinkedHardlinks: 0,
      protectedBlobCount: 0, overBudgetBytes: 12,
    });
    expect(outcome.advisories.join(" ")).toContain("No exact published Current Slot selection");
    expect(fs.readFileSync(current.local, "utf8")).toBe("new official");
    expect(fs.readFileSync(current.out, "utf8")).toBe("new official");
    expect(fs.existsSync(activePointer)).toBe(false);
    expect(fs.existsSync(active.slotYamlPath)).toBe(false);
  });

  test.each(["mirror-proof", "actual-unlink"])("a concurrent Current Slot promotion at %s is serialized with prune", (boundary) => {
    const { tmp, config, hdd, run, ingest } = blobFixture(true);
    const source = ingest("publish-race", "race.txt", "keep when official");
    expect(run(["blob", "push"]).exitCode).toBe(0);
    if (hdd === undefined) throw new Error("Expected the isolated removable mirror fixture.");
    const witness = path.join(tmp, "promotion.json");
    const command = [process.execPath, CLI_ENTRY, "project", "slot", "set", "official", source.pkgId,
      "--project", "kangping", "--note", "Concurrent promotion", "--config", config, "--json"];
    fs.appendFileSync(hdd.options.preload, `
      import fs from "node:fs";
      const promote = () => {
        const child = Bun.spawnSync(${JSON.stringify(command)}, { cwd: ${JSON.stringify(tmp)}, stdout: "pipe", stderr: "pipe" });
        fs.writeFileSync(${JSON.stringify(witness)}, child.stdout);
      };
      if (${JSON.stringify(boundary)} === "mirror-proof") {
        const open = fs.openSync, close = fs.closeSync;
        let mirrorFd;
        fs.openSync = (file, ...args) => {
          const fd = open(file, ...args);
          if (file === ${JSON.stringify(source.remote)}) mirrorFd = fd;
          return fd;
        };
        fs.closeSync = (fd) => {
          close(fd);
          if (fd === mirrorFd) {
            mirrorFd = undefined;
            promote();
          }
        };
      } else {
        const unlink = fs.unlinkSync;
        fs.unlinkSync = (file) => {
          if (file === ${JSON.stringify(source.out)}) promote();
          return unlink(file);
        };
      }
    `);
    const pruned = run(["blob", "prune", "--budget", "0B"]);
    expect(pruned.exitCode).toBe(0);
    const outcome = BlobPruneResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(pruned.stdout)).data);
    const promotion = CliEnvelopeSchema.parse(JSON.parse(fs.readFileSync(witness, "utf8")));
    if (boundary === "mirror-proof") {
      expect(promotion.ok, promotion.error?.message).toBe(true);
      expect(outcome).toMatchObject({ status: "partial", evictedBlobs: 0, unlinkedHardlinks: 0, protectedBlobCount: 1 });
      expect(fs.readFileSync(source.local, "utf8")).toBe("keep when official");
      expect(fs.readFileSync(source.out, "utf8")).toBe("keep when official");
    } else {
      expect(promotion.error?.code).toBe("WRITE_LOCK_BUSY");
      expect(outcome).toMatchObject({ status: "pruned", evictedBlobs: 1, unlinkedHardlinks: 1 });
      expect(fs.existsSync(source.local)).toBe(false);
      expect(fs.existsSync(source.out)).toBe(false);
    }
  }, 15_000);

  test.each(["cache-root", "root-link", "shard-link", "blob-hardlink"])(
    "a %s mirror alias cannot claim sync or authorize pruning the only local copy",
    (alias) => {
      const tmp = makeTempDir();
      const workdirsRoot = path.join(tmp, "workdirs");
      const cacheRoot = path.join(workdirsRoot, ".wpkg-blobs");
      const mountRoot = alias === "cache-root" ? cacheRoot : path.join(tmp, "mirror");
      const mirror = alias === "root-link" ? path.join(mountRoot, "wpkg-blobs") : mountRoot;
      const uuid = crypto.randomUUID();
      const config = writeTempConfig(tmp, {
        defaultRoot: workdirsRoot,
        mirrors: { rustfsRoot: path.join(tmp, "offline"), removableHdds: [{ mirror_uuid: uuid }] },
      });
      const caseDir = setupCase(tmp, "kangping", "only-copy", config);
      const source = path.join(tmp, "reading.txt");
      const bytes = "read-only Source bytes\n";
      fs.writeFileSync(source, bytes);
      const ingest = runWpkg(
        ["pkg", "ingest", "reading", "--from", source, "--case", caseDir, "--json", "--config", config],
        { cwd: tmp },
      );
      expect(ingest.exitCode).toBe(0);
      const data = IngestResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(ingest.stdout)).data);
      const hex = data.manifest.outputs[0]!.sha256.slice("sha256:".length);
      const rel = path.join("sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
      const blob = path.join(cacheRoot, rel);
      const shard = path.join(mirror, "sha256");
      const dirLink = process.platform === "win32" ? "junction" : "dir";
      fs.mkdirSync(mountRoot, { recursive: true });
      if (alias === "root-link") {
        fs.symlinkSync(cacheRoot, mirror, dirLink);
      } else if (alias === "shard-link") {
        fs.mkdirSync(mirror, { recursive: true });
        fs.symlinkSync(path.join(cacheRoot, "sha256"), shard, dirLink);
      } else if (alias === "blob-hardlink") {
        const target = path.join(mirror, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.linkSync(blob, target);
      }
      fs.unlinkSync(source);
      fs.writeFileSync(path.join(mountRoot, ".wpkg-mirror.json"), JSON.stringify({
        schema: "wpkg-mirror/v5", mirror_uuid: uuid,
      }));
      const mounted = mountOptions(tmp, [{ mountRoot, uuid }]);

      const status = runWpkg(["blob", "status", "--json", "--config", config], mounted);
      expect(status.exitCode).toBe(0);
      expect(BlobStatusResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(status.stdout)).data).unsyncedBlobCount).toBeNull();
      const prune = runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", config], mounted);
      if (alias === "blob-hardlink") {
        // An extra inode link is visibly unreclaimable, even before mirror proof.
        expect(prune.exitCode).toBe(0);
        expect(BlobPruneResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(prune.stdout)).data)).toMatchObject({
          status: "partial", evictedBlobs: 0, unlinkedHardlinks: 0,
          advisories: [expect.stringContaining("shared cache blob")],
        });
      } else {
        expect(prune.exitCode).toBe(3);
        expect(CliEnvelopeSchema.parse(JSON.parse(prune.stdout)).error?.code).toBe("PRUNE_UNMIRRORED_REFUSED");
      }
      expect(fs.readFileSync(blob, "utf8")).toBe(bytes);
      expect(fs.readFileSync(path.join(data.storeDir, "out", "reading.txt"), "utf8")).toBe(bytes);
      expect(fs.statSync(blob).mode & 0o222).toBe(0);
    },
  );

  test.each(["cache", "out", "missing-out"])("prune checks all %s candidates before unlinking the oldest one", (target) => {
    const { tmp, caseDir, run, ingest } = blobFixture(true);
    const first = ingest("a-source", "a.txt", "first Source entry");
    const later = ingest("z-source", "nested/z.txt", "last Source entry");
    expect(run(["blob", "push", caseDir]).exitCode).toBe(0);
    const early = new Date("2021-01-01T00:00:00Z");
    const late = new Date("2022-01-01T00:00:00Z");
    fs.utimesSync(first.local, early, early);
    fs.utimesSync(later.local, late, late);
    let frozen: string;
    if (target === "cache") {
      frozen = path.dirname(later.local);
      fs.writeFileSync(path.join(frozen, "workdir-dag.yaml"), "format: 4\n");
    } else {
      frozen = makeFrozenTree(tmp);
      const nested = path.dirname(later.out);
      if (target === "missing-out") {
        fs.chmodSync(later.out, 0o666);
        fs.unlinkSync(later.out);
      }
      fs.renameSync(nested, path.join(frozen, "nested"));
      fs.symlinkSync(path.join(frozen, "nested"), nested, dirLink);
    }

    const result = run(["blob", "prune", "--case", caseDir, "--budget", "0B"]);
    expect(result.exitCode).toBe(2);
    expect(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
    expect(fs.readFileSync(first.out, "utf8")).toBe("first Source entry");
    expect(fs.readFileSync(first.local, "utf8")).toBe("first Source entry");
    if (target === "missing-out") {
      expect(fs.existsSync(later.out)).toBe(false);
    } else {
      expect(fs.readFileSync(later.out, "utf8")).toBe("last Source entry");
    }
    expect(fs.readFileSync(later.local, "utf8")).toBe("last Source entry");
  });

  test.each(["verified-copy", "changed-copy", "changed-hardlink", "outside-link"])(
    "prune removes only verified in-scope bytes (%s)",
    (variant) => {
      const { tmp, run, ingest } = blobFixture(true);
      const data = ingest("raw", "nested/data.bin", "source bytes");
      expect(run(["blob", "push"]).exitCode).toBe(0);
      let expected = "source bytes";
      let materialization = data.out;
      if (variant === "outside-link") {
        const outside = path.join(tmp, "unmanaged");
        fs.renameSync(path.dirname(data.out), outside);
        fs.symlinkSync(outside, path.dirname(data.out), dirLink);
        materialization = path.join(outside, path.basename(data.out));
      } else {
        fs.chmodSync(data.out, 0o666);
        if (variant !== "changed-hardlink") fs.unlinkSync(data.out);
        if (variant !== "verified-copy") expected = "edited bytes";
        fs.writeFileSync(data.out, expected);
      }

      const result = run(["blob", "prune", "--budget", "0B"]);
      expect(result.exitCode).toBe(0);
      const outcome = BlobPruneResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).data);
      expect(fs.readFileSync(data.remote, "utf8")).toBe("source bytes");
      if (variant === "verified-copy") {
        expect(outcome).toMatchObject({ status: "pruned", evictedBlobs: 1, unlinkedHardlinks: 1 });
        expect(fs.existsSync(data.out)).toBe(false);
        expect(fs.existsSync(data.local)).toBe(false);
      } else {
        expect(outcome).toMatchObject({ status: "partial", evictedBlobs: 0, unlinkedHardlinks: 0, dehydratedPackages: [] });
        expect(outcome.advisories.join(" ")).toContain("Retained");
        expect(fs.readFileSync(materialization, "utf8")).toBe(expected);
        expect(fs.readFileSync(data.local, "utf8")).toBe(variant === "changed-hardlink" ? expected : "source bytes");
      }
    },
  );
});

describe("wpkg blob pull and rehydratePackageIfNeeded", () => {
  test("pulls dehydrated Source packages by pkg_ref or Case from priority online mirrors, restores 0444 hardlinks, and fails exit 3 offline", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const rustfsMount = path.join(tmp, "rustfs-mounted");
    const rustfsRoot = path.join(rustfsMount, "wpkg-blobs");
    const hddMount = path.join(tmp, "hdd-backup");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    fs.mkdirSync(rustfsMount, { recursive: true });
    fs.mkdirSync(hddMount, { recursive: true });

    const hddUuid = "99999999-8888-7777-6666-555555555555";
    fs.writeFileSync(
      path.join(hddMount, ".wpkg-mirror.json"),
      JSON.stringify({ schema: "wpkg-mirror/v5", mirror_uuid: hddUuid, label: "HDD-2" }),
      "utf8",
    );

    const configObj = {
      defaultRoot: workdirsRoot,
      blobCache: { budgetBytes: 1024 * 1024 },
      mirrors: {
        rustfsRoot,
        removableHdds: [{ mirror_uuid: hddUuid, label: "HDD-2" }],
      },
    };
    const configPath = writeTempConfig(tmp, configObj);
    const caseDir = setupCase(tmp, "kangping", "rehydrate-case", configPath);

    const nestedSrc = path.join(tmp, "nested-src");
    fs.mkdirSync(path.join(nestedSrc, "sub"), { recursive: true });
    fs.writeFileSync(path.join(nestedSrc, "root.txt"), "root-bytes-123", "utf8");
    fs.writeFileSync(path.join(nestedSrc, "sub", "a.csv"), "k,v\nx,42\n", "utf8");

    const singleSrc = path.join(tmp, "single.txt");
    fs.writeFileSync(singleSrc, "single-source-bytes", "utf8");

    const hddOnline = mountOptions(tmp, [{ mountRoot: hddMount, uuid: hddUuid }]);
    const pkg1Data = IngestResultSchema.parse(CliEnvelopeSchema.parse(
      JSON.parse(
        runWpkg(["pkg", "ingest", "pkg-one", "--from", nestedSrc, "--case", caseDir, "--json", "--config", configPath], hddOnline).stdout,
      ),
    ).data);

    const pkg2Data = IngestResultSchema.parse(CliEnvelopeSchema.parse(
      JSON.parse(
        runWpkg(["pkg", "ingest", "pkg-two", "--from", singleSrc, "--case", caseDir, "--json", "--config", configPath], hddOnline).stdout,
      ),
    ).data);
    expect(runWpkg(["blob", "push", caseDir, "--json", "--config", configPath], hddOnline).exitCode).toBe(0);
    const singleHex = pkg2Data.manifest.outputs[0]!.sha256.slice("sha256:".length);
    const mountedBlob = path.join(rustfsRoot, "sha256", singleHex.slice(0, 2), singleHex.slice(2, 4), singleHex);
    fs.mkdirSync(path.dirname(mountedBlob), { recursive: true });
    fs.copyFileSync(singleSrc, mountedBlob);

    // Dehydrate everything
    const pruneRes = runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], hddOnline);
    expect(pruneRes.exitCode).toBe(0);
    expect(fs.existsSync(path.join(pkg1Data.storeDir, "out", "root.txt"))).toBe(false);
    expect(fs.existsSync(path.join(pkg1Data.storeDir, "out", "sub", "a.csv"))).toBe(false);
    expect(fs.existsSync(path.join(pkg2Data.storeDir, "out", "single.txt"))).toBe(false);

    // 1. Offline pull -> Exit 3 MIRROR_OFFLINE (both CLI and helper)
    const pullOfflineRes = runWpkg(["blob", "pull", pkg1Data.dirName, "--json", "--config", configPath], {
      cwd: caseDir,
      env: { WPKG_MIRROR_SCAN_DIRS: "" },
    });
    expect(pullOfflineRes.exitCode).toBe(3);
    expect(CliEnvelopeSchema.parse(JSON.parse(pullOfflineRes.stdout)).error?.code).toBe("MIRROR_OFFLINE");
    expect(() =>
      rehydratePackageIfNeeded(workdirsRoot, pkg1Data.storeDir, configObj, { WPKG_MIRROR_SCAN_DIRS: "" }),
    ).toThrow();

    // 2. Frozen v1-v4 refusal on blob pull
    const frozenDir = path.join(tmp, "legacy-v4-pull");
    fs.mkdirSync(frozenDir, { recursive: true });
    fs.writeFileSync(path.join(frozenDir, "workdir-dag.yaml"), "format: 4\n", "utf8");
    const pullFrozenRes = runWpkg(["blob", "pull", frozenDir, "--json", "--config", configPath], {
      cwd: tmp,
      env: { WPKG_MIRROR_SCAN_DIRS: "" },
    });
    expect(pullFrozenRes.exitCode).toBe(2);

    // 3. HDD-only online: pull pkg1 by short pkgId prefix from outside caseDir
    const short12 = pkg1Data.pkgId.slice("sha256:".length, "sha256:".length + 12);
    const pullPkg1Res = runWpkg(["blob", "pull", short12, "--json", "--config", configPath], hddOnline);
    expect(pullPkg1Res.exitCode).toBe(0);
    const pullPkg1Data = BlobPullResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(pullPkg1Res.stdout)).data);
    expect(pullPkg1Data.pulledBlobs).toBe(2);
    expect(pullPkg1Data.linkedFiles).toBe(2);

    const restoredRoot = path.join(pkg1Data.storeDir, "out", "root.txt");
    const restoredSub = path.join(pkg1Data.storeDir, "out", "sub", "a.csv");
    expect(fs.readFileSync(restoredRoot, "utf8")).toBe("root-bytes-123");
    expect(fs.readFileSync(restoredSub, "utf8")).toBe("k,v\nx,42\n");

    const rootOutEntry = pkg1Data.manifest.outputs.find((o) => o.path === "root.txt")!;
    const rootHex = rootOutEntry.sha256.slice("sha256:".length);
    const rootBlobPath = path.join(workdirsRoot, ".wpkg-blobs", "sha256", rootHex.slice(0, 2), rootHex.slice(2, 4), rootHex);
    const restoredStat = fs.statSync(restoredRoot);
    const blobStat = fs.statSync(rootBlobPath);
    expect(restoredStat.ino).toBe(blobStat.ino);
    expect(restoredStat.mode & 0o222).toBe(0);
    expect(blobStat.mode & 0o222).toBe(0);

    // pkg2 is still dehydrated
    expect(fs.existsSync(path.join(pkg2Data.storeDir, "out", "single.txt"))).toBe(false);

    // 4. Bring rustfs online too and pull entire Case -> restores pkg2, idempotently keeps pkg1
    fs.writeFileSync(path.join(rustfsMount, ".keep"), "", "utf8");
    const pullCaseRes = runWpkg(["blob", "pull", caseDir, "--json", "--config", configPath], hddOnline);
    expect(pullCaseRes.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(pkg2Data.storeDir, "out", "single.txt"), "utf8")).toBe(
      "single-source-bytes",
    );

    const stFinal = BlobStatusResultSchema.parse(CliEnvelopeSchema.parse(
      JSON.parse(runWpkg(["blob", "status", "--json", "--config", configPath], hddOnline).stdout),
    ).data);
    expect(stFinal.dehydratedPackageCount).toBe(0);
    expect(stFinal.dehydratedFileCount).toBe(0);

    // 5. Direct helper rehydratePackageIfNeeded after prune
    expect(
      runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], hddOnline).exitCode,
    ).toBe(0);
    expect(fs.existsSync(path.join(pkg2Data.storeDir, "out", "single.txt"))).toBe(false);
    const helperRes = rehydratePackageIfNeeded(workdirsRoot, pkg2Data.storeDir, configObj, { WPKG_MIRROR_SCAN_DIRS: "" });
    expect(helperRes.pulledBlobs).toBe(1);
    expect(helperRes.linkedFiles).toBe(1);
    expect(fs.readFileSync(path.join(pkg2Data.storeDir, "out", "single.txt"), "utf8")).toBe(
      "single-source-bytes",
    );
  });

  test.each(["cache", "out"])("pull preflights later missing %s paths across the entire requested Case", (target) => {
    const { tmp, caseDir, run, ingest } = blobFixture(true);
    const first = ingest("a-source", "a.txt", "first Source entry");
    const later = ingest("z-source", "nested/z.txt", "last Source entry");
    expect(run(["blob", "push", caseDir]).exitCode).toBe(0);
    expect(run(["blob", "prune", "--budget", "0B"]).exitCode).toBe(0);
    const frozen = makeFrozenTree(tmp);
    const missingParent = target === "cache" ? path.dirname(later.local) : path.dirname(later.out);
    fs.rmdirSync(missingParent);
    fs.symlinkSync(frozen, missingParent, dirLink);

    const result = run(["blob", "pull", caseDir]);
    expect(result.exitCode).toBe(2);
    expect(CliEnvelopeSchema.parse(JSON.parse(result.stdout)).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
    expect(fs.existsSync(first.out)).toBe(false);
    expect(fs.existsSync(first.local)).toBe(false);
    expect(fs.existsSync(later.out)).toBe(false);
    expect(fs.existsSync(later.local)).toBe(false);
    expect(fs.readdirSync(frozen)).toEqual(["workdir-dag.yaml"]);
  });

  test("pull skips frozen packages in ID scans and refuses direct Store names and paths", () => {
    const { run, ingest } = blobFixture(true);
    const data = ingest("raw", "data.bin", "source bytes");
    expect(run(["blob", "push"]).exitCode).toBe(0);
    expect(run(["blob", "prune", "--budget", "0B"]).exitCode).toBe(0);
    fs.writeFileSync(path.join(data.storeDir, "workdir-dag.yaml"), "format: 4\n");

    const scan = run(["blob", "pull", data.pkgId]);
    expect(scan.exitCode).toBe(3);
    expect(CliEnvelopeSchema.parse(JSON.parse(scan.stdout)).error?.code).toBe("PKG_NOT_FOUND");
    for (const target of [data.dirName, data.storeDir]) {
      const direct = run(["blob", "pull", target]);
      expect(direct.exitCode).toBe(2);
      expect(CliEnvelopeSchema.parse(JSON.parse(direct.stdout)).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
    }
    expect(fs.existsSync(data.out)).toBe(false);
    expect(fs.existsSync(data.local)).toBe(false);
  });

  test("prune and pull can still read an intact mirror in a frozen tree without writing to it", () => {
    const { mirror, run, ingest } = blobFixture(true);
    const data = ingest("raw", "data.bin", "source bytes");
    expect(run(["blob", "push"]).exitCode).toBe(0);
    fs.writeFileSync(path.join(mirror, "workdir-dag.yaml"), "format: 4\n");
    const before = fs.statSync(data.remote);

    expect(run(["blob", "prune", "--budget", "0B"]).exitCode).toBe(0);
    expect(fs.existsSync(data.out)).toBe(false);
    expect(run(["blob", "pull", data.pkgId]).exitCode).toBe(0);
    expect(fs.readFileSync(data.out, "utf8")).toBe("source bytes");
    expect(fs.statSync(data.remote).mtimeMs).toBe(before.mtimeMs);
    expect(fs.readFileSync(data.remote, "utf8")).toBe("source bytes");
    expect(fs.readFileSync(path.join(mirror, "workdir-dag.yaml"), "utf8")).toBe("format: 4\n");
  });
});



