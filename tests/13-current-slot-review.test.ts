import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema, type CliEnvelope } from "../src/schemas/cli.ts";
import { RepairLinksResultSchema, SlotListResultSchema, SlotSetResultSchema, SlotYamlSchema, type SlotSetResult } from "../src/schemas/delivery.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { PackageTraceResultSchema } from "../src/schemas/package.ts";

const cli = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");

interface SlotFixture {
  readonly caseDir: string;
  readonly defaultRoot: string;
  readonly call: (...tokens: string[]) => CliEnvelope;
  readonly ingest: (contents: string) => { pkgId: string; storeDir: string };
  readonly setArgs: (id: string, slot?: string) => string[];
  readonly concurrentSet: (id: string) => Promise<SlotSetResult>;
}

async function fixture(run: (context: SlotFixture) => Promise<void> | void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-slot-review-"));
  try {
    await run(createFixture(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function createFixture(root: string) {
  const defaultRoot = path.join(root, "workdirs");
  const config = path.join(root, "config.json");
  fs.writeFileSync(config, JSON.stringify({ defaultRoot }));
  const args = (...tokens: string[]) => ["bun", cli, ...tokens, "--config", config, "--json"];
  const env = { ...process.env, WPKG_FORCE_JUNCTION: process.platform === "win32" ? "1" : "0" };
  function call(...tokens: string[]) {
    const result = Bun.spawnSync(args(...tokens), { cwd: root, env, stderr: "pipe", stdout: "pipe" });
    const envelope = CliEnvelopeSchema.parse(JSON.parse(result.stdout.toString()));
    expect(result.exitCode).toBe(envelope.exitCode);
    return envelope;
  }
  const caseDir = CaseNewResultSchema.parse(call("case", "new", "review", "--project", "demo").data).caseDir;
  function ingest(contents: string) {
    const file = path.join(root, "value.txt");
    fs.writeFileSync(file, contents);
    return IngestResultSchema.parse(call("pkg", "ingest", `source-${contents}`, "--case", caseDir, "--from", file).data);
  }
  function setArgs(id: string, slot = "official") {
    return ["project", "slot", "set", slot, id, "--project", "demo", "--note", "reviewed"];
  }
  async function concurrentSet(id: string) {
    const process = Bun.spawn(args(...setArgs(id)), { cwd: root, env, stderr: "pipe", stdout: "pipe" });
    const [exitCode, text] = await Promise.all([process.exited, new Response(process.stdout).text()]);
    if (exitCode !== 0) throw new Error(`slot set failed with exit ${exitCode}: ${text}`);
    return SlotSetResultSchema.parse(CliEnvelopeSchema.parse(JSON.parse(text)).data);
  }
  return { call, caseDir, ingest, setArgs, concurrentSet, defaultRoot };
}

test("concurrent promotions publish one complete generation and form a serialized predecessor chain", () => fixture(async f => {
  const a = f.ingest("a");
  const b = f.ingest("b");
  const c = f.ingest("c");
  const initial = SlotSetResultSchema.parse(f.call(...f.setArgs(a.pkgId)).data);
  const original = fs.realpathSync(initial.slotDir);
  const [bSet, cSet] = await Promise.all([f.concurrentSet(b.pkgId), f.concurrentSet(c.pkgId)]);
  const list = SlotListResultSchema.parse(f.call("project", "slot", "list", "--project", "demo").data);
  expect(list.slots).toHaveLength(1);
  const [active] = list.slots;
  if (active === undefined) throw new Error("Current Slot was not listed");
  expect(active?.linkHealthy).toBe(true);
  const disk = SlotYamlSchema.parse(YAML.parse(fs.readFileSync(initial.slotYamlPath, "utf8")));
  const [latest, prior] = disk.pkg_id === b.pkgId ? [bSet, cSet] : [cSet, bSet];
  expect(disk).toEqual(active.slotData);
  expect(disk.pkg_id).toBe(latest.slotData.pkg_id);
  expect(disk.previous_pkg_id).toBe(prior.slotData.pkg_id);
  expect(prior.slotData.previous_pkg_id).toBe(a.pkgId);
  expect(fs.readFileSync(path.join(initial.outLink, "value.txt"), "utf8")).toBe(disk.pkg_id === b.pkgId ? "b" : "c");
  expect(fs.readFileSync(path.join(original, "out", "value.txt"), "utf8")).toBe("a");
  expect(SlotYamlSchema.parse(YAML.parse(fs.readFileSync(path.join(original, "slot.yaml"), "utf8"))).pkg_id).toBe(a.pkgId);
}));

test("a failed update leaves the published pair intact and occupied real paths are untouched", () => fixture(f => {
  const a = f.ingest("a");
  const b = f.ingest("b");
  const initial = SlotSetResultSchema.parse(f.call(...f.setArgs(a.pkgId)).data);
  const bytes = fs.readFileSync(initial.slotYamlPath);
  fs.renameSync(path.join(b.storeDir, "out"), path.join(b.storeDir, "unavailable"));
  expect(f.call(...f.setArgs(b.pkgId)).ok).toBe(false);
  expect(fs.readFileSync(initial.slotYamlPath)).toEqual(bytes);
  expect(fs.readFileSync(path.join(initial.outLink, "value.txt"), "utf8")).toBe("a");
  const real = path.join(path.dirname(initial.slotDir), "occupied");
  fs.mkdirSync(real);
  const protectedFile = path.join(real, "slot.yaml");
  fs.writeFileSync(protectedFile, "manual evidence");
  expect(f.call(...f.setArgs(a.pkgId, "occupied")).error?.code).toBe("REAL_PATH_CONFLICT");
  expect(fs.readFileSync(protectedFile, "utf8")).toBe("manual evidence");

  const removeLink = process.platform === "win32" ? fs.rmdirSync : fs.unlinkSync;
  removeLink(initial.outLink);
  fs.mkdirSync(initial.outLink);
  const sample = path.join(initial.outLink, "user.txt");
  fs.writeFileSync(sample, "preserve existing output");
  expect(f.call(...f.setArgs(a.pkgId)).error?.code).toBe("REAL_PATH_CONFLICT");
  expect(fs.readFileSync(initial.slotYamlPath)).toEqual(bytes);
  expect(fs.readFileSync(sample, "utf8")).toBe("preserve existing output");
}));

test("repair after a Project move selects the exact committed slot generation", () => fixture(f => {
  const a = f.ingest("a");
  const b = f.ingest("b");
  SlotSetResultSchema.parse(f.call(...f.setArgs(a.pkgId)).data);
  SlotSetResultSchema.parse(f.call(...f.setArgs(b.pkgId)).data);
  const moved = path.join(f.defaultRoot, "renamed");
  fs.renameSync(path.join(f.defaultRoot, "demo"), moved);
  const slotDir = path.join(moved, "registry", "current", "official");
  const traced = PackageTraceResultSchema.parse(f.call("pkg", "trace", "current:official", "--case", path.join(moved, path.basename(f.caseDir))).data);
  expect(traced.nodes[0]?.pkgId).toBe(b.pkgId);
  const repair = RepairLinksResultSchema.parse(f.call("project", "repair-links", "--project", "renamed").data);
  expect(repair.items).toHaveLength(1);
  expect(repair.items[0]?.action).toBe(process.platform === "win32" ? "repaired" : "unchanged");
  expect(fs.readFileSync(path.join(slotDir, "out", "value.txt"), "utf8")).toBe("b");
  expect(SlotYamlSchema.parse(YAML.parse(fs.readFileSync(path.join(slotDir, "slot.yaml"), "utf8"))).pkg_id).toBe(b.pkgId);
}));

test("repair restores a missing public Slot only from the last committed selection", () => fixture(f => {
  const a = f.ingest("a");
  const b = f.ingest("b");
  const first = SlotSetResultSchema.parse(f.call(...f.setArgs(a.pkgId)).data);
  const last = SlotSetResultSchema.parse(f.call(...f.setArgs(b.pkgId)).data);
  const selected = fs.realpathSync(last.slotDir);
  const remove = process.platform === "win32" ? fs.rmdirSync : fs.unlinkSync;
  const authority = path.resolve(path.dirname(first.slotDir), fs.readlinkSync(first.slotDir));
  remove(last.slotDir);
  expect(fs.existsSync(last.slotYamlPath)).toBe(false);
  const unhealthy = SlotListResultSchema.parse(f.call("project", "slot", "list", "--project", "demo").data);
  expect(unhealthy.slots).toMatchObject([{ linkHealthy: false, slotData: { pkg_id: b.pkgId } }]);

  fs.mkdirSync(last.slotDir);
  const evidence = path.join(last.slotDir, "evidence.txt");
  fs.writeFileSync(evidence, "retain manual evidence");
  expect(f.call("project", "repair-links", "--project", "demo").error?.code).toBe("REAL_PATH_CONFLICT");
  expect(fs.readFileSync(evidence, "utf8")).toBe("retain manual evidence");
  fs.unlinkSync(evidence);
  fs.rmdirSync(last.slotDir);

  const repaired = RepairLinksResultSchema.parse(f.call("project", "repair-links", "--project", "demo").data);
  expect(repaired.createdCount).toBe(1);
  expect(fs.realpathSync(last.slotDir)).toBe(selected);
  expect(fs.readFileSync(path.join(last.outLink, "value.txt"), "utf8")).toBe("b");
  expect(SlotYamlSchema.parse(YAML.parse(fs.readFileSync(last.slotYamlPath, "utf8"))).pkg_id).toBe(b.pkgId);

  remove(last.slotDir);
  remove(authority);
  const refused = f.call("project", "repair-links", "--project", "demo");
  expect(refused.exitCode).toBe(3);
  expect(refused.error?.code).toBe("SLOT_RECOVERY_UNPROVEN");
  expect(fs.existsSync(last.slotDir)).toBe(false);
  expect(fs.readFileSync(path.join(selected, "out", "value.txt"), "utf8")).toBe("b");
}));

test("explicit promotion retries an interrupted initial publication without using its orphan generation", () => fixture(f => {
  const first = f.ingest("a");
  const retry = f.ingest("b");
  const slotDir = path.join(f.defaultRoot, "demo", "registry", "current", "official");
  const root = path.dirname(f.defaultRoot);
  const preload = path.join(root, "interrupt-slot.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    const symlink = fs.symlinkSync;
    fs.symlinkSync = (target, destination, kind) => {
      symlink(target, destination, kind);
      if (destination === ${JSON.stringify(slotDir)}) process.exit(73);
    };
  `);
  const interrupted = Bun.spawnSync([
    process.execPath, "--preload", preload, cli, ...f.setArgs(first.pkgId), "--config", path.join(root, "config.json"), "--json",
  ], { cwd: root, env: { ...process.env, WPKG_FORCE_JUNCTION: process.platform === "win32" ? "1" : "0" }, stdout: "pipe", stderr: "pipe" });
  expect(interrupted.exitCode).toBe(73);
  const publicTarget = fs.readlinkSync(slotDir);
  expect(fs.existsSync(slotDir)).toBe(false);
  expect(f.call("project", "repair-links", "--project", "demo").error?.code).toBe("SLOT_RECOVERY_UNPROVEN");

  const promoted = SlotSetResultSchema.parse(f.call(...f.setArgs(retry.pkgId)).data);
  expect(fs.readlinkSync(slotDir)).toBe(publicTarget);
  expect(promoted.slotData.pkg_id).toBe(retry.pkgId);
  expect(promoted.slotData.previous_pkg_id).toBeUndefined();
  expect(fs.readFileSync(path.join(promoted.outLink, "value.txt"), "utf8")).toBe("b");
}));
