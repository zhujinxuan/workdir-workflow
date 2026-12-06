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
  readonly projectDir: string;
  readonly call: (...tokens: string[]) => CliEnvelope;
  readonly callHuman: (...tokens: string[]) => { exitCode: number; stderr: string };
  readonly callConcurrent: (...tokens: string[]) => Promise<CliEnvelope>;
  readonly ingest: (contents: string) => IngestResult;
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
  function ingest(contents: string) {
    const file = path.join(root, "value.txt");
    fs.writeFileSync(file, contents);
    return IngestResultSchema.parse(call("pkg", "ingest", "source", "--case", caseDir, "--from", file).data);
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
  return { call, callHuman, callConcurrent, ingest, build, setArgs, check, projectDir: path.dirname(caseDir) };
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
