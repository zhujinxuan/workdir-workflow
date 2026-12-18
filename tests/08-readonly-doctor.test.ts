import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { BlobPruneResultSchema } from "../src/schemas/blob.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { AttachVerifyResultSchema, DeliverResultSchema, PackDeliveryResultSchema, SlotSetResultSchema } from "../src/schemas/delivery.ts";
import { DoctorReportSchema, type DoctorReport } from "../src/schemas/doctor.ts";
import { DraftCreateResultSchema, SealResultSchema } from "../src/schemas/draft.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { PackageManifestSchema, parseSpecYaml } from "../src/schemas/package.ts";
import { createRemovableMirrorFixture } from "./fixtures/removable-mirror.ts";

const cli = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");

interface Fixture {
  root: string;
  run: (args: readonly string[], cwd?: string) => { exit: number; stdout: string; stderr: string };
  command: (args: readonly string[], cwd?: string) => unknown;
  newCase: (slug: string) => string;
  source: (caseDir: string, name: string) => { pkgId: string; storeDir: string };
  draft: (caseDir: string, name: string) => { draftId: string; draftDir: string };
  seal: (caseDir: string, name: string, parent: string, role?: "build" | "verify", check?: boolean) => { pkgId: string; storeDir: string };
  doctor: (scope: "case" | "project", cwd: string, exit: 0 | 1) => DoctorReport;
}

function fixture(fn: (f: Fixture) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-doctor-"));
  try {
    fn(setup(root));
  } finally {
    // Ingest makes the Source link and its CAS inode read-only.
    for (const [file, entry] of Object.entries(snapshot(root))) {
      if (entry.kind === "file") fs.chmodSync(path.join(root, file), 0o666);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function setup(root: string): Fixture {
  const config = path.join(root, "wpkg.config.json");
  const workdirs = path.join(root, "workdirs");
  const hdd = createRemovableMirrorFixture(root);
  fs.writeFileSync(config, JSON.stringify({
    defaultRoot: workdirs,
    mirrors: hdd.mirrors,
  }));
  function run(args: readonly string[], cwd = root, timeout?: number) {
    const p = Bun.spawnSync([process.execPath, "--preload", hdd.options.preload, cli, ...args, "--config", config], {
      cwd, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, ...hdd.options.env, TZ: "UTC" },
      ...(timeout === undefined ? {} : { timeout }),
    });
    return { exit: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  }
  function command(args: readonly string[], cwd?: string) {
    const result = run([...args, "--json"], cwd);
    if (result.exit !== 0) throw new Error(`${args.join(" ")}: ${result.stdout}${result.stderr}`);
    return CliEnvelopeSchema.parse(JSON.parse(result.stdout)).data;
  }
  function newCase(slug: string) {
    return CaseNewResultSchema.parse(command(["case", "new", slug, "--project", "study"])).caseDir;
  }
  function source(caseDir: string, name: string) {
    const raw = path.join(root, `${name}.txt`);
    fs.writeFileSync(raw, `source ${name}`);
    return IngestResultSchema.parse(command(["pkg", "ingest", name, "--from", raw], caseDir));
  }
  function draft(caseDir: string, name: string) {
    return DraftCreateResultSchema.parse(command([
      "pkg", "draft", "new", name, "--role", "build", "--mode", "scripted",
    ], caseDir));
  }
  function seal(caseDir: string, name: string, parent: string, role: "build" | "verify" = "build", check = false) {
    const { draftDir, draftId } = draft(caseDir, name);
    fs.writeFileSync(path.join(draftDir, "spec.yaml"), YAML.stringify({
      schema: "workdir-pkg-spec/v5", role, inputs: { parent: { pkg: parent } }, params: {},
      impl: { mode: "scripted", runtime: { kind: "system", name: "bun", version: "test" }, entrypoint: ["bun", "scripts/run.ts"] },
    }));
    fs.writeFileSync(path.join(draftDir, "scripts", "run.ts"), `
import fs from "node:fs";
import path from "node:path";
const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, "utf8"));
fs.writeFileSync(path.join(ctx.out_dir, "result.txt"), ${JSON.stringify(name)});
`);
    if (check) fs.writeFileSync(path.join(draftDir, "check.py"), "print('self check')\n");
    return SealResultSchema.parse(command(["pkg", "seal", draftId], caseDir));
  }
  function doctor(scope: "case" | "project", cwd: string, exit: 0 | 1) {
    const before = snapshot(root);
    // Bound Doctor separately from fixture setup, even if a Link were followed recursively.
    const result = run([scope, "doctor", "--json"], cwd, 5_000);
    expect(snapshot(root)).toEqual(before);
    expect(result).toMatchObject({ exit, stderr: "" });
    const envelope = CliEnvelopeSchema.parse(JSON.parse(result.stdout));
    expect(envelope).toMatchObject({ ok: exit === 0, command: `${scope} doctor`, exitCode: exit });
    const report = DoctorReportSchema.parse(exit === 0 ? envelope.data : envelope.error?.details);
    expect(report.scope).toBe(scope);
    return report;
  }
  return { root, run, command, newCase, source, draft, seal, doctor };
}

interface SnapshotEntry {
  kind: "file" | "directory" | "link";
  content: string;
  mtime: number;
  ctime: number;
  birthtime: number;
  mode: number;
}

function snapshot(root: string) {
  const entries: Record<string, SnapshotEntry> = {};
  function visit(file: string): void {
    const s = fs.lstatSync(file);
    const kind = s.isSymbolicLink() ? "link" : s.isDirectory() ? "directory" : "file";
    const content = kind === "link" ? fs.readlinkSync(file) : kind === "file" ? fs.readFileSync(file).toString("base64") : "";
    entries[path.relative(root, file)] = { kind, content, mtime: s.mtimeMs, ctime: s.ctimeMs, birthtime: s.birthtimeMs, mode: s.mode };
    if (kind === "directory") for (const name of fs.readdirSync(file)) visit(path.join(file, name));
  }
  visit(root);
  return entries;
}

function linkDir(target: string, link: string): void {
  // Windows junctions need no symlink privilege (including on CI with Developer Mode off).
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

test("case Doctor accepts healthy packages and classifies missing Source bytes as dehydrated without materializing", () => fixture(f => {
  const caseDir = f.newCase("case-health");
  const src = f.source(caseDir, "raw");
  const build = f.seal(caseDir, "build", src.pkgId);
  expect(f.doctor("case", caseDir, 0).findings).toEqual([]);
  f.command(["blob", "push", caseDir], caseDir);
  BlobPruneResultSchema.parse(f.command(["blob", "prune", "--budget", "0B"], caseDir));
  expect(fs.existsSync(path.join(src.storeDir, "out", "raw.txt"))).toBe(false);
  expect(f.doctor("case", caseDir, 0).findings).toEqual([
    expect.objectContaining({ code: "SOURCE_DEHYDRATED", severity: "info", message: expect.stringContaining("dehydrated (pullable)") }),
  ]);
  fs.writeFileSync(path.join(build.storeDir, "out", "result.txt"), "changed bytes");
  expect(f.doctor("case", caseDir, 1).findings).toContainEqual(expect.objectContaining({ code: "TREE_FILE_MISMATCH", severity: "blocker" }));
}));

test("case Doctor rejects a malformed persisted Source Recipe with a strict JSON blocker report", () => fixture(f => {
  const caseDir = f.newCase("invalid-source-spec");
  const source = f.source(caseDir, "raw");
  const specPath = path.join(source.storeDir, "spec.yaml");
  const spec = parseSpecYaml(fs.readFileSync(specPath, "utf8"));
  expect(spec.role).toBe("source");
  fs.writeFileSync(specPath, YAML.stringify({
    ...spec,
    impl: { ...spec.impl, runtime: { ...spec.impl.runtime, unexpected: true } },
  }));

  const before = snapshot(f.root);
  const result = f.run(["case", "doctor", "--json"], caseDir);
  expect(snapshot(f.root)).toEqual(before);
  expect(result).toMatchObject({ exit: 1, stderr: "" });
  const envelope = CliEnvelopeSchema.parse(JSON.parse(result.stdout));
  if (envelope.ok) throw new Error("Expected the malformed Source Recipe to block Doctor");
  expect(envelope.error.code).toBe("DOCTOR_BLOCKERS");
  const report = DoctorReportSchema.parse(envelope.error.details);
  const { findings } = report;
  expect(findings).toEqual([{
    code: "SPEC_MISMATCH",
    severity: "blocker",
    path: `store/${path.basename(source.storeDir)}/spec.yaml`,
    pkgId: source.pkgId,
    message: expect.stringContaining("unexpected"),
  }]);

  expect(CliEnvelopeSchema.safeParse({
    ...envelope,
    error: {
      ...envelope.error,
      details: { ...report, findings: [{ ...findings[0], unexpected: true }] },
    },
  }).success).toBe(false);

  const targetCase = f.newCase("copy-invalid-spec");
  const copy = f.run(["case", "copy", source.pkgId, "--from-case", caseDir, "--json"], targetCase);
  expect(copy).toMatchObject({ exit: 4, stderr: "" });
  const failure = CliEnvelopeSchema.parse(JSON.parse(copy.stdout));
  if (failure.ok) throw new Error("Expected Closure Copy to refuse a malformed Source Recipe");
  expect(failure.error.code).toBe("INVALID_SPEC_SCHEMA");
  expect(failure.error.details).toEqual({
    issues: [{
      code: "unrecognized_keys",
      path: ["impl", "runtime"],
      message: expect.stringContaining("unexpected"),
    }],
  });
  expect(fs.readdirSync(path.join(targetCase, "store"))).toEqual([]);
}));

test("case Doctor reports file and spec tampering, wrong closure parent IDs, staging, and malformed siblings without aborting", () => fixture(f => {
  const caseDir = f.newCase("tampered");
  const src = f.source(caseDir, "source");
  const other = f.source(caseDir, "other");
  const build = f.seal(caseDir, "with-check", src.pkgId, "build", true);
  const specPath = path.join(build.storeDir, "spec.yaml");
  fs.appendFileSync(specPath, "# formatting is not identity\n");
  expect(f.doctor("case", caseDir, 0).findings).toEqual([]);
  const spec = fs.readFileSync(specPath, "utf8");
  fs.writeFileSync(specPath, spec.replace("scripts/run.ts", "scripts/not-the-recipe.ts"));
  fs.writeFileSync(path.join(build.storeDir, "check.py"), "raise AssertionError('not executed')\n");
  fs.writeFileSync(path.join(build.storeDir, "scripts", "run.ts"), "changed recipe");
  fs.writeFileSync(path.join(build.storeDir, "config", "extra.json"), "{}");
  const manifestPath = path.join(build.storeDir, "manifest.json");
  const manifest = PackageManifestSchema.parse(JSON.parse(fs.readFileSync(manifestPath, "utf8")));
  const implHash = manifest.hashes.impl;
  const wrongHash = `sha256:${"0".repeat(64)}`;
  manifest.hashes.impl = wrongHash;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  fs.copyFileSync(path.join(other.storeDir, "manifest.json"), path.join(src.storeDir, "manifest.json"));
  const store = path.join(caseDir, "store");
  fs.mkdirSync(path.join(store, "aaa-00000000"));
  fs.writeFileSync(path.join(store, "aaa-00000000", "manifest.json"), "not JSON");
  fs.mkdirSync(path.join(store, ".staging-interrupted-1234"));
  const { findings } = f.doctor("case", caseDir, 1);
  expect(findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "INVALID_MANIFEST" }),
    expect.objectContaining({ code: "MANIFEST_HASH_MISMATCH", expected: implHash, actual: wrongHash }),
    expect.objectContaining({ code: "SPEC_MISMATCH" }),
    expect.objectContaining({ code: "SELF_CHECK_MISMATCH" }),
    expect.objectContaining({ code: "TREE_FILE_MISMATCH", path: expect.stringContaining("scripts/run.ts") }),
    expect.objectContaining({ code: "TREE_FILE_UNEXPECTED", path: expect.stringContaining("config/extra.json") }),
    expect.objectContaining({ code: "CLOSURE_PARENT_MISMATCH", expected: src.pkgId, actual: other.pkgId, slot: "parent" }),
    expect.objectContaining({ code: "LEFTOVER_STAGING" }),
  ]));
}));

test("project Doctor audits actual Delivery and Slot links, archive parity and pruning, and skips frozen siblings", () => fixture(f => {
  const caseDir = f.newCase("links");
  const projectDir = path.dirname(caseDir);
  const src = f.source(caseDir, "raw");
  const build = f.seal(caseDir, "delivery-build", src.pkgId);
  const verify = f.seal(caseDir, "delivery-verify", build.pkgId, "verify");
  const delivery = DeliverResultSchema.parse(f.command([
    "project", "deliver", build.pkgId, "--slug", "ship",
  ], projectDir));
  AttachVerifyResultSchema.parse(f.command(["project", "deliver", "attach-verify", delivery.folderName, verify.pkgId, "--name", "qc"], projectDir));
  SlotSetResultSchema.parse(f.command(["project", "slot", "set", "baseline", src.pkgId, "--note", "baseline input"], projectDir));
  const archive = PackDeliveryResultSchema.parse(f.command([
    "project", "deliver", "pack", delivery.folderName,
  ], projectDir)).bundleAbsPath;
  f.command(["project", "dispatch", delivery.folderName, "--bundle", archive,
    "--channel", "email", "--recipient", "Reviewer", "--operator", "Auditor"], projectDir);
  const frozen = path.join(projectDir, "2000-01-01-frozen");
  fs.mkdirSync(path.join(frozen, "store", ".staging-ignored"), { recursive: true });
  fs.mkdirSync(path.join(frozen, "drafts", "do-not-read"), { recursive: true });
  fs.writeFileSync(path.join(frozen, "workdir-dag.yaml"), "format: 4\n");
  expect(f.doctor("project", projectDir, 0).findings).toEqual([]);
  const frozenBefore = snapshot(f.root);
  for (const scope of ["project", "case"]) {
    const refused = f.run([scope, "doctor", "--json"], frozen);
    expect(refused.exit).toBe(2);
    expect(CliEnvelopeSchema.parse(JSON.parse(refused.stdout)).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
  }
  expect(snapshot(f.root)).toEqual(frozenBefore);

  fs.appendFileSync(archive, "corrupt");
  expect(f.doctor("project", projectDir, 1).findings).toContainEqual(expect.objectContaining({ code: "BUNDLE_HASH_MISMATCH" }));
  fs.unlinkSync(archive);
  expect(f.doctor("project", projectDir, 0).findings).toEqual([expect.objectContaining({ code: "BUNDLE_PRUNED", severity: "info" })]);

  const deliveryLink = path.join(delivery.deliveryDir, "deliverable");
  const removeLink = process.platform === "win32" ? fs.rmdirSync : fs.unlinkSync;
  removeLink(deliveryLink);
  linkDir(path.join(verify.storeDir, "out"), deliveryLink);
  const verifyLink = path.join(delivery.deliveryDir, "verification", "qc");
  removeLink(verifyLink);
  const slotLink = path.join(projectDir, "registry", "current", "baseline", "out");
  removeLink(slotLink);
  fs.mkdirSync(slotLink); // Doctor must neither accept nor replace an ordinary directory.
  expect(f.doctor("project", projectDir, 1).findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "LINK_TARGET_PKG_ID_MISMATCH", expected: build.pkgId, actual: verify.pkgId }),
    expect.objectContaining({ code: "LINK_MISSING", path: expect.stringContaining("verification/qc") }),
    expect.objectContaining({ code: "LINK_NOT_DIRECTORY_LINK", path: expect.stringContaining("current/baseline/out") }),
    expect.objectContaining({ code: "BUNDLE_PRUNED" }),
  ]));
  const absentTarget = path.join(f.root, "temporary-target");
  fs.mkdirSync(absentTarget);
  linkDir(absentTarget, verifyLink);
  fs.rmdirSync(absentTarget);
  expect(f.doctor("project", projectDir, 1).findings).toContainEqual(expect.objectContaining({
    code: "LINK_TARGET_UNREACHABLE", path: expect.stringContaining("verification/qc"), expected: verify.pkgId, actual: null,
  }));
  expect(f.doctor("case", caseDir, 0).findings).toEqual([]);
}));

test("Doctor reports depth and active drafts but never traverses Store or output directory links", () => fixture(f => {
  const caseDir = f.newCase("depth");
  let parent = f.source(caseDir, "root");
  for (let i = 1; i <= 5; i++) parent = f.seal(caseDir, `build-${i}`, parent.pkgId);
  f.seal(caseDir, "verification", parent.pkgId, "verify");
  f.draft(caseDir, "unfinished");
  const { findings } = f.doctor("case", caseDir, 0);
  expect(findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "LINEAGE_TOO_DEEP", pkgId: parent.pkgId, expected: 4, actual: 5, severity: "advisory" }),
    expect.objectContaining({ code: "ACTIVE_DRAFT", severity: "advisory" }),
  ]));
  expect(findings).toHaveLength(2);
  const out = path.join(parent.storeDir, "out");
  linkDir(out, path.join(out, "loop"));
  linkDir(parent.storeDir, path.join(caseDir, "store", "alias-01234567"));
  expect(f.doctor("case", caseDir, 1).findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "UNSAFE_ENTRY", path: expect.stringContaining("out/loop") }),
    expect.objectContaining({ code: "UNSAFE_ENTRY", path: expect.stringContaining("alias-01234567") }),
  ]));
}), 30_000);
