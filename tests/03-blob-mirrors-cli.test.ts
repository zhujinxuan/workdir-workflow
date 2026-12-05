import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rehydratePackageIfNeeded } from "../src/core/blobs.ts";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import {
  BlobCacheConfigSchema,
  DEFAULT_BLOB_CACHE_BUDGET_BYTES,
  MirrorConfigSchema,
  MirrorMarkerSchema,
  WpkgConfigSchema,
} from "../src/schemas/config.ts";
import { PackageManifestSchema } from "../src/schemas/package.ts";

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
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    TZ: "UTC",
    ...options.env,
  };
  const proc = Bun.spawnSync(["bun", CLI_ENTRY, ...args], {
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
  const data = env.data as { caseDir: string };
  return data.caseDir;
}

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

describe("mirror config schemas and opportunistic ingest mirror sync", () => {
  test("strict Zod schemas validate mirror config, rustfsKeepPath, mirror markers, and repo wpkg.config.json", () => {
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

    const repoConfigRaw = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "wpkg.config.json"), "utf8"),
    );
    expect(WpkgConfigSchema.parse(repoConfigRaw).defaultRoot.length).toBeGreaterThan(0);
  });

  test("ingest succeeds offline with advisory, then online ingest pushes to simulated rustfs + UUID HDD idempotently without mutating manifest.json", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const rustfsMount = path.join(tmp, "rustfs-mounted");
    const rustfsRoot = path.join(rustfsMount, "wpkg-blobs");
    const hddMount = path.join(tmp, "hdd-volume-a");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    fs.mkdirSync(rustfsMount, { recursive: true });
    fs.mkdirSync(hddMount, { recursive: true });

    const hddUuid = "11111111-2222-3333-4444-555555555555";
    fs.writeFileSync(
      path.join(hddMount, ".wpkg-mirror.json"),
      JSON.stringify({ schema: "wpkg-mirror/v5", mirror_uuid: hddUuid, label: "Survey HDD" }),
      "utf8",
    );

    const configPath = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      mirrors: {
        rustfsRoot,
        removableHdds: [{ mirror_uuid: hddUuid, label: "Survey HDD" }],
      },
    });

    const caseA = setupCase(tmp, "kangping", "offline-ingest", configPath);
    const caseB = setupCase(tmp, "kangping", "online-ingest", configPath);

    const rawFile = path.join(tmp, "input", "wind.csv");
    fs.mkdirSync(path.dirname(rawFile), { recursive: true });
    fs.writeFileSync(rawFile, "ts,ws\n2026-01-01T00:00:00Z,8.1\n", "utf8");

    // 1. Offline ingest (no .keep on rustfs, WPKG_MIRROR_SCAN_DIRS empty)
    const offlineRes = runWpkg(
      ["pkg", "ingest", "wind-raw", "--from", rawFile, "--case", caseA, "--json", "--config", configPath],
      { cwd: tmp, env: { WPKG_MIRROR_SCAN_DIRS: "" } },
    );
    expect(offlineRes.exitCode).toBe(0);
    const offlineEnv = CliEnvelopeSchema.parse(JSON.parse(offlineRes.stdout));
    expect(offlineEnv.ok).toBe(true);
    expect(offlineEnv.advisories?.some((a) => a.toLowerCase().includes("mirror") || a.toLowerCase().includes("offline"))).toBe(true);

    const offlineData = offlineEnv.data as {
      pkgId: string;
      storeDir: string;
      manifest: { outputs: Array<{ sha256: string; size: number }> };
    };
    const hex = offlineData.manifest.outputs[0]!.sha256.slice("sha256:".length);
    const mirrorRel = path.join("sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
    expect(fs.existsSync(path.join(rustfsRoot, mirrorRel))).toBe(false);
    expect(fs.existsSync(path.join(hddMount, mirrorRel))).toBe(false);
    const offlineManifestRaw = fs.readFileSync(path.join(offlineData.storeDir, "manifest.json"), "utf8");

    // 2. Online ingest (create .keep for rustfs + expose hddMount via WPKG_MIRROR_SCAN_DIRS)
    fs.writeFileSync(path.join(rustfsMount, ".keep"), "", "utf8");
    const onlineRes = runWpkg(
      ["pkg", "ingest", "wind-raw", "--from", rawFile, "--case", caseB, "--json", "--config", configPath],
      { cwd: tmp, env: { WPKG_MIRROR_SCAN_DIRS: hddMount } },
    );
    expect(onlineRes.exitCode).toBe(0);
    const onlineEnv = CliEnvelopeSchema.parse(JSON.parse(onlineRes.stdout));
    expect(onlineEnv.advisories ?? []).toHaveLength(0);

    const onlineData = onlineEnv.data as { pkgId: string; storeDir: string };
    expect(onlineData.pkgId).toBe(offlineData.pkgId);
    const rustfsBlobPath = path.join(rustfsRoot, mirrorRel);
    const hddBlobPath = path.join(hddMount, mirrorRel);
    expect(fs.existsSync(rustfsBlobPath)).toBe(true);
    expect(fs.existsSync(hddBlobPath)).toBe(true);
    expect(fs.readFileSync(rustfsBlobPath, "utf8")).toBe("ts,ws\n2026-01-01T00:00:00Z,8.1\n");
    expect(fs.readFileSync(hddBlobPath, "utf8")).toBe("ts,ws\n2026-01-01T00:00:00Z,8.1\n");

    // manifest.json pkg_id and identity are identical and never mutated with mirror metadata
    const onlineManifest = PackageManifestSchema.parse(
      JSON.parse(fs.readFileSync(path.join(onlineData.storeDir, "manifest.json"), "utf8")),
    );
    const offlineManifest = PackageManifestSchema.parse(JSON.parse(offlineManifestRaw));
    expect(onlineManifest.pkg_id).toBe(offlineManifest.pkg_id);
    expect(onlineManifest.hashes).toEqual(offlineManifest.hashes);
    expect(onlineManifest.extensions).toBeUndefined();

    // 3. Idempotent skip when re-ingesting with existing mirror blob (mtime preserved)
    const oldTime = new Date("2022-05-01T00:00:00Z");
    fs.utimesSync(rustfsBlobPath, oldTime, oldTime);
    const caseC = setupCase(tmp, "kangping", "idempotent-ingest", configPath);
    const res3 = runWpkg(
      ["pkg", "ingest", "wind-raw", "--from", rawFile, "--case", caseC, "--json", "--config", configPath],
      { cwd: tmp, env: { WPKG_MIRROR_SCAN_DIRS: hddMount } },
    );
    expect(res3.exitCode).toBe(0);
    expect(Math.abs(fs.statSync(rustfsBlobPath).mtimeMs - oldTime.getTime())).toBeLessThan(2000);
  });
});

describe("wpkg blob status and wpkg blob push", () => {
  test("blob status reports cache usage, mirrors, unsynced count; blob push fails offline (exit 3) and syncs scoped/global blobs online", () => {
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
    const stOffline = CliEnvelopeSchema.parse(JSON.parse(stOfflineRes.stdout)).data as {
      localBlobCount: number;
      localBytes: number;
      budgetBytes: number;
      onlineMirrorCount: number;
      unsyncedBlobCount: number;
      dehydratedPackageCount: number;
      mirrors: Array<{ kind: string; id: string; online: boolean }>;
    };
    expect(stOffline.localBlobCount).toBe(2);
    expect(stOffline.localBytes).toBe(
      Buffer.byteLength("kangping-blob-bytes") + Buffer.byteLength("dingyuan-blob-bytes"),
    );
    expect(stOffline.budgetBytes).toBe(4096);
    expect(stOffline.onlineMirrorCount).toBe(0);
    expect(stOffline.unsyncedBlobCount).toBe(2);
    expect(stOffline.dehydratedPackageCount).toBe(0);
    expect(stOffline.mirrors.map((m) => m.online)).toEqual([false, false]);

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
    const envWithHdd = { WPKG_MIRROR_SCAN_DIRS: `${strangerMount}${path.delimiter}${hddMount}` };
    const pushProjectRes = runWpkg(["blob", "push", "kangping", "--json", "--config", configPath], {
      cwd: tmp,
      env: envWithHdd,
    });
    expect(pushProjectRes.exitCode).toBe(0);
    const pushProjectData = CliEnvelopeSchema.parse(JSON.parse(pushProjectRes.stdout)).data as {
      copiedBlobs: number;
      skippedBlobs: number;
      scannedBlobs: number;
    };
    expect(pushProjectData.scannedBlobs).toBe(1);
    expect(pushProjectData.copiedBlobs).toBe(1);

    // Status now shows HDD online, rustfs offline, 1 unsynced blob (dingyuan)
    const stPartial = CliEnvelopeSchema.parse(
      JSON.parse(
        runWpkg(["blob", "status", "--json", "--config", configPath], { cwd: tmp, env: envWithHdd }).stdout,
      ),
    ).data as {
      onlineMirrorCount: number;
      unsyncedBlobCount: number;
      mirrors: Array<{ kind: string; online: boolean }>;
    };
    expect(stPartial.onlineMirrorCount).toBe(1);
    expect(stPartial.unsyncedBlobCount).toBe(1);
    expect(stPartial.mirrors.find((m) => m.kind === "hdd")?.online).toBe(true);
    expect(stPartial.mirrors.find((m) => m.kind === "rustfs")?.online).toBe(false);

    // Bring rustfs online too and run global push -> copies kp to rustfs + dy to both rustfs and hdd
    fs.writeFileSync(path.join(rustfsMount, ".keep"), "", "utf8");
    const pushAllRes = runWpkg(["blob", "push", "--json", "--config", configPath], {
      cwd: tmp,
      env: envWithHdd,
    });
    expect(pushAllRes.exitCode).toBe(0);
    const pushAllData = CliEnvelopeSchema.parse(JSON.parse(pushAllRes.stdout)).data as {
      scannedBlobs: number;
      copiedBlobs: number;
      skippedBlobs: number;
    };
    expect(pushAllData.scannedBlobs).toBe(2);
    expect(pushAllData.copiedBlobs).toBe(3); // kp->rustfs (1) + dy->rustfs (1) + dy->hdd (1)
    expect(pushAllData.skippedBlobs).toBe(1); // kp->hdd already synced

    // Status now 0 unsynced
    const stSynced = CliEnvelopeSchema.parse(
      JSON.parse(
        runWpkg(["blob", "status", "--json", "--config", configPath], { cwd: tmp, env: envWithHdd }).stdout,
      ),
    ).data as { onlineMirrorCount: number; unsyncedBlobCount: number };
    expect(stSynced.onlineMirrorCount).toBe(2);
    expect(stSynced.unsyncedBlobCount).toBe(0);
  });
});

describe("wpkg blob prune (safe LRU dehydration and hard mirror verification)", () => {
  test("hard-refuses evicting un-mirrored or corrupt-mirror blobs (exit 3) and rejects invalid --budget (exit 2)", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const rustfsMount = path.join(tmp, "rustfs-mounted");
    const rustfsRoot = path.join(rustfsMount, "wpkg-blobs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    fs.mkdirSync(rustfsMount, { recursive: true });

    const configPath = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      blobCache: { budgetBytes: 10 },
      mirrors: { rustfsRoot },
    });
    const caseDir = setupCase(tmp, "kangping", "prune-safety", configPath);

    const rawFile = path.join(tmp, "payload.bin");
    fs.writeFileSync(rawFile, "0123456789abcdef0123456789abcdef", "utf8"); // 32 bytes > 10B budget

    const ingestRes = runWpkg(
      ["pkg", "ingest", "raw-data", "--from", rawFile, "--case", caseDir, "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(ingestRes.exitCode).toBe(0);
    const ingestData = CliEnvelopeSchema.parse(JSON.parse(ingestRes.stdout)).data as {
      storeDir: string;
      manifest: { outputs: Array<{ sha256: string }> };
    };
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

    // 3. Online mirror, but mirror blob is missing -> Exit 3 PRUNE_UNMIRRORED_REFUSED
    fs.writeFileSync(path.join(rustfsMount, ".keep"), "", "utf8");
    const missingMirrorPrune = runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], {
      cwd: tmp,
    });
    expect(missingMirrorPrune.exitCode).toBe(3);
    expect(CliEnvelopeSchema.parse(JSON.parse(missingMirrorPrune.stdout)).error?.code).toBe(
      "PRUNE_UNMIRRORED_REFUSED",
    );
    expect(fs.existsSync(localBlobPath)).toBe(true);
    expect(fs.existsSync(outFilePath)).toBe(true);

    // 4. Online mirror, but mirror blob is tampered/corrupt (same length, wrong bytes) -> Exit 3
    const mirrorBlobPath = path.join(rustfsRoot, "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
    fs.mkdirSync(path.dirname(mirrorBlobPath), { recursive: true });
    fs.writeFileSync(mirrorBlobPath, "X".repeat(32), "utf8");
    const corruptMirrorPrune = runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], {
      cwd: tmp,
    });
    expect(corruptMirrorPrune.exitCode).toBe(3);
    expect(CliEnvelopeSchema.parse(JSON.parse(corruptMirrorPrune.stdout)).error?.code).toBe(
      "PRUNE_UNMIRRORED_REFUSED",
    );
    expect(fs.existsSync(localBlobPath)).toBe(true);
    expect(fs.existsSync(outFilePath)).toBe(true);
  });

  test("evicts oldest-atime/mtime mirrored blobs to satisfy budget, dehydrating Source out/ while preserving metadata and respecting --case", () => {
    const tmp = makeTempDir();
    const workdirsRoot = path.join(tmp, "workdirs");
    const rustfsMount = path.join(tmp, "rustfs-mounted");
    const rustfsRoot = path.join(rustfsMount, "wpkg-blobs");
    fs.mkdirSync(workdirsRoot, { recursive: true });
    fs.mkdirSync(rustfsMount, { recursive: true });
    fs.writeFileSync(path.join(rustfsMount, ".keep"), "", "utf8");

    const configPath = writeTempConfig(tmp, {
      defaultRoot: workdirsRoot,
      blobCache: { budgetBytes: 150 },
      mirrors: { rustfsRoot },
    });
    const caseA = setupCase(tmp, "kangping", "case-lru-a", configPath);
    const caseB = setupCase(tmp, "kangping", "case-lru-b", configPath);

    const oldFile = path.join(tmp, "old.dat");
    const newFile = path.join(tmp, "new.dat");
    const unmirroredFile = path.join(tmp, "unmirrored.dat");
    fs.writeFileSync(oldFile, "A".repeat(100), "utf8");
    fs.writeFileSync(newFile, "B".repeat(100), "utf8");
    fs.writeFileSync(unmirroredFile, "C".repeat(50), "utf8");

    // Ingest oldFile & newFile while mirror is online
    const oldRes = CliEnvelopeSchema.parse(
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
          { cwd: tmp },
        ).stdout,
      ),
    ).data as { storeDir: string; manifest: { outputs: Array<{ sha256: string }> } };

    const newRes = CliEnvelopeSchema.parse(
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
          { cwd: tmp },
        ).stdout,
      ),
    ).data as { storeDir: string; manifest: { outputs: Array<{ sha256: string }> } };

    // Ingest unmirroredFile with mirror offline (.keep removed temporarily)
    fs.unlinkSync(path.join(rustfsMount, ".keep"));
    const unmirroredRes = CliEnvelopeSchema.parse(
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
    ).data as { storeDir: string; manifest: { outputs: Array<{ sha256: string }> } };
    fs.writeFileSync(path.join(rustfsMount, ".keep"), "", "utf8");

    const hexOf = (d: { manifest: { outputs: Array<{ sha256: string }> } }) =>
      d.manifest.outputs[0]!.sha256.slice("sha256:".length);
    const blobPathOf = (hex: string) =>
      path.join(workdirsRoot, ".wpkg-blobs", "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);

    const oldBlob = blobPathOf(hexOf(oldRes));
    const newBlob = blobPathOf(hexOf(newRes));
    const unmirroredBlob = blobPathOf(hexOf(unmirroredRes));

    // Set oldest atime/mtime on unmirroredBlob (2020), middle on oldBlob (2023), newest on newBlob (2026)
    fs.utimesSync(unmirroredBlob, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    fs.utimesSync(oldBlob, new Date("2023-01-01T00:00:00Z"), new Date("2023-01-01T00:00:00Z"));
    fs.utimesSync(newBlob, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));

    // Prune with config budget (150B): total is 250B -> must skip unmirroredBlob (50B), evict oldBlob (100B) leaving 150B <= 150B, keep newBlob (100B)!
    const pruneRes = runWpkg(["blob", "prune", "--json", "--config", configPath], { cwd: tmp });
    expect(pruneRes.exitCode).toBe(0);
    const pruneData = CliEnvelopeSchema.parse(JSON.parse(pruneRes.stdout)).data as {
      evictedBlobs: number;
      evictedBytes: number;
      remainingBytes: number;
      blockedUnmirroredCount: number;
      dehydratedPackages: string[];
    };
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
    const stAfter = CliEnvelopeSchema.parse(
      JSON.parse(runWpkg(["blob", "status", "--json", "--config", configPath], { cwd: tmp }).stdout),
    ).data as { dehydratedPackageCount: number; dehydratedFileCount: number; localBytes: number };
    expect(stAfter.dehydratedPackageCount).toBe(1);
    expect(stAfter.dehydratedFileCount).toBe(1);
    expect(stAfter.localBytes).toBe(150);

    // Scoped --case prune on caseB with --budget 0B dehydrates new-src too
    const pruneCaseB = runWpkg(
      ["blob", "prune", "--case", caseB, "--budget", "0B", "--json", "--config", configPath],
      { cwd: tmp },
    );
    expect(pruneCaseB.exitCode).toBe(0);
    expect(fs.existsSync(newBlob)).toBe(false);
    expect(fs.existsSync(path.join(newRes.storeDir, "out", "new.dat"))).toBe(false);
    expect(fs.existsSync(unmirroredBlob)).toBe(true);
  });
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
    fs.writeFileSync(path.join(rustfsMount, ".keep"), "", "utf8");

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

    const envBothOnline = { WPKG_MIRROR_SCAN_DIRS: hddMount };
    const pkg1Data = CliEnvelopeSchema.parse(
      JSON.parse(
        runWpkg(["pkg", "ingest", "pkg-one", "--from", nestedSrc, "--case", caseDir, "--json", "--config", configPath], {
          cwd: tmp,
          env: envBothOnline,
        }).stdout,
      ),
    ).data as {
      pkgId: string;
      dirName: string;
      storeDir: string;
      manifest: { outputs: Array<{ path: string; sha256: string }> };
    };

    const pkg2Data = CliEnvelopeSchema.parse(
      JSON.parse(
        runWpkg(["pkg", "ingest", "pkg-two", "--from", singleSrc, "--case", caseDir, "--json", "--config", configPath], {
          cwd: tmp,
          env: envBothOnline,
        }).stdout,
      ),
    ).data as { pkgId: string; dirName: string; storeDir: string };

    // Dehydrate everything
    const pruneRes = runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], {
      cwd: tmp,
      env: envBothOnline,
    });
    expect(pruneRes.exitCode).toBe(0);
    expect(fs.existsSync(path.join(pkg1Data.storeDir, "out", "root.txt"))).toBe(false);
    expect(fs.existsSync(path.join(pkg1Data.storeDir, "out", "sub", "a.csv"))).toBe(false);
    expect(fs.existsSync(path.join(pkg2Data.storeDir, "out", "single.txt"))).toBe(false);

    // 1. Offline pull -> Exit 3 MIRROR_OFFLINE (both CLI and helper)
    fs.unlinkSync(path.join(rustfsMount, ".keep"));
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
    const pullPkg1Res = runWpkg(["blob", "pull", short12, "--json", "--config", configPath], {
      cwd: tmp,
      env: { WPKG_MIRROR_SCAN_DIRS: hddMount },
    });
    expect(pullPkg1Res.exitCode).toBe(0);
    const pullPkg1Data = CliEnvelopeSchema.parse(JSON.parse(pullPkg1Res.stdout)).data as {
      pulledBlobs: number;
      linkedFiles: number;
      packages: Array<{ pkgId: string }>;
    };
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
    const pullCaseRes = runWpkg(["blob", "pull", caseDir, "--json", "--config", configPath], {
      cwd: tmp,
      env: envBothOnline,
    });
    expect(pullCaseRes.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(pkg2Data.storeDir, "out", "single.txt"), "utf8")).toBe(
      "single-source-bytes",
    );

    const stFinal = CliEnvelopeSchema.parse(
      JSON.parse(runWpkg(["blob", "status", "--json", "--config", configPath], { cwd: tmp, env: envBothOnline }).stdout),
    ).data as { dehydratedPackageCount: number; dehydratedFileCount: number };
    expect(stFinal.dehydratedPackageCount).toBe(0);
    expect(stFinal.dehydratedFileCount).toBe(0);

    // 5. Direct helper rehydratePackageIfNeeded after prune
    expect(
      runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], {
        cwd: tmp,
        env: envBothOnline,
      }).exitCode,
    ).toBe(0);
    expect(fs.existsSync(path.join(pkg2Data.storeDir, "out", "single.txt"))).toBe(false);
    const helperRes = rehydratePackageIfNeeded(workdirsRoot, pkg2Data.storeDir, configObj, envBothOnline);
    expect(helperRes.pulledBlobs).toBe(1);
    expect(helperRes.linkedFiles).toBe(1);
    expect(fs.readFileSync(path.join(pkg2Data.storeDir, "out", "single.txt"), "utf8")).toBe(
      "single-source-bytes",
    );
  });
});



