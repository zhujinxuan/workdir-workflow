import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import type { z } from "zod";
import { analyzeSlotConsistency } from "../src/core/slot-consistency.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema, type CliEnvelope } from "../src/schemas/cli.ts";
import { SlotCheckResultSchema, SlotSetResultSchema, SlotYamlSchema } from "../src/schemas/delivery.ts";
import { DraftCreateResultSchema, SealResultSchema, type SealResult } from "../src/schemas/draft.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { PackageManifestSchema, type InputSlot, type PackageManifest } from "../src/schemas/package.ts";

const cli = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");

type IngestResult = z.infer<typeof IngestResultSchema>;

interface Fixture {
  readonly caseDir: string;
  readonly projectDir: string;
  readonly call: (...tokens: string[]) => CliEnvelope;
  readonly callHuman: (...tokens: string[]) => { exitCode: number; stderr: string };
  readonly callConcurrent: (...tokens: string[]) => Promise<CliEnvelope>;
  readonly ingest: (contents: string, slug?: string, caseDir?: string) => IngestResult;
  readonly build: (inputs: Record<string, InputSlot>) => SealResult;
  readonly setArgs: (slot: string, pkgId: string, ...flags: string[]) => string[];
  readonly check: (...tokens: string[]) => CliEnvelope;
}

async function fixture(run: (context: Fixture) => void | Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-slot-consistency-"));
  try {
    await run(createFixture(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function createFixture(root: string): Fixture {
  const defaultRoot = path.join(root, "workdirs");
  const config = path.join(root, "config.json");
  fs.writeFileSync(config, JSON.stringify({ defaultRoot }));
  const command = (...tokens: string[]) => ["bun", cli, ...tokens, "--config", config];
  const env = { ...process.env, WPKG_FORCE_JUNCTION: process.platform === "win32" ? "1" : "0" };
  const options = { cwd: root, env, stdout: "pipe", stderr: "pipe" } as const;
  function envelope(exitCode: number, output: string): CliEnvelope {
    const parsed = CliEnvelopeSchema.parse(JSON.parse(output));
    expect(exitCode).toBe(parsed.exitCode);
    return parsed;
  }
  function call(...tokens: string[]) {
    const result = Bun.spawnSync(command(...tokens, "--json"), options);
    return envelope(result.exitCode, result.stdout.toString());
  }
  function callHuman(...tokens: string[]) {
    const result = Bun.spawnSync(command(...tokens), options);
    return { exitCode: result.exitCode, stderr: result.stderr.toString() };
  }
  async function callConcurrent(...tokens: string[]) {
    const proc = Bun.spawn(command(...tokens, "--json"), options);
    const [exitCode, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    return envelope(exitCode, output);
  }
  const caseDir = CaseNewResultSchema.parse(call("case", "new", "review", "--project", "demo").data).caseDir;
  function ingest(contents: string, slug = "source", targetCase = caseDir) {
    const file = path.join(root, "value.txt");
    fs.writeFileSync(file, contents);
    return IngestResultSchema.parse(call("pkg", "ingest", slug, "--case", targetCase, "--from", file).data);
  }
  function build(inputs: Record<string, InputSlot>) {
    const draft = DraftCreateResultSchema.parse(
      call("pkg", "draft", "new", "baseline", "--role", "build", "--mode", "scripted", "--case", caseDir).data,
    );
    fs.writeFileSync(path.join(draft.draftDir, "scripts", "run.ts"), `
import fs from "node:fs";
import path from "node:path";
const { out_dir } = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, "utf8"));
fs.writeFileSync(path.join(out_dir, "baseline.txt"), "baseline");
`, "utf8");
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify({
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs,
      params: {},
      impl: {
        mode: "scripted",
        runtime: { kind: "system", name: "bun", version: "1.x" },
        entrypoint: ["bun", "scripts/run.ts"],
      },
    }), "utf8");
    return SealResultSchema.parse(call("pkg", "seal", draft.draftId, "--case", caseDir).data);
  }
  function setArgs(slot: string, pkgId: string, ...flags: string[]) {
    return ["project", "slot", "set", slot, pkgId, "--project", "demo", "--note", "reviewed", ...flags];
  }
  const check = (...tokens: string[]) => call("project", "slot", "check", "--project", "demo", ...tokens);
  return { call, callHuman, callConcurrent, ingest, build, setArgs, check, caseDir, projectDir: path.dirname(caseDir) };
}

test("slot set rejects same-origin content divergence before publishing a new Slot", () => fixture(f => {
  const a = f.ingest("first");
  const b = f.ingest("second");
  expect(f.call(...f.setArgs("official", a.pkgId)).exitCode).toBe(0);

  const result = f.call(...f.setArgs("other", b.pkgId));
  expect(result.exitCode).toBe(3);
  expect(result.error?.code).toBe("SLOT_DIVERGENCE");
  expect(SlotCheckResultSchema.parse(result.error?.details).findings).toEqual([
    {
      left: a.pkgId < b.pkgId ? { pkgId: a.pkgId, roots: ["official"] } : { pkgId: b.pkgId, roots: ["other"] },
      right: a.pkgId < b.pkgId ? { pkgId: b.pkgId, roots: ["other"] } : { pkgId: a.pkgId, roots: ["official"] },
      signals: ["origin_case_slug"],
      outputsEqual: false,
      diffSummary: { onlyInLeft: [], onlyInRight: [], modified: ["value.txt"] },
    },
  ]);
  expect(fs.existsSync(path.join(f.projectDir, "registry", "current", "other"))).toBe(false);
}));

test("slot set prints byte parity and records an explicit divergence acknowledgement", () => fixture(f => {
  const a = f.ingest("first");
  const b = f.ingest("second");
  expect(f.call(...f.setArgs("official", a.pkgId)).exitCode).toBe(0);

  const human = f.callHuman(...f.setArgs("other", b.pkgId));
  expect(human.exitCode).toBe(3);
  expect(human.stderr).toContain("Output bytes: different (outputsEqual=false)");
  expect(human.stderr).toContain("Modified: value.txt");

  expect(f.call(...f.setArgs("other", b.pkgId, "--allow-divergence")).exitCode).toBe(2);
  expect(f.call(...f.setArgs("other", b.pkgId, "--allow-divergence", "--reason", "  ")).exitCode).toBe(2);
  const allowed = f.call(...f.setArgs("other", b.pkgId, "--allow-divergence", "--reason", "  deliberate comparison  "));
  expect(allowed.exitCode).toBe(0);
  const change = SlotSetResultSchema.parse(allowed.data);
  const disk = SlotYamlSchema.parse(YAML.parse(fs.readFileSync(change.slotYamlPath, "utf8")));
  expect(disk.divergence_override).toEqual({
    acknowledged_at: disk.updated_at,
    reason: "deliberate comparison",
    finding_count: 1,
  });
  expect(f.check("--slot", "other").error?.code).toBe("SLOT_DIVERGENCE");
  expect(f.check("official", "current:other").error?.code).toBe("SLOT_DIVERGENCE");
  const converged = f.call(...f.setArgs("other", a.pkgId));
  expect(SlotSetResultSchema.parse(converged.data).slotData.divergence_override).toBeUndefined();
  expect(SlotCheckResultSchema.parse(f.check("--slot", "other").data).findings).toEqual([]);
}));

test("slot check does not initialize a registry, and slot set rejects a divergent input closure", () => fixture(f => {
  const a = f.ingest("first");
  const b = f.ingest("second");
  const before = fs.readdirSync(f.projectDir).sort();
  expect(SlotCheckResultSchema.parse(f.check().data).findings).toEqual([]);
  expect(f.check(a.pkgId, b.pkgId).error?.code).toBe("SLOT_DIVERGENCE");
  expect(fs.readdirSync(f.projectDir).sort()).toEqual(before);

  const baseline = f.build({ accepted: { pkg: a.pkgId }, stale: { pkg: b.pkgId } });
  const blocked = f.call(...f.setArgs("baseline", baseline.pkgId));
  expect(blocked.exitCode).toBe(3);
  const findings = SlotCheckResultSchema.parse(blocked.error?.details).findings;
  expect(findings).toHaveLength(1);
  expect(findings[0]?.left.roots).toEqual(["baseline"]);
  expect(findings[0]?.right.roots).toEqual(["baseline"]);
}));

test("slot check with candidates replaces the named Slot instead of comparing against its old target", () => fixture(f => {
  const a = f.ingest("first");
  const b = f.ingest("second");
  expect(f.call(...f.setArgs("official", a.pkgId)).exitCode).toBe(0);
  expect(SlotCheckResultSchema.parse(f.check("--slot", "official", b.pkgId).data).findings).toEqual([]);
  expect(f.check("--slot", "other", b.pkgId).error?.code).toBe("SLOT_DIVERGENCE");
}));

test("slot set checks the bound original even after a renamed independent ingest duplicates its Package ID", () => fixture(f => {
  const original = f.ingest("survey v1", "survey");
  const update = f.ingest("survey v2", "survey");
  expect(f.call(...f.setArgs("official", original.pkgId)).exitCode).toBe(0);
  const laterCase = CaseNewResultSchema.parse(f.call("case", "new", "z-survey", "--project", "demo").data).caseDir;
  const independent = f.ingest("survey v1", "renamed-survey", laterCase);
  expect(independent.pkgId).toBe(original.pkgId);
  expect(independent.manifest.meta.origin_case).not.toBe(path.basename(f.caseDir));

  expect(f.call(...f.setArgs("independent", independent.dirName)).exitCode).toBe(0);
  const explicit = f.check("current:official", update.pkgId);
  const promotion = f.call(...f.setArgs("updated", update.pkgId));
  for (const result of [promotion, explicit]) {
    expect(result.error?.code).toBe("SLOT_DIVERGENCE");
    const findings = SlotCheckResultSchema.parse(result.error?.details).findings;
    expect(findings).toHaveLength(1);
    const finding = findings[0]!;
    expect(finding.signals).toEqual(["origin_case_slug"]);
    expect(finding.diffSummary.modified).toEqual(["value.txt"]);
    const originalSide = finding.left.pkgId === original.pkgId ? finding.left : finding.right;
    expect(originalSide.roots).toEqual([result === promotion ? "official" : "current:official"]);
  }
  expect(f.call(...f.setArgs("updated", update.pkgId, "--allow-divergence", "--reason", "intentional")).exitCode).toBe(0);
  expect(SlotCheckResultSchema.parse(f.check("--slot", "independent").data).findings).toEqual([]);
}));

test("slot check focus excludes conflicts between unrelated active Slots", () => fixture(f => {
  const a = f.ingest("first");
  const b = f.ingest("second");
  const clean = f.ingest("separate", "unrelated");
  expect(f.call(...f.setArgs("first", a.pkgId)).exitCode).toBe(0);
  expect(f.call(...f.setArgs("second", b.pkgId, "--allow-divergence", "--reason", "intentional")).exitCode).toBe(0);
  expect(f.call(...f.setArgs("clean", clean.pkgId, "--allow-divergence", "--reason", "intentional")).exitCode).toBe(0);

  expect(f.check().error?.code).toBe("SLOT_DIVERGENCE");
  expect(SlotCheckResultSchema.parse(f.check("clean", clean.pkgId).data).findings).toEqual([]);
  expect(SlotCheckResultSchema.parse(f.check("--slot", "clean").data).findings).toEqual([]);
  expect(SlotCheckResultSchema.parse(f.check("--slot", "new", clean.pkgId).data).findings).toEqual([]);
  expect(f.check("--slot", "first").error?.code).toBe("SLOT_DIVERGENCE");
}));

test("slot check explicit roots do not read an unrelated broken Slot", () => fixture(f => {
  const pkg = f.ingest("clean");
  const good = SlotSetResultSchema.parse(f.call(...f.setArgs("good", pkg.pkgId)).data);
  const broken = SlotSetResultSchema.parse(f.call(...f.setArgs("broken", pkg.pkgId)).data);
  fs.writeFileSync(broken.slotYamlPath, "not a slot");

  expect(f.check().error?.code).toBe("INVALID_SLOT_YAML");
  expect(SlotCheckResultSchema.parse(f.check(pkg.pkgId, good.slot).data).findings).toEqual([]);
  expect(SlotCheckResultSchema.parse(f.check("current:good").data).findings).toEqual([]);
}));

test.each(["frozen", "another"])("slot set %s path refuses an active frozen generation before creating locks", targetSlot => fixture(f => {
  const pkg = f.ingest("clean");
  const active = SlotSetResultSchema.parse(f.call(...f.setArgs("frozen", pkg.pkgId)).data);
  const generation = fs.realpathSync(active.slotDir);
  fs.writeFileSync(path.join(generation, "workdir-dag.yaml"), "version: 4\n");
  // Keep only the committed generation pointer, as after a missing public Link.
  const removeLink = process.platform === "win32" ? fs.rmdirSync : fs.unlinkSync;
  removeLink(active.slotDir);
  const projectLock = path.join(f.projectDir, ".wpkg-current-slots.lock");
  const currentDir = path.dirname(active.slotDir);
  fs.unlinkSync(projectLock);
  const before = fs.readdirSync(currentDir).sort();

  const refused = f.call(...f.setArgs(targetSlot, pkg.pkgId));
  expect(refused.exitCode).toBe(2);
  expect(refused.error?.code).toBe("FROZEN_V1_V4_WORKTREE");
  expect(fs.existsSync(projectLock)).toBe(false);
  expect(fs.readdirSync(currentDir).sort()).toEqual(before);
}));

test("different Slot names cannot concurrently publish divergent targets without acknowledgement", () => fixture(async f => {
  const a = f.ingest("first");
  const b = f.ingest("second");
  const results = await Promise.all([
    f.callConcurrent(...f.setArgs("first", a.pkgId)),
    f.callConcurrent(...f.setArgs("second", b.pkgId)),
  ]);
  expect(results.map(result => result.exitCode).sort()).toEqual([0, 3]);
  expect(results.find(result => !result.ok)?.error?.code).toBe("SLOT_DIVERGENCE");
  expect(SlotCheckResultSchema.parse(f.check().data).findings).toEqual([]);
}));

const id = (hex: string) => `sha256:${hex.repeat(64)}`;

function manifest(
  hex: string,
  slug: string,
  inputs: string[] = [],
  revisedFrom?: string,
  files: Record<string, string> = {},
): PackageManifest {
  return PackageManifestSchema.parse({
    schema: "workdir-pkg-manifest/v5",
    pkg_id: id(hex),
    identity: {
      schema: "workdir-pkg-spec/v5",
      role: "build",
      inputs: Object.fromEntries(inputs.map((input, i) => [`input${i}`, { pkg: id(input) }])),
      params: {},
      config_tree: [],
      impl: { mode: "hosted", runtime: { kind: "system", name: "bun", version: "1" } },
    },
    hashes: { inputs: id("0"), spec: id("0"), impl: id("0") },
    meta: {
      slug,
      created_at: "2026-12-06T00:00:00Z",
      created_host: "fixture",
      origin_workdirs_root: "fixture",
      origin_case: "case",
      hermeticity: "assumed-pure",
      ...(revisedFrom === undefined ? {} : { revised_from: id(revisedFrom) }),
    },
    outputs: Object.entries(files).map(([file, hash]) => ({ path: file, size: 1, sha256: id(hash) })),
  });
}

test("slot consistency compares revision relatives in input closures, not trial ancestors themselves", () => {
  const records = [
    manifest("1", "model", [], undefined, { "old.txt": "1", "shared.txt": "2" }),
    manifest("2", "model", [], "1"),
    manifest("3", "model", [], "2", { "shared.txt": "3", "new.txt": "0" }),
    manifest("4", "renamed", [], "2", { "new.txt": "0", "shared.txt": "3" }),
    manifest("5", "composition", ["1", "3"]),
    manifest("6", "report", ["5"]),
  ];
  const index = new Map(records.map(record => [record.pkg_id, record]));
  const roots = [{ name: "report", pkgId: id("6") }, { name: "renamed", pkgId: id("4") }];
  const findings = analyzeSlotConsistency(roots, pkgId => index.get(pkgId));
  const old = { pkgId: id("1"), roots: ["report"] };
  const next = { pkgId: id("3"), roots: ["report"] };
  const sibling = { pkgId: id("4"), roots: ["renamed"] };
  const differences = { onlyInLeft: ["old.txt"], onlyInRight: ["new.txt"], modified: ["shared.txt"] };
  expect(findings).toEqual([
    { left: old, right: next, signals: ["revised_from_chain", "origin_case_slug"], outputsEqual: false, diffSummary: differences },
    { left: old, right: sibling, signals: ["revised_from_chain"], outputsEqual: false, diffSummary: differences },
    {
      left: next, right: sibling, signals: ["revised_from_chain"], outputsEqual: true,
      diffSummary: { onlyInLeft: [], onlyInRight: [], modified: [] },
    },
  ]);
  expect(analyzeSlotConsistency(roots.reverse(), pkgId => index.get(pkgId))).toEqual(findings);
});

test("slot consistency accepts separate roots that share the same upstream Package ID", () => {
  const records = [manifest("1", "upstream"), manifest("2", "first", ["1"]), manifest("3", "second", ["1"])];
  const index = new Map(records.map(record => [record.pkg_id, record]));
  expect(analyzeSlotConsistency(
    [{ name: "first", pkgId: id("2") }, { name: "second", pkgId: id("3") }],
    pkgId => index.get(pkgId),
  )).toEqual([]);
});

test("slot consistency keeps each ID's Case-specific input provenance and output snapshots", () => {
  const records = [
    [manifest("1", "survey", [], "a", { "value.txt": "1" }), manifest("2", "survey", [], undefined, { "value.txt": "2" }), manifest("4", "old-report", ["1"])],
    [manifest("1", "renamed-survey", [], "b", { "value.txt": "3" }), manifest("3", "latest-survey", [], "b", { "value.txt": "3" }), manifest("5", "new-report", ["1"])],
  ].map(group => new Map(group.map(record => [record.pkg_id, record])));
  expect(analyzeSlotConsistency(
    [
      { name: "old-report", pkgId: id("4"), caseIndex: 0 },
      { name: "new-report", pkgId: id("5"), caseIndex: 1 },
      { name: "resurvey", pkgId: id("2"), caseIndex: 0 },
      { name: "revised-survey", pkgId: id("3"), caseIndex: 1 },
    ],
    (pkgId, root) => records[root.caseIndex]?.get(pkgId),
  )).toEqual([
    {
      left: { pkgId: id("1"), roots: ["old-report"] },
      right: { pkgId: id("1"), roots: ["new-report"] },
      signals: ["same_id_different_outputs"],
      outputsEqual: false,
      diffSummary: { onlyInLeft: [], onlyInRight: [], modified: ["value.txt"] },
    },
    {
      left: { pkgId: id("1"), roots: ["old-report"] },
      right: { pkgId: id("2"), roots: ["resurvey"] },
      signals: ["origin_case_slug"],
      outputsEqual: false,
      diffSummary: { onlyInLeft: [], onlyInRight: [], modified: ["value.txt"] },
    },
    {
      left: { pkgId: id("1"), roots: ["new-report"] },
      right: { pkgId: id("3"), roots: ["revised-survey"] },
      signals: ["revised_from_chain"],
      outputsEqual: true,
      diffSummary: { onlyInLeft: [], onlyInRight: [], modified: [] },
    },
  ]);
});
