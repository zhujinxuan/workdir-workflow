import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli", "wpkg.ts");
const LIVE_RUSTFS_MOUNT = path.join(os.homedir(), "rustfs-mounted");
const LIVE_RUSTFS_KEEP = path.join(LIVE_RUSTFS_MOUNT, ".keep");
const HAS_LIVE_RUSTFS = fs.existsSync(LIVE_RUSTFS_KEEP);

function runWpkg(args: readonly string[], cwd: string) {
  const proc = Bun.spawnSync(["bun", CLI_ENTRY, ...args], {
    cwd,
    env: { ...process.env, TZ: "UTC", WPKG_MIRROR_SCAN_DIRS: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString("utf8"),
    stderr: proc.stderr.toString("utf8"),
  };
}

function removeDirSafe(dir: string): void {
  if (!fs.existsSync(dir)) {
    return;
  }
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

describe.if(HAS_LIVE_RUSTFS)("live rustfs mount conformance (isolated experiments/ prefix)", () => {
  test("real ingest -> mirror write -> idempotent skip -> blob prune dehydration -> blob pull byte-exact rehydration", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-live-rustfs-"));
    const ephemeralRustfsPrefix = path.join(
      LIVE_RUSTFS_MOUNT,
      "experiments",
      `wpkg-conformance-${crypto.randomUUID()}`,
    );

    try {
      fs.mkdirSync(ephemeralRustfsPrefix, { recursive: true });
      const workdirsRoot = path.join(tmp, "workdirs");
      fs.mkdirSync(workdirsRoot, { recursive: true });

      const configPath = path.join(tmp, "wpkg.config.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify(
          {
            defaultRoot: workdirsRoot,
            blobCache: { budgetBytes: 1024 * 1024 },
            mirrors: {
              rustfsRoot: ephemeralRustfsPrefix,
              rustfsKeepPath: LIVE_RUSTFS_KEEP,
              removableHdds: [],
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const caseRes1 = runWpkg(
        ["case", "new", "live-one", "--project", "conformance", "--json", "--config", configPath],
        tmp,
      );
      expect(caseRes1.exitCode).toBe(0);
      const case1Dir = (
        CliEnvelopeSchema.parse(JSON.parse(caseRes1.stdout)).data as { caseDir: string }
      ).caseDir;

      const caseRes2 = runWpkg(
        ["case", "new", "live-two", "--project", "conformance", "--json", "--config", configPath],
        tmp,
      );
      expect(caseRes2.exitCode).toBe(0);
      const case2Dir = (
        CliEnvelopeSchema.parse(JSON.parse(caseRes2.stdout)).data as { caseDir: string }
      ).caseDir;

      const payloadBytes = Buffer.from(`live-rustfs-payload-${crypto.randomUUID()}\n`, "utf8");
      const srcFile = path.join(tmp, "sample-live.bin");
      fs.writeFileSync(srcFile, payloadBytes);

      // 1. Ingest -> writes to local .wpkg-blobs and pushes to live rustfs ephemeral prefix
      const ingest1 = runWpkg(
        ["pkg", "ingest", "live-src", "--from", srcFile, "--case", case1Dir, "--json", "--config", configPath],
        tmp,
      );
      expect(ingest1.exitCode).toBe(0);
      const ingest1Env = CliEnvelopeSchema.parse(JSON.parse(ingest1.stdout));
      expect(ingest1Env.advisories ?? []).toHaveLength(0);
      const ingest1Data = ingest1Env.data as {
        pkgId: string;
        storeDir: string;
        mirrorSync?: { copiedCount: number; skippedCount: number };
        manifest: { outputs: Array<{ sha256: string; size: number }> };
      };
      expect(ingest1Data.mirrorSync?.copiedCount).toBe(1);

      const hex = ingest1Data.manifest.outputs[0]!.sha256.slice("sha256:".length);
      const mirrorBlobPath = path.join(
        ephemeralRustfsPrefix,
        "sha256",
        hex.slice(0, 2),
        hex.slice(2, 4),
        hex,
      );
      const localBlobPath = path.join(
        workdirsRoot,
        ".wpkg-blobs",
        "sha256",
        hex.slice(0, 2),
        hex.slice(2, 4),
        hex,
      );
      expect(fs.existsSync(mirrorBlobPath)).toBe(true);
      expect(Buffer.compare(fs.readFileSync(mirrorBlobPath), payloadBytes)).toBe(0);

      // 2. Second ingest into case2 -> idempotent mirror skip (copiedCount === 0, skippedCount === 1)
      const ingest2 = runWpkg(
        ["pkg", "ingest", "live-src", "--from", srcFile, "--case", case2Dir, "--json", "--config", configPath],
        tmp,
      );
      expect(ingest2.exitCode).toBe(0);
      const ingest2Data = CliEnvelopeSchema.parse(JSON.parse(ingest2.stdout)).data as {
        mirrorSync?: { copiedCount: number; skippedCount: number };
      };
      expect(ingest2Data.mirrorSync?.copiedCount).toBe(0);
      expect(ingest2Data.mirrorSync?.skippedCount).toBe(1);

      // 3. Prune --budget 0B -> dehydrates local blob and out/ hardlinks safely
      const pruneRes = runWpkg(["blob", "prune", "--budget", "0B", "--json", "--config", configPath], tmp);
      expect(pruneRes.exitCode).toBe(0);
      expect(fs.existsSync(localBlobPath)).toBe(false);
      expect(fs.existsSync(path.join(ingest1Data.storeDir, "out", "sample-live.bin"))).toBe(false);

      // 4. Pull by pkgId into case1 -> byte-exact rehydration & hardlink restoration
      const pullRes = runWpkg(
        ["blob", "pull", ingest1Data.pkgId, "--json", "--config", configPath],
        case1Dir,
      );
      expect(pullRes.exitCode).toBe(0);
      const restoredOut = path.join(ingest1Data.storeDir, "out", "sample-live.bin");
      expect(fs.existsSync(restoredOut)).toBe(true);
      expect(fs.existsSync(localBlobPath)).toBe(true);
      expect(Buffer.compare(fs.readFileSync(restoredOut), payloadBytes)).toBe(0);
      expect(fs.statSync(restoredOut).ino).toBe(fs.statSync(localBlobPath).ino);
      expect(fs.statSync(restoredOut).mode & 0o222).toBe(0);
    } finally {
      removeDirSafe(ephemeralRustfsPrefix);
      removeDirSafe(tmp);
    }
  });
});
