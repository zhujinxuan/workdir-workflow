import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BlobStatusResultSchema } from "../src/schemas/blob.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema, type WpkgExitCode } from "../src/schemas/cli.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";

const CLI_ENTRY = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");
const tempDirs: string[] = [];

function makeWritable(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) makeWritable(target);
    else fs.chmodSync(target, 0o666);
  }
}

afterEach(() => {
  for (const tmp of tempDirs.splice(0)) {
    if (process.platform === "win32") makeWritable(tmp);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function fixture(budgetBytes?: number) {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "wpkg-local-ingest-"));
  tempDirs.push(tmp);
  const workdirsRoot = path.join(tmp, "workdirs");
  const rustfs = path.join(tmp, "rustfs");
  const mirror = path.join(rustfs, "wpkg-blobs");
  const log = path.join(tmp, "storage.log");
  const preload = path.join(tmp, "record-storage.mjs");
  const config = path.join(tmp, "wpkg.config.json");
  fs.mkdirSync(mirror, { recursive: true });
  fs.writeFileSync(path.join(rustfs, ".keep"), "");
  fs.writeFileSync(config, JSON.stringify({
    defaultRoot: workdirsRoot,
    mirrors: { rustfsRoot: mirror },
    ...(budgetBytes !== undefined ? { blobCache: { budgetBytes } } : {}),
  }));
  // Observe the mounted storage boundary, including attempts that fail or leave no file behind.
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import path from "node:path";
    const root = ${JSON.stringify(rustfs)};
    const log = ${JSON.stringify(log)};
    const append = fs.appendFileSync.bind(fs);
    function record(kind, method, target) {
      if (typeof target !== "string") return;
      const rel = path.relative(root, target).split(path.sep).join("/");
      if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return;
      append(log, kind + " " + method + " " + rel + "\\n");
      if (kind === "write") {
        throw Object.assign(new Error("Fixture RustFS denies writes"), { code: "EACCES" });
      }
    }
    function observe(method, report) {
      const original = fs[method];
      fs[method] = Object.assign((...args) => {
        report(...args);
        return original(...args);
      }, original);
    }
    for (const method of ["existsSync", "statSync", "lstatSync", "realpathSync", "readdirSync", "readFileSync"]) {
      observe(method, target => record("read", method, target));
    }
    const realpathNative = fs.realpathSync.native;
    fs.realpathSync.native = (target, ...args) => {
      record("read", "realpathSync.native", target);
      return realpathNative(target, ...args);
    };
    for (const method of ["appendFileSync", "writeFileSync", "mkdirSync", "unlinkSync", "chmodSync", "rmSync"]) {
      observe(method, target => record("write", method, target));
    }
    for (const method of ["renameSync", "copyFileSync", "linkSync"]) {
      observe(method, (from, to) => {
        record(method === "renameSync" ? "write" : "read", method, from);
        record("write", method, to);
      });
    }
    observe("openSync", (target, flags) => {
      const writing = typeof flags === "number"
        ? flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)
        : flags !== undefined && flags !== "r" && flags !== "rs";
      record(writing ? "write" : "read", "openSync", target);
    });
  `);

  function run(args: readonly string[], { exitCode = 0 }: { exitCode?: WpkgExitCode } = {}) {
    const proc = Bun.spawnSync([process.execPath, "--preload", preload, CLI_ENTRY, ...args, "--config", config, "--json"], {
      cwd: tmp,
      env: { ...process.env, WPKG_MIRROR_SCAN_DIRS: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = proc.stdout.toString();
    expect(proc.exitCode, `${stdout}\n${proc.stderr.toString()}`).toBe(exitCode);
    const result = CliEnvelopeSchema.parse(JSON.parse(stdout));
    expect(result.exitCode).toBe(exitCode);
    return result;
  }

  const caseDir = CaseNewResultSchema.parse(run(["case", "new", "source", "--project", "ingest"]).data).caseDir;
  const ingest = (slug: string, from: string, localOnly = true) => {
    const result = run(["pkg", "ingest", slug, "--from", from, "--case", caseDir, ...(localOnly ? ["--local-only"] : [])]);
    return { ...IngestResultSchema.parse(result.data), commandAdvisories: result.advisories ?? [] };
  };
  const storageEvents = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trimEnd().split("\n") : [];
  return { tmp, workdirsRoot, rustfs, mirror, run, ingest, storageEvents };
}

function blobRel(bytes: string): string {
  const hex = createHash("sha256").update(bytes).digest("hex");
  return path.join("sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
}

test("unique cache growth reaching high water only advises; local status estimates a round to low water", () => {
  const f = fixture(10);
  const input = path.join(f.tmp, "bytes.txt");
  fs.writeFileSync(input, "123456");
  expect(f.ingest("first", input).commandAdvisories.join("\n")).not.toContain("high-water");
  expect(f.ingest("duplicate", input).commandAdvisories.join("\n")).not.toContain("high-water");
  fs.writeFileSync(input, "7890");
  const last = f.ingest("last", input);
  expect(last.commandAdvisories.join("\n")).toContain("high-water");
  expect(last.commandAdvisories.join("\n")).toContain("blob prune --confirm");
  expect(f.run(["blob", "status"]).data).toMatchObject({
    localBytes: 10, localBlobCount: 2, work: [],
    watermark: {
      highWaterBytes: 10, lowWaterBytes: 5, reached: true,
      estimate: { protectedBytes: 0, potentialReclaimBytes: expect.any(Number), potentialReadbackBytes: 0 },
    },
  });
  expect(f.storageEvents()).toEqual([]);
  expect(fs.readFileSync(path.join(last.storeDir, "out", "bytes.txt"), "utf8")).toBe("7890");
});

test("first growth counts a pre-existing untracked cache before giving a high-water notice", () => {
  const f = fixture(10);
  const existing = path.join(f.workdirsRoot, ".wpkg-blobs", blobRel("123456"));
  fs.mkdirSync(path.dirname(existing), { recursive: true });
  fs.writeFileSync(existing, "123456");
  const input = path.join(f.tmp, "four.txt");
  fs.writeFileSync(input, "four");
  const growth = f.ingest("first", input);
  expect(growth.commandAdvisories.join("\n")).toContain("10 bytes (high 10, target 5)");
  expect(f.storageEvents()).toEqual([]);
});

test("--local-only ingests an ordinary Source without contacting an online mirror", () => {
  const f = fixture();
  const input = path.join(f.tmp, "wind.csv");
  const bytes = "time,wind\n2026-01-01T00:00:00Z,8.1\n";
  fs.writeFileSync(input, bytes);

  const result = f.ingest("weather", input);

  expect(result.status).toBe("ingested");
  expect(result.newBlobCount).toBe(1);
  expect(result.mirrorSync).toBeUndefined();
  expect(result.commandAdvisories).toContain("Local-only ingest: mirrors were not contacted.");
  expect(fs.readFileSync(path.join(result.storeDir, "out", "wind.csv"), "utf8")).toBe(bytes);
  expect(fs.readFileSync(path.join(f.workdirsRoot, ".wpkg-blobs", blobRel(bytes)), "utf8")).toBe(bytes);
  expect(fs.readFileSync(input, "utf8")).toBe(bytes);
  expect(f.storageEvents()).toEqual([]);
  expect(fs.readdirSync(f.mirror)).toEqual([]);
  expect(BlobStatusResultSchema.parse(f.run(["blob", "status"]).data).budgetBytes).toBe(10 * 1024 ** 3);
});

test("ordinary ingest leaves bytes local without probing a mounted RustFS mirror", () => {
  const f = fixture();
  const input = path.join(f.tmp, "wind.csv");
  const bytes = "time,wind\n2026-01-01T00:00:00Z,8.1\n";
  fs.writeFileSync(input, bytes);

  const result = f.ingest("weather", input, false);
  expect(result.status).toBe("ingested");
  expect(result.mirrorSync).toMatchObject({ onlineMirrorCount: 0, copiedCount: 0 });
  expect(fs.readFileSync(path.join(result.storeDir, "out", "wind.csv"), "utf8")).toBe(bytes);
  expect(fs.readFileSync(path.join(f.workdirsRoot, ".wpkg-blobs", blobRel(bytes)), "utf8")).toBe(bytes);
  expect(f.storageEvents()).toEqual([]);
  expect(fs.readdirSync(f.mirror)).toEqual([]);
});

test("neither local-only nor ordinary Source reuse contacts the mounted RustFS mirror", () => {
  const f = fixture();
  const input = path.join(f.tmp, "wind.csv");
  const bytes = "time,wind\n2026-01-01T00:00:00Z,8.1\n";
  fs.writeFileSync(input, bytes);
  const created = f.ingest("weather", input);
  const manifestPath = path.join(created.storeDir, "manifest.json");
  const manifestBefore = fs.readFileSync(manifestPath, "utf8");

  const reused = f.ingest("weather", input);

  expect(reused.status).toBe("reused");
  expect(reused.pkgId).toBe(created.pkgId);
  expect(reused.newBlobCount).toBe(0);
  expect(reused.mirrorSync).toBeUndefined();
  expect(reused.commandAdvisories).toContain("Local-only ingest: mirrors were not contacted.");
  expect(fs.readFileSync(path.join(reused.storeDir, "out", "wind.csv"), "utf8")).toBe(bytes);
  expect(fs.readFileSync(input, "utf8")).toBe(bytes);
  expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifestBefore);
  expect(f.storageEvents()).toEqual([]);

  const ordinary = f.ingest("weather", input, false);

  expect(ordinary.status).toBe("reused");
  expect(ordinary.pkgId).toBe(created.pkgId);
  expect(ordinary.mirrorSync).toMatchObject({ onlineMirrorCount: 0, copiedCount: 0 });
  expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifestBefore);
  expect(fs.readdirSync(f.mirror)).toEqual([]);
  expect(f.storageEvents()).toEqual([]);
});

test("blob push refuses a mounted-only mirror without probing it", () => {
  const f = fixture();
  const input = path.join(f.tmp, "wind.csv");
  fs.writeFileSync(input, "local Source bytes\n");
  const source = f.ingest("weather", input);

  const result = f.run(["blob", "push", source.caseDir], { exitCode: 3 });

  expect(result.error).toMatchObject({ code: "MIRROR_OFFLINE", message: expect.stringMatching(/RustFS.*read-only.*blob backfill/i) });
  expect(f.storageEvents()).toEqual([]);
  expect(fs.readdirSync(f.mirror)).toEqual([]);
  expect(fs.readFileSync(path.join(source.storeDir, "out", "wind.csv"), "utf8")).toBe("local Source bytes\n");
});

test("two archived Source paths share one cached blob and an over-budget prune retains it", () => {
  const f = fixture(1);
  const archive = path.join(f.rustfs, "field-survey-photos");
  const photoRel = "drone-pano/wt3m/pano.jpg";
  const photo = path.join(archive, photoRel);
  const bytes = "synthetic panorama bytes";
  fs.mkdirSync(path.dirname(photo), { recursive: true });
  fs.writeFileSync(photo, bytes);

  const first = f.ingest("single-photo", photo);
  const second = f.ingest("photo-tree", archive);

  expect(first.status).toBe("ingested");
  expect(second.status).toBe("ingested");
  expect(first.pkgId).not.toBe(second.pkgId);
  expect(first.manifest.outputs[0]?.path).toBe("pano.jpg");
  expect(second.manifest.outputs[0]?.path).toBe(photoRel);
  expect(first.manifest.outputs[0]?.sha256).toBe(second.manifest.outputs[0]?.sha256);
  expect(first.newBlobCount).toBe(1);
  expect(second.newBlobCount).toBe(0);
  const events = f.storageEvents();
  expect(events.some((event) => event.endsWith(`field-survey-photos/${photoRel}`))).toBe(true);
  expect(events.some((event) => /^\S+ \S+ (?:wpkg-blobs(?:\/|$)|\.keep$)/.test(event)), events.join("\n")).toBe(false);

  const status = BlobStatusResultSchema.parse(f.run(["blob", "status"]).data);
  expect(status).toMatchObject({ budgetBytes: 1, overBudget: true, localBlobCount: 1, onlineMirrorCount: null });
  const prune = f.run(["blob", "prune", "--budget", "1B"], { exitCode: 3 });
  expect(prune.error).toMatchObject({
    code: "PRUNE_UNMIRRORED_REFUSED",
    details: { budgetBytes: 1, initialBytes: bytes.length, blockedUnmirroredCount: 1 },
  });
  expect(fs.readFileSync(path.join(first.storeDir, "out", "pano.jpg"), "utf8")).toBe(bytes);
  expect(fs.readFileSync(path.join(second.storeDir, "out", photoRel), "utf8")).toBe(bytes);
  expect(fs.readFileSync(photo, "utf8")).toBe(bytes);
  expect(fs.readdirSync(path.dirname(photo))).toEqual(["pano.jpg"]);
  expect(fs.readdirSync(f.mirror)).toEqual([]);
  expect(f.storageEvents().some((event) => event.startsWith("write "))).toBe(false);
});
