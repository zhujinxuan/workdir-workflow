import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import YAML from "yaml";
import { z } from "zod";
import { BlobPruneResultSchema } from "../src/schemas/blob.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema, type WpkgExitCode } from "../src/schemas/cli.ts";
import {
  AttachVerifyResultSchema, DeliverResultSchema, DeliveryYamlSchema, DispatchResultSchema,
  PackDeliveryResultSchema, RepairLinksResultSchema, RetitleResultSchema, SlotSetResultSchema,
} from "../src/schemas/delivery.ts";
import { DoctorReportSchema } from "../src/schemas/doctor.ts";
import { DraftCreateResultSchema, DraftRunResultSchema, SealResultSchema, type DraftCreateResult } from "../src/schemas/draft.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import {
  CaseCopyResultSchema, PackageTraceResultSchema, Sha256PrefixedSchema, SpecYamlSchema,
  type SpecYaml,
} from "../src/schemas/package.ts";
import { StarMapSchema, TimelineSchema, ViewerSessionSchema } from "../src/schemas/viewer.ts";
import { createRemovableMirrorFixture } from "./fixtures/removable-mirror.ts";

const cli = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");
const recipe = path.join(import.meta.dir, "fixtures/ppu-walkthrough.mjs");
const INPUTS = {
  "curve.wtg": "wind_mps,power_kw\n4,400\n8,1600\n12,3600\n",
  "T01.txt": "hour\twind_mps\n00:00\t4\n01:00\t8\n02:00\t12\n",
  "T02.txt": "hour\twind_mps\n00:00\t8\n01:00\t8\n02:00\t4\n",
};
const HOURLY = "hourly-ppu.csv";
const GROSS = "hour,power_kw,capacity_kw,ppu\n00:00,2000.00,8000,0.2500\n01:00,3200.00,8000,0.4000\n02:00,4000.00,8000,0.5000\n";
const BASE = "hour,power_kw,capacity_kw,ppu\n00:00,1800.00,8000,0.2250\n01:00,2880.00,8000,0.3600\n02:00,3600.00,8000,0.4500\n";
const REVISED = "hour,power_kw,capacity_kw,ppu\n00:00,1500.00,8000,0.1875\n01:00,2400.00,8000,0.3000\n02:00,3000.00,8000,0.3750\n";
const sha256 = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const out = (pkg: { storeDir: string }, file: string) => path.join(pkg.storeDir, "out", file);
const read = (file: string) => fs.readFileSync(file, "utf8");
const slot = (pkg: { pkgId: string }, file?: string) => ({ pkg: pkg.pkgId, ...(file === undefined ? {} : { path: file }) });
const fileCount = Object.keys(INPUTS).length;

function blobPath(root: string, digest: string) {
  const hex = digest.slice(7);
  return path.join(root, "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
}

function expectOriginals(pkg: { storeDir: string }) {
  for (const [file, bytes] of Object.entries(INPUTS)) expect(read(out(pkg, file))).toBe(bytes);
}

function walk(file: string, visit: (file: string, stat: fs.Stats) => void): void {
  const stat = fs.lstatSync(file);
  visit(file, stat);
  // Never follow directory Links, including broken Junctions during teardown.
  if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) walk(path.join(file, name), visit);
}

function snapshot(root: string) {
  const tree: Record<string, unknown> = {};
  walk(root, (name, stat) => {
    // Reads can change atime. Include inode/link count and all mutation times instead.
    tree[path.relative(root, name)] = {
      mode: stat.mode, ino: stat.ino, links: stat.nlink, mtime: stat.mtimeMs, ctime: stat.ctimeMs, birthtime: stat.birthtimeMs,
      content: stat.isSymbolicLink() ? fs.readlinkSync(name) : stat.isFile() ? sha256(fs.readFileSync(name)) : null,
    };
  });
  return tree;
}

function fixture(root: string, project: string, onlineMirror: boolean) {
  const workdirs = path.join(root, "workdirs");
  const projectDir = path.join(workdirs, project);
  const config = path.join(root, "wpkg.json");
  const hdd = onlineMirror ? createRemovableMirrorFixture(root) : undefined;
  fs.writeFileSync(config, JSON.stringify({
    defaultRoot: workdirs,
    ...(hdd === undefined ? {} : { hostId: "ppu", mirrors: hdd.mirrors }),
  }));
  const preload = hdd === undefined ? [] : ["--preload", hdd.options.preload];
  const args = (...argv: string[]) => [process.execPath, ...preload, cli, ...argv, "--json", "--config", config];
  const env = { ...process.env, WPKG_CONFIG: config, WPKG_MIRROR_SCAN_DIRS: "", ...hdd?.options.env, WPKG_FORCE_JUNCTION: "", TZ: "UTC" };
  function command(cwd: string, argv: string[], options: { exit?: WpkgExitCode; forceJunction?: boolean } = {}) {
    const proc = Bun.spawnSync(args(...argv), {
      cwd, env: options.forceJunction ? { ...env, WPKG_FORCE_JUNCTION: "1" } : env, stdout: "pipe", stderr: "pipe",
    });
    const stdout = proc.stdout.toString();
    const expected = options.exit ?? 0;
    if (proc.exitCode !== expected) throw new Error(`wpkg ${argv.join(" ")}: exit ${proc.exitCode}, expected ${expected}\n${stdout}\n${proc.stderr}`);
    const envelope = CliEnvelopeSchema.parse(JSON.parse(stdout));
    expect(envelope.exitCode).toBe(expected);
    expect(envelope.ok).toBe(expected === 0);
    return envelope;
  }
  const projectCommand = (...argv: string[]) => command(root, ["project", ...argv, "--project", project]);
  const createCase = (slug: string) => CaseNewResultSchema.parse(command(root, ["case", "new", slug, "--project", project]).data);
  const ingest = (caseDir: string) => {
    const raw = path.join(root, "hourly-inputs");
    fs.mkdirSync(raw);
    for (const [name, bytes] of Object.entries(INPUTS)) fs.writeFileSync(path.join(raw, name), bytes);
    const result = IngestResultSchema.parse(command(caseDir, ["pkg", "ingest", "meteo", "--from", raw, "--title", "Hourly measurements"]).data);
    expect(result).toMatchObject({ status: "ingested", caseDir, workdirsRoot: workdirs, blobCount: fileCount, newBlobCount: fileCount });
    return result;
  };
  const create = (caseDir: string, slug: string, role: "build" | "verify", mode: "aggregate" | "adjust" | "verify",
    inputs: SpecYaml["inputs"], params: SpecYaml["params"] = {}) => {
    const draft = DraftCreateResultSchema.parse(command(caseDir, ["pkg", "draft", "new", slug,
      "--role", role, "--mode", "scripted", "--title", slug]).data);
    fs.copyFileSync(recipe, path.join(draft.draftDir, "scripts", "ppu.mjs"));
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify(SpecYamlSchema.parse({
      schema: "workdir-pkg-spec/v5", role, inputs, params,
      impl: { mode: "scripted", runtime: { kind: "system", name: "bun", version: Bun.version }, entrypoint: ["bun", "scripts/ppu.mjs", mode] },
    })));
    return draft;
  };
  const seed = (caseDir: string, slug: string, from: string) =>
    DraftCreateResultSchema.parse(command(caseDir, ["pkg", "draft", "new", slug, "--from", from]).data);
  const seal = (draft: DraftCreateResult) => {
    const result = SealResultSchema.parse(command(draft.caseDir, ["pkg", "seal", draft.draftId]).data);
    expect(fs.existsSync(draft.draftDir)).toBe(false);
    return result;
  };
  const deliver = (caseDir: string, pkg: { pkgId: string }, slug: string) =>
    DeliverResultSchema.parse(command(caseDir, ["project", "deliver", pkg.pkgId, "--slug", slug]).data);
  const attach = (folder: string, pkgId: string, name: string) => AttachVerifyResultSchema.parse(
    projectCommand("deliver", "attach-verify", folder, pkgId, "--name", name).data);
  return { root, workdirs, projectDir, env, args, createCase, command, projectCommand, ingest, create, seed, seal, deliver, attach, hdd };
}

type Fixture = ReturnType<typeof fixture>;
async function isolated(project: string, scenario: (f: Fixture) => void | Promise<void>, onlineMirror = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg12-"));
  try {
    await scenario(fixture(root, project, onlineMirror));
  } finally {
    walk(root, (file, stat) => { if (stat.isFile() && (stat.mode & 0o222) === 0) fs.chmodSync(file, 0o666); });
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function assertErgonomics(projectDir: string, recipes: readonly { storeDir: string }[], yamlBudget: number) {
  let lines = 0;
  for (const pkg of recipes) {
    const yaml = read(path.join(pkg.storeDir, "spec.yaml"));
    const spec = SpecYamlSchema.parse(YAML.parse(yaml));
    expect(yaml).not.toMatch(/\b(?:typed_inputs|imported_from|fingerprints?)\b|T0[12]\.txt|curve\.wtg/);
    // Each input gets one Package Identity, not a list of file digests in params.
    expect(yaml.match(/sha256:[a-f0-9]{64}/g) ?? []).toHaveLength(Object.keys(spec.inputs).length);
    lines += yaml.trimEnd().split(/\r?\n/).length;
  }
  expect(lines).toBeLessThanOrEqual(yamlBudget);

  const paths: string[] = [];
  const storeZips: string[] = [];
  walk(projectDir, (name, stat) => {
    paths.push(name);
    const parts = path.relative(projectDir, name).split(path.sep);
    if (parts[1] === "store" && stat.isFile() && /\.zip$/i.test(name)) storeZips.push(name);
    if (parts[0] === "deliveries" && stat.isSymbolicLink()) {
      // Excel sees the expanded Delivery Link path, not just its shorter directory entry.
      for (const entry of fs.readdirSync(name)) walk(path.join(name, entry), (child) => { paths.push(child); });
    }
  });
  expect(storeZips).toEqual([]);
  expect(Math.max(...paths.map((name) => name.length))).toBeLessThan(218); // Excel; also below Win32 MAX_PATH (260).
}

function assertPngChart(file: string, expectedBarHeights: number[]) {
  const png = fs.readFileSync(file);
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  expect(width).toBe(expectedBarHeights.length * 10);
  expect(height).toBe(32);
  // Decode the fixture's single IDAT chunk and verify actual bars, not just the PNG signature.
  expect(png.toString("ascii", 37, 41)).toBe("IDAT");
  const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  const heights = expectedBarHeights.map((_, column) => {
    let count = 0;
    for (let y = 0; y < height; y++) if (pixels[y * (width + 1) + column * 10 + 1] === 32) count++;
    return count;
  });
  expect(heights).toEqual(expectedBarHeights);
}

test("dingyuan: hourly PPU revision, terminal QA, external Dispatch and read-only Doctor", () => isolated("dingyuan", (f) => {
  const { caseDir, draftsDir } = f.createCase("hourly-ppu");
  const raw = f.ingest(caseDir);
  const gross = f.seal(f.create(caseDir, "hourly-gross", "build", "aggregate", { raw: slot(raw) }, { turbine_kw: 4000 }));
  const first = f.seal(f.create(caseDir, "hourly-net", "build", "adjust", { hourly: slot(gross, HOURLY) }, { policy: "uniform", factor: 0.9 }));
  expect(read(out(gross, HOURLY))).toBe(GROSS);
  expect(read(out(first, HOURLY))).toBe(BASE);
  const beforeRevision = snapshot(first.storeDir);
  const revision = f.seed(caseDir, "hourly-net", first.pkgId);
  expect(revision.revisedFrom).toBe(first.pkgId);
  const specPath = path.join(revision.draftDir, "spec.yaml");
  const seeded = SpecYamlSchema.parse(YAML.parse(read(specPath)));
  expect(seeded.inputs).toEqual({ hourly: slot(gross, HOURLY) });
  fs.writeFileSync(specPath, YAML.stringify({ ...seeded, params: { ...seeded.params, factor: 0.75 } }));
  const latest = f.seal(revision);
  expect(latest.pkgId).not.toBe(first.pkgId);
  expect(latest.manifest.meta.revised_from).toBe(first.pkgId);
  expect(snapshot(first.storeDir)).toEqual(beforeRevision);
  expect(read(out(latest, HOURLY))).toBe(REVISED);

  const verify = f.seal(f.create(caseDir, "hourly-qa", "verify", "verify", { revised: slot(latest, HOURLY) }));
  const report = read(out(verify, "index.html"));
  expect(report).toContain("<tr><th>revised</th><td>6900.00</td><td>0.2875</td></tr>");
  assertPngChart(out(verify, "ppu.png"), [9]);
  const trace = PackageTraceResultSchema.parse(f.command(caseDir, ["pkg", "trace", verify.pkgId]).data);
  expect(trace.nodes.map(({ pkgId, depth }) => [pkgId, depth])).toEqual([
    [verify.pkgId, 2], [latest.pkgId, 2], [gross.pkgId, 1], [raw.pkgId, 0],
  ]);
  const invalid = f.create(caseDir, "not-a-build-input", "build", "adjust", { hourly: slot(verify) });
  expect(f.command(caseDir, ["pkg", "seal", invalid.draftId], { exit: 2 }).error?.code).toBe("VERIFY_TERMINAL_LEAF_VIOLATION");
  f.command(caseDir, ["pkg", "draft", "discard", invalid.draftId]);
  expect(fs.readdirSync(draftsDir)).toEqual([]);

  const delivery = f.deliver(caseDir, latest, "hourly-ppu");
  const qa = f.attach(delivery.folderName, verify.pkgId, "qa");
  expect(read(path.join(delivery.deliverableLink, HOURLY))).toBe(REVISED);
  expect(read(path.join(qa.verificationLink, "index.html"))).toBe(report);
  const pack = PackDeliveryResultSchema.parse(f.projectCommand("deliver", "pack", delivery.folderName, "--include-verify").data);
  expect(DeliveryYamlSchema.parse(YAML.parse(read(delivery.deliveryYamlPath))).dispatches).toEqual([]);
  const dispatch = DispatchResultSchema.parse(f.projectCommand("dispatch", delivery.folderName,
    "--bundle", pack.bundleAbsPath, "--include-verify", "--channel", "email", "--recipient", "Grid review", "--operator", "Analyst").data);
  expect(dispatch.dispatch.id).toBe("d01");
  expect(pack).toMatchObject({ format: "zip", includedVerify: true, fileCount: 3 });
  expect(pack.bundleFile).toContain(latest.pkgId.slice(7, 15));
  const ledger = DeliveryYamlSchema.parse(YAML.parse(read(delivery.deliveryYamlPath)));
  const digest = sha256(fs.readFileSync(pack.bundleAbsPath));
  expect(pack.bundleSha256).toBe(digest);
  expect(ledger.dispatches).toMatchObject([{ id: "d01", recipient: "Grid review", bundle_file: pack.bundleFile, bundle_sha256: digest }]);
  const unpacked = path.join(f.root, "unpacked");
  const unzip = Bun.spawnSync(["7z", "x", pack.bundleAbsPath, `-o${unpacked}`, "-y"], { cwd: f.root });
  if (unzip.exitCode !== 0) throw new Error(`Cannot unpack Delivery: ${unzip.stdout}\n${unzip.stderr}`);
  expect(read(path.join(unpacked, "deliverable", HOURLY))).toBe(REVISED);
  expect(read(path.join(unpacked, "verification", "qa", "index.html"))).toBe(report);
  expect(fs.readFileSync(path.join(unpacked, "verification", "qa", "ppu.png"))).toEqual(fs.readFileSync(out(verify, "ppu.png")));

  const beforeDoctor = snapshot(f.root);
  expect(DoctorReportSchema.parse(f.command(caseDir, ["case", "doctor"]).data).findings).toEqual([]);
  expect(DoctorReportSchema.parse(f.projectCommand("doctor").data).findings).toEqual([]);
  expect(snapshot(f.root)).toEqual(beforeDoctor);
  assertErgonomics(f.projectDir, [gross, first, latest, verify], 86); // Audited v4: 235 lines.
}), 60_000);

async function withViewer(f: Fixture, view: (base: URL) => Promise<void>) {
  const proc = Bun.spawn(f.args("project", "view", f.projectDir), { cwd: f.root, env: f.env, stdout: "pipe", stderr: "inherit" });
  const reader = proc.stdout.getReader();
  const startup = AbortSignal.timeout(15_000);
  const kill = () => { proc.kill(); };
  startup.addEventListener("abort", kill, { once: true });
  try {
    const decoder = new TextDecoder();
    let stdout = "";
    while (!stdout.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`Viewer exited before publishing a URL: ${stdout}`);
      stdout += decoder.decode(chunk.value, { stream: true });
    }
    startup.removeEventListener("abort", kill);
    const ready = CliEnvelopeSchema.parse(JSON.parse(stdout));
    expect(ready).toMatchObject({ ok: true, command: "project view" });
    const url = new URL(ViewerSessionSchema.parse(ready.data).url);
    expect(url.hostname).toBe("127.0.0.1");
    await view(url);
  } finally {
    startup.removeEventListener("abort", kill);
    proc.kill();
    await proc.exited;
    reader.releaseLock();
  }
}

async function get(base: URL, route: string) {
  const response = await fetch(new URL(route, base), { signal: AbortSignal.timeout(10_000) });
  expect(response.status).toBe(200);
  return response;
}

test("kangping: cross-Case PPU variants, verified backup before dehydration, transparent replay and zero-write Viewer", () => isolated("kangping", async (f) => {
  const a = f.createCase("n18-baseline");
  const b = f.createCase("land-risk");
  const hdd = f.hdd;
  const mirror = hdd?.mirrors.removableHdds[0]?.mirror_uuid;
  if (!hdd || !mirror) throw new Error("The walkthrough needs an independent mirror to dehydrate Sources");
  const emptyDisk = snapshot(hdd.mountRoot);
  const source = f.ingest(a.caseDir);
  expect(snapshot(hdd.mountRoot)).toEqual(emptyDisk);
  expectOriginals(source);

  const backup = ["pkg", "backup", source.pkgId, "--case", a.caseDir, "--mirror", mirror];
  const detached = `${hdd.mountRoot}.offline`;
  fs.renameSync(hdd.mountRoot, detached);
  expect(f.command(f.root, backup, { exit: 3 }).error).toMatchObject({
    code: "BACKUP_DISK_UNAVAILABLE", details: { mirror, status: "incomplete" },
  });
  expectOriginals(source);
  const cache = path.join(f.workdirs, ".wpkg-blobs");
  for (const output of source.manifest.outputs) {
    expect(sha256(fs.readFileSync(blobPath(cache, output.sha256)))).toBe(output.sha256);
  }

  fs.renameSync(detached, hdd.mountRoot);
  const verified = z.object({
    status: z.literal("verified"), mirror: z.literal(mirror), unfinished: z.tuple([]), backupId: Sha256PrefixedSchema,
  }).parse(f.command(f.root, backup).data);
  expect(f.command(f.root, ["pkg", "backup", verified.backupId, "--mirror", mirror, "--verify-only"]).data)
    .toMatchObject(verified);
  for (const output of source.manifest.outputs) {
    expect(sha256(fs.readFileSync(blobPath(hdd.mountRoot, output.sha256)))).toBe(output.sha256);
  }
  expectOriginals(source);

  const gross = f.seal(f.create(a.caseDir, "n18-gross", "build", "aggregate", { raw: slot(source) }, { turbine_kw: 4000 }));
  const base = f.seal(f.create(a.caseDir, "n18-base", "build", "adjust", { hourly: slot(gross, HOURLY) }, { policy: "uniform", factor: 0.9 }));
  const current = SlotSetResultSchema.parse(f.projectCommand("slot", "set", "n18", base.pkgId, "--note", "Approved N18 baseline").data);
  expect(current.slotData.pkg_id).toBe(base.pkgId);
  expect(read(path.join(current.outLink, HOURLY))).toBe(BASE);
  const baselineDelivery = f.deliver(a.caseDir, base, "n18-baseline");

  const copy = CaseCopyResultSchema.parse(f.command(b.caseDir, ["case", "copy", "current:n18", "--project", "kangping"]).data);
  expect(copy.copiedCount).toBe(3);
  expect(copy.packages.map(({ pkgId, role }) => [pkgId, role])).toEqual([
    [source.pkgId, "source"], [gross.pkgId, "build"], [base.pkgId, "build"],
  ]);
  for (const original of [source, gross, base]) {
    const copyDir = path.join(b.storeDir, original.dirName);
    for (const file of ["manifest.json", "spec.yaml", "README.md"]) {
      expect(fs.readFileSync(path.join(copyDir, file))).toEqual(fs.readFileSync(path.join(original.storeDir, file)));
    }
  }
  const copiedSource = { storeDir: path.join(b.storeDir, source.dirName) };
  const storedSources = [source, copiedSource];
  for (const output of source.manifest.outputs) {
    const cas = blobPath(cache, output.sha256);
    const stats = fs.statSync(cas, { bigint: true });
    expect(stats.nlink).toBe(3n);
    for (const pkg of storedSources) {
      const file = out(pkg, output.path);
      const link = fs.statSync(file, { bigint: true });
      expect([link.dev, link.ino]).toEqual([stats.dev, stats.ino]);
      expect(link.mode & 0o222n).toBe(0n);
      expect(sha256(fs.readFileSync(file))).toBe(output.sha256);
    }
  }
  if (process.platform === "win32") {
    // Verify the actual DOS read-only attribute, in addition to the portable mode bits.
    for (const pkg of storedSources) {
      const attr = Bun.spawnSync(["attrib.exe", out(pkg, "T01.txt")], { cwd: f.root });
      expect(attr.exitCode).toBe(0);
      expect(attr.stdout.toString().split(/[A-Z]:\\/i)[0]).toMatch(/\bR\b/);
    }
  }

  const variants = {
    uniform: f.seal(f.create(b.caseDir, "uniform", "build", "adjust", { hourly: slot(base, HOURLY) }, { policy: "uniform", factor: 0.98 })),
    "land-risk": f.seal(f.create(b.caseDir, "land-risk", "build", "adjust", { hourly: slot(base, HOURLY) },
      { policy: "land-risk", threshold_kw: 3000, below: 0.8, above: 0.98 })),
    "dispatch-cap": f.seal(f.create(b.caseDir, "dispatch-cap", "build", "adjust", { hourly: slot(base, HOURLY) }, { policy: "dispatch-cap", cap_kw: 2700 })),
  };
  const compare = f.seal(f.create(b.caseDir, "compare-ppu", "verify", "verify", {
    uniform: slot(variants.uniform, HOURLY), "land-risk": slot(variants["land-risk"], HOURLY), "dispatch-cap": slot(variants["dispatch-cap"], HOURLY),
  }));
  const trace = PackageTraceResultSchema.parse(f.command(b.caseDir, ["pkg", "trace", compare.pkgId]).data);
  expect(trace.nodes.filter((node) => node.depth === 3).map((node) => node.pkgId).sort()).toEqual(
    [...Object.values(variants), compare].map((pkg) => pkg.pkgId).sort());
  expect(Math.max(...trace.nodes.map((node) => node.depth))).toBe(3);
  const report = read(out(compare, "index.html"));
  expect(report).toContain("<tr><th>dispatch-cap</th><td>7200.00</td><td>0.3000</td></tr>");
  expect(report).toContain("<tr><th>land-risk</th><td>7272.00</td><td>0.3030</td></tr>");
  expect(report).toContain("<tr><th>uniform</th><td>8114.40</td><td>0.3381</td></tr>");
  assertPngChart(out(compare, "ppu.png"), [10, 10, 11]);
  const production = f.deliver(b.caseDir, variants["land-risk"], "land-risk-ppu");
  f.attach(production.folderName, compare.pkgId, "comparison");
  const copiedBaseDir = path.join(b.storeDir, base.dirName);
  const baseManifest = read(path.join(base.storeDir, "manifest.json"));
  const title = "N18 hourly reference";
  const retitle = RetitleResultSchema.parse(f.projectCommand("retitle", base.pkgId, title).data);
  expect(retitle.pkgId).toBe(base.pkgId);
  expect(retitle.updatedPaths).toHaveLength(2);
  for (const storeDir of [base.storeDir, copiedBaseDir]) {
    expect(read(path.join(storeDir, "README.md"))).toStartWith(`# ${title}\n`);
    expect(read(path.join(storeDir, "manifest.json"))).toBe(baseManifest);
  }
  const deliveryTitle = "Land-risk comparison for review";
  const renamed = RetitleResultSchema.parse(f.projectCommand("retitle", `delivery:${production.folderName}`, deliveryTitle).data);
  expect(renamed.pkgId).toBe(variants["land-risk"].pkgId);
  const timelinePath = path.join(f.projectDir, "registry", "timeline.md");
  fs.writeFileSync(timelinePath, `## 2026-11-30 — Compare loss policies\n\nReviewed [baseline](../deliveries/${baselineDelivery.folderName}) and [delivery:${production.folderName}].\n`);

  const prune = (budget = 0) => BlobPruneResultSchema.parse(f.command(f.root, ["blob", "prune", "--budget", `${budget}B`]).data);
  const pinnedBytes = source.manifest.outputs.reduce((total, output) => total + output.size, 0);
  expect(prune()).toMatchObject({
    status: "partial", evictedBlobs: 0, unlinkedHardlinks: 0,
    protectedBlobCount: fileCount, protectedBytes: pinnedBytes, overBudgetBytes: pinnedBytes,
  });
  storedSources.forEach(expectOriginals);

  const calibration = path.join(f.root, "calibration.txt");
  fs.writeFileSync(calibration, "alternate official calibration\n");
  const alternate = IngestResultSchema.parse(f.command(a.caseDir, ["pkg", "ingest", "calibration", "--from", calibration]).data);
  const alternateBytes = fs.statSync(calibration).size;
  f.projectCommand("slot", "set", "n18", alternate.pkgId, "--note", "Use official calibration while reviewing the N18 baseline");
  expect(prune(alternateBytes)).toMatchObject({
    status: "pruned", evictedBlobs: fileCount, unlinkedHardlinks: 2 * fileCount, remainingBytes: alternateBytes,
  });
  function expectDehydrated(pkg: { storeDir: string }) {
    for (const name of Object.keys(INPUTS)) expect(fs.existsSync(out(pkg, name))).toBe(false);
  }
  storedSources.forEach(expectDehydrated);
  expect(read(out(alternate, "calibration.txt"))).toBe(read(calibration));
  for (const pkg of [gross, base, ...Object.values(variants), compare]) {
    for (const output of pkg.manifest.outputs) expect(sha256(fs.readFileSync(out(pkg, output.path)))).toBe(output.sha256);
  }
  const beforeDoctor = snapshot(f.root);
  const doctor = DoctorReportSchema.parse(f.projectCommand("doctor").data);
  expect(doctor.findings.map(({ code }) => code)).toEqual(["SOURCE_DEHYDRATED", "SOURCE_DEHYDRATED"]);
  expect(snapshot(f.root)).toEqual(beforeDoctor);
  const replay = f.seed(b.caseDir, "replay-n18-gross", gross.pkgId);
  expectDehydrated(copiedSource);
  const run = DraftRunResultSchema.parse(f.command(b.caseDir, ["pkg", "draft", "run", replay.draftId]).data);
  expect(read(path.join(run.outDir, HOURLY))).toBe(GROSS);
  expectOriginals(copiedSource);
  expectDehydrated(source);
  expect(f.seal(replay)).toMatchObject({ status: "reused", pkgId: gross.pkgId });
  expect(prune(alternateBytes)).toMatchObject({ status: "pruned", evictedBlobs: fileCount, unlinkedHardlinks: fileCount });
  f.projectCommand("slot", "set", "n18", base.pkgId, "--note", "N18 baseline restored after review");
  storedSources.forEach(expectDehydrated);

  // The Viewer's isolated worker can read a warm mount without inheriting fake OS volume discovery.
  const mount = hdd.mirrors.rustfsRoot;
  fs.mkdirSync(mount);
  fs.cpSync(path.join(hdd.mountRoot, "sha256"), path.join(mount, "sha256"), { recursive: true });
  fs.writeFileSync(path.join(mount, ".keep"), "");

  const beforeViewer = snapshot(f.root);
  await withViewer(f, async (url) => {
    const page = await get(url, url.pathname);
    expect(await page.text()).toContain('src="/assets/app.js"');
    const app = await get(url, "/assets/app.js");
    expect(app.headers.get("content-type")).toContain("javascript");
    expect((await app.text()).length).toBeGreaterThan(100);
    const api = `/api${url.pathname}`;
    const timeline = TimelineSchema.parse(await (await get(url, `${api}timeline`)).json());
    expect(timeline.deliveries).toHaveLength(2);
    expect(timeline.deliveries.find((item) => item.folder === production.folderName)?.title).toBe(deliveryTitle);
    expect(timeline.chapters[0]).toMatchObject({ headingDate: "2026-11-30" });
    expect(new Set(timeline.chapters[0]?.deliveryRefs)).toEqual(new Set([baselineDelivery.folderName, production.folderName]));
    expect(timeline.slots).toMatchObject([{ slot: "n18", pkg_id: base.pkgId, linkHealthy: true }]);
    const graph = StarMapSchema.parse(await (await get(url, `${api}star-map?focus=${production.folderName}`)).json());
    const shared = graph.nodes.filter(({ pkgId }) => pkgId === base.pkgId);
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({ title, cases: [b.caseName, a.caseName], depth: 2 });
    expect(new Set(shared[0]?.deliveryFolders)).toEqual(new Set([baselineDelivery.folderName, production.folderName]));
    const chosen = graph.nodes.find(({ pkgId }) => pkgId === variants["land-risk"].pkgId);
    expect(chosen?.verifications).toMatchObject([{ pkgId: compare.pkgId, name: "comparison" }]);
    expect(await (await get(url, `${api}artifact/raw?path=${encodeURIComponent(chosen?.verifications[0]?.preview?.path ?? "")}`)).text()).toBe(report);
    for (const variant of Object.values(variants)) {
      expect(graph.edges).toContainEqual({ kind: "input", slot: "hourly", from: base.pkgId, to: variant.pkgId });
    }
    const rawNodes = graph.nodes.filter(({ pkgId }) => pkgId === source.pkgId);
    expect(rawNodes).toHaveLength(1);
    expect(rawNodes[0]).toMatchObject({ dehydrated: true, depth: 0 });
    const raw = rawNodes[0]?.outputs.find((item) => item.path === "T01.txt");
    const preview = await get(url, `${api}artifact/raw?path=${encodeURIComponent(raw?.projectPath ?? "")}`);
    expect(await preview.text()).toBe(INPUTS["T01.txt"]);
  });
  expect(snapshot(f.root)).toEqual(beforeViewer); // Includes the mirror, CAS and both Cases, not only the served Project.
  storedSources.forEach(expectDehydrated);
  assertErgonomics(f.projectDir, [gross, base, ...Object.values(variants), compare], 167); // Audited v4: 2,843 lines.
}, true), 90_000);

function supportsRelativeLink(root: string): boolean {
  if (process.platform !== "win32") return true;
  const probe = path.join(root, "symlink-probe");
  try {
    fs.symlinkSync("workdirs", probe, "dir");
    fs.rmdirSync(probe);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EPERM") return false;
    throw error;
  }
}

test("native Links survive a Project move or repair from metadata; repair refuses a real directory", () => isolated("link-test", (f) => {
  const { caseDir } = f.createCase("baseline");
  const source = f.ingest(caseDir);
  const pkg = f.seal(f.create(caseDir, "gross", "build", "aggregate", { raw: slot(source) }, { turbine_kw: 4000 }));
  const canSymlink = supportsRelativeLink(f.root);
  const delivery = f.deliver(caseDir, pkg, "baseline");
  expect(delivery.linkKind).toBe(canSymlink ? "symlink" : "junction");
  expect(delivery.usedFallback).toBe(!canSymlink);
  expect(path.isAbsolute(fs.readlinkSync(delivery.deliverableLink))).toBe(!canSymlink);
  const windows = process.platform === "win32";
  const current = SlotSetResultSchema.parse(f.command(caseDir, ["project", "slot", "set", "baseline", pkg.pkgId,
    "--note", "Portable slot target"], { forceJunction: windows }).data);
  expect(current.linkKind).toBe(windows ? "junction" : "symlink");
  expect(current.usedFallback).toBe(windows);
  expect(path.isAbsolute(fs.readlinkSync(current.outLink))).toBe(windows);
  expect(read(path.join(current.outLink, HOURLY))).toBe(GROSS);

  const moved = path.join(f.workdirs, "link-test-moved");
  fs.renameSync(f.projectDir, moved);
  const movedLink = (old: string) => path.join(moved, path.relative(f.projectDir, old));
  const deliverable = movedLink(delivery.deliverableLink);
  const slotLink = movedLink(current.outLink);
  expect(fs.existsSync(deliverable)).toBe(canSymlink);
  if (canSymlink) expect(read(path.join(deliverable, HOURLY))).toBe(GROSS);
  expect(fs.existsSync(slotLink)).toBe(!windows);
  if (!windows) fs.unlinkSync(slotLink); // Exercise missing-link repair where Junctions are not a native primitive.
  const repair = () => RepairLinksResultSchema.parse(f.command(f.root, ["project", "repair-links", "--project", moved]).data);
  expect(repair()).toMatchObject({ checkedCount: 2, createdCount: windows ? 0 : 1,
    repairedCount: (windows ? 1 : 0) + (canSymlink ? 0 : 1), unchangedCount: canSymlink ? 1 : 0 });
  expect(read(path.join(deliverable, HOURLY))).toBe(GROSS);
  expect(read(path.join(slotLink, HOURLY))).toBe(GROSS);
  expect(repair()).toMatchObject({ checkedCount: 2, unchangedCount: 2, repairedCount: 0, createdCount: 0 });

  if (windows) fs.rmdirSync(deliverable);
  else fs.unlinkSync(deliverable);
  fs.mkdirSync(deliverable);
  const keep = path.join(deliverable, "customer-notes.txt");
  fs.writeFileSync(keep, "Do not overwrite.\n");
  const before = snapshot(f.root);
  expect(f.command(f.root, ["project", "repair-links", "--project", moved], { exit: 3 }).error?.code).toBe("REAL_PATH_CONFLICT");
  expect(snapshot(f.root)).toEqual(before);
}), 60_000);
