import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { SlotSetResultSchema } from "../src/schemas/delivery.ts";
import { DraftCreateResultSchema, SealResultSchema } from "../src/schemas/draft.ts";
import { portableFixture, snapshot } from "./fixtures/portable.ts";

function configure(f: { config: string; root: string }, root: string, hostId = "asus", authority = "asus") {
  fs.writeFileSync(f.config, JSON.stringify({ defaultRoot: f.root, hostId, projectSync: { root, authority } }));
}
const slot = (...args: string[]) => ["project", "slot", ...args];
const set = (pkg: string, name = "official") => slot("set", name, pkg, "--note", `approved ${name}`);
const read = slot("list", "--project", "sample");
const unlink = process.platform === "win32" ? fs.rmdirSync : fs.unlinkSync;

function writer() {
  const f = portableFixture();
  try {
    const nas = path.join(f.tmp, "NAS 同步");
    fs.mkdirSync(nas);
    configure(f, nas);
    return { ...f, nas, dir: f.create("sample") };
  } catch (error) {
    f[Symbol.dispose]();
    throw error;
  }
}

test("NAS reader locks an unpublished exact closure; executor cannot take over or substitute a local selection", () => {
  using a = writer();
  using b = portableFixture();
  configure(b, a.nas, "e14");
  const src = a.ingest(a.dir);
  const pkg = a.seal(a.dir, "analysis", src.pkgId, "wind.csv");
  const audit = path.join(a.tmp, "uploads.log");
  const preload = path.join(a.tmp, "network-audit.mjs");
  fs.writeFileSync(preload, `import fs from 'node:fs'; globalThis.fetch = () => { fs.appendFileSync(${JSON.stringify(audit)}, 'network'); throw Error('unexpected upload'); };`);
  const result = SlotSetResultSchema.parse(a.run(a.dir, set(pkg.pkgId), 0, preload).data);
  expect(result).toMatchObject({ localEffective: true, sync: { status: "synced", observed: "nas" } });
  expect(result.recordId).toMatch(/^sha256:[a-f0-9]{64}$/);
  const before = snapshot(a.nas);
  const remote = b.run(b.tmp, read).data;
  expect(remote).toMatchObject({ scope: "last-complete-sync", mayBeStale: true, authority: "asus",
    slots: [{ pkgId: pkg.pkgId, recordId: result.recordId, slotData: result.slotData,
      origin: { hostId: "asus", case: path.basename(a.dir) }, inputs: [{ slot: "selected", pkgId: src.pkgId, path: "wind.csv" }] }] });
  const selected = a.run(a.dir, slot("list", "--latest")).data;
  expect(selected).toMatchObject({ slots: [{ inputs: [{ pkgId: src.pkgId, recordId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) }] }] });
  expect(remote).toMatchObject({ records: [
    { pkgId: src.pkgId, recordId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
    { pkgId: pkg.pkgId, recordId: result.recordId },
  ] });
  expect(JSON.stringify(remote)).not.toContain(a.root);
  expect(fs.existsSync(b.root)).toBe(false);
  expect(fs.existsSync(audit)).toBe(false);
  expect(fs.readdirSync(a.nas).every(name => fs.lstatSync(path.join(a.nas, name)).isFile())).toBe(true);
  expect(b.run(b.tmp, [...read, "--latest"], 3).error?.code).toBe("SLOT_LATEST_UNAVAILABLE");
  const local = b.create("independent");
  const input = b.ingest(local);
  const initial = snapshot(b.root);
  for (const args of [set(input.pkgId), slot("sync"), slot("bundle", "--slug", "baseline", "--member", `wind=${input.pkgId}`, "--slot", "official", "--note", "unauthorized")]) {
    expect(b.run(local, args, 3).error?.code).toBe("PROJECT_AUTHORITY_REQUIRED");
  }
  expect(snapshot(b.root)).toEqual(initial);
  expect(snapshot(a.nas)).toEqual(before);
  fs.renameSync(a.nas, a.nas + ".offline");
  expect(b.run(local, read, 3).error?.code).toBe("SLOT_NAS_UNAVAILABLE");
}, 30000);

test("interrupted publication leaves P1 readable; offline choices and old generations survive; sync retries the active selection only", () => {
  using a = writer();
  const versions = ["one", "two", "three"].map(bytes => a.ingest(a.dir, "weather", { "wind.csv": bytes }).pkgId);
  const first = SlotSetResultSchema.parse(a.run(a.dir, set(versions[0]!)).data);
  const old = fs.realpathSync(first.slotDir);
  const timeline = path.join(a.root, "sample", "registry", "timeline.md");
  fs.writeFileSync(timeline, "## 2026-12 — author\nuser words only\n");
  const preload = path.join(a.tmp, "interrupt.mjs");
  fs.writeFileSync(preload, `import fs from 'node:fs'; import path from 'node:path'; const rename = fs.renameSync;
    fs.renameSync = (from, to) => { if (path.dirname(to) === ${JSON.stringify(a.nas)}) throw Error('share unavailable during replace'); return rename(from, to); };`);
  const next = SlotSetResultSchema.parse(a.run(a.dir, set(versions[1]!), 0, preload).data);
  expect(next).toMatchObject({ localEffective: true, slotData: { previous_pkg_id: first.slotData.pkg_id },
    sync: { status: "pending", lastComplete: { slots: [{ pkgId: versions[0] }] } } });
  expect(fs.readFileSync(path.join(next.outLink, "wind.csv"), "utf8")).toBe("two");
  expect(a.run(a.dir, slot("list", "--synced")).data).toMatchObject({ slots: [{ pkgId: versions[0] }] });
  fs.renameSync(a.nas, a.nas + ".offline");
  const last = SlotSetResultSchema.parse(a.run(a.dir, set(versions[2]!)).data);
  expect(last).toMatchObject({ localEffective: true, slotData: { previous_pkg_id: versions[1] },
    sync: { status: "pending", observed: "last-known", lastComplete: { slots: [{ pkgId: versions[0] }] } } });
  fs.utimesSync(old, new Date(2100, 1), new Date(2100, 1));
  fs.renameSync(a.nas + ".offline", a.nas);
  expect(a.run(a.dir, slot("sync")).data).toMatchObject({ sync: { status: "synced" } });
  for (const scope of ["--latest", "--synced"]) {
    expect(a.run(a.dir, slot("list", scope)).data).toMatchObject({ slots: [{ pkgId: versions[2], recordId: last.recordId }] });
  }
  expect(fs.readFileSync(path.join(old, "out", "wind.csv"), "utf8")).toBe("one");
  expect(fs.readFileSync(timeline, "utf8")).toBe("## 2026-12 — author\nuser words only\n");
}, 30000);

test("late synchronization from an old interactive computer cannot overwrite an explicit new decision", () => {
  using a = writer();
  using b = portableFixture();
  configure(b, a.nas, "new-pc", "new-pc");
  const old = a.ingest(a.dir);
  a.run(a.dir, set(old.pkgId));
  fs.renameSync(a.nas, a.nas + ".offline");
  const lost = a.ingest(a.dir, "weather", { "wind.csv": "offline" });
  a.run(a.dir, set(lost.pkgId));
  fs.renameSync(a.nas + ".offline", a.nas);
  expect(b.run(b.tmp, [...read, "--synced"]).data).toMatchObject({ mayBeStale: true, slots: [{ pkgId: old.pkgId }] });
  const dir = b.create("next");
  const replacement = b.ingest(dir, "weather", { "wind.csv": "new" });
  expect(b.run(dir, set(replacement.pkgId)).data).toMatchObject({ sync: { status: "synced" } });
  const nas = snapshot(a.nas);
  expect(a.run(a.dir, slot("sync"), 3).error).toMatchObject({ code: "SLOT_SYNC_BLOCKED", details: { sync: { status: "conflict" } } });
  expect(snapshot(a.nas)).toEqual(nas);
  expect(a.run(a.dir, slot("list", "--latest")).data).toMatchObject({ slots: [{ pkgId: lost.pkgId }] });
  expect(a.run(a.dir, slot("list", "--synced")).data).toMatchObject({ authority: "new-pc", slots: [{ pkgId: replacement.pkgId }] });
}, 30000);

test("single and bundle promotion require explicit reasons; snapshots retain all active Slots and actual member bindings", () => {
  using a = writer();
  const src = a.ingest(a.dir);
  const changed = a.ingest(a.dir, "weather", { "wind.csv": "changed" });
  a.run(a.dir, set(src.pkgId));
  const before = snapshot(a.nas);
  const candidate = set(changed.pkgId, "alt");
  const bundle = slot("bundle", "--slug", "reference", "--member", `survey=${changed.pkgId}`, "--slot", "combined", "--note", "approved baseline");
  for (const args of [candidate, bundle]) {
    expect(a.run(a.dir, args, 3).error).toMatchObject({ code: "SLOT_DIVERGENCE", details: { findings: [{ signals: ["origin_case_slug"] }] } });
    a.run(a.dir, [...args, "--allow-divergence"], 2);
  }
  expect(snapshot(a.nas)).toEqual(before);
  const accept = ["--allow-divergence", "--reason", "compare two surveys"];
  expect(a.run(a.dir, [...candidate, ...accept]).data).toMatchObject({ slotData: { divergence_override: { reason: "compare two surveys", finding_count: 1 } } });
  expect(a.run(a.dir, [...bundle, ...accept]).data).toMatchObject({ slot: { localEffective: true, sync: { status: "synced" } } });
  expect(a.run(a.dir, slot("list", "--synced")).data).toMatchObject({ slots: [
    { slotData: { slot: "alt" }, pkgId: changed.pkgId },
    { slotData: { slot: "combined", divergence_override: { reason: "compare two surveys", finding_count: 1, acknowledged_at: expect.any(String) } }, inputs: [{ slot: "survey", pkgId: changed.pkgId }] },
    { slotData: { slot: "official" }, pkgId: src.pkgId },
  ] });
}, 30000);

test("missing Source bytes without independent evidence cannot become an active selection", () => {
  using a = writer();
  const src = a.ingest(a.dir);
  const build = a.seal(a.dir, "trial", src.pkgId, "wind.csv");
  fs.renameSync(path.join(src.storeDir, "out", "wind.csv"), path.join(a.tmp, "removed.csv"));
  const before = snapshot(a.nas);
  for (const id of [src.pkgId, build.pkgId]) {
    expect(a.run(a.dir, set(id), 3).error?.code).toBe("RECORD_FILES_MISSING");
  }
  expect(snapshot(a.nas)).toEqual(before);
  expect(fs.existsSync(path.join(a.root, "sample", "registry", "current", "official"))).toBe(false);
}, 30000);

test("different results of the same Package ID are checked against the actual Case rather than collapsed", () => {
  using a = writer();
  const other = a.create("another");
  const payload = path.join(a.tmp, "external.txt");
  function produce(dir: string, text: string) {
    const draft = DraftCreateResultSchema.parse(a.run(dir, ["pkg", "draft", "new", "trial", "--mode", "scripted"]).data);
    fs.writeFileSync(payload, text);
    fs.writeFileSync(path.join(draft.draftDir, "scripts", "sample.mjs"), `import fs from 'node:fs';
      const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, 'utf8'));
      fs.copyFileSync(${JSON.stringify(payload)}, ctx.out_dir + '/answer.txt');`);
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), JSON.stringify({
      schema: "workdir-pkg-spec/v5", role: "build", inputs: {}, params: {},
      impl: { mode: "scripted", runtime: { kind: "system", name: "bun", version: Bun.version },
        externals: [{ name: "external-trial", assumed: "pure" }], entrypoint: ["bun", "scripts/sample.mjs"] },
    }));
    return SealResultSchema.parse(a.run(dir, ["pkg", "seal", draft.draftId]).data);
  }
  const left = produce(a.dir, "first");
  const right = produce(other, "different");
  expect(left.pkgId).toBe(right.pkgId);
  const first = SlotSetResultSchema.parse(a.run(a.dir, set(left.pkgId, "first")).data);
  const candidate = set(right.pkgId, "second");
  expect(a.run(other, candidate, 3).error).toMatchObject({ code: "SLOT_DIVERGENCE", details: {
    findings: [{ signals: ["same_id_different_outputs"], diffSummary: { modified: ["answer.txt"] } }],
  } });
  const second = SlotSetResultSchema.parse(a.run(other, [...candidate, "--allow-divergence", "--reason", "compare trials"]).data);
  expect(second.recordId).not.toBe(first.recordId);
  expect(fs.readFileSync(path.join(first.outLink, "answer.txt"), "utf8")).toBe("first");
  expect(fs.readFileSync(path.join(second.outLink, "answer.txt"), "utf8")).toBe("different");
  expect(a.run(other, slot("list", "--synced")).data).toMatchObject({ slots: [{ recordId: first.recordId }, { recordId: second.recordId }] });
}, 30000);

test("repair isolates occupied or unproven entries, rejects same-ID substitution, and never guesses orphan generations", () => {
  using a = writer();
  const src = a.ingest(a.dir);
  const first = SlotSetResultSchema.parse(a.run(a.dir, set(src.pkgId, "first")).data);
  const last = SlotSetResultSchema.parse(a.run(a.dir, set(src.pkgId, "last")).data);
  const repair = ["project", "repair-links"];
  unlink(first.outLink);
  fs.writeFileSync(first.outLink, "preserve this");
  unlink(last.slotDir);
  expect(a.run(a.dir, repair, 3).error?.code).toBe("REAL_PATH_CONFLICT");
  expect(fs.readFileSync(first.outLink, "utf8")).toBe("preserve this");
  expect(fs.readFileSync(path.join(last.outLink, "wind.csv"), "utf8")).toBe("8.2\n");
  fs.unlinkSync(first.outLink);
  const other = a.create("different");
  const copy = a.ingest(other, "other");
  expect(copy.pkgId).toBe(src.pkgId);
  const prior = fs.readFileSync(first.slotYamlPath);
  fs.writeFileSync(first.slotYamlPath, JSON.stringify({ ...first.slotData, pkg_relpath: path.relative(first.slotDir, path.join(copy.storeDir, "out")).split(path.sep).join("/") }));
  expect(a.run(a.dir, repair, 3).error?.code).toBe("RECORD_BINDING_DRIFT");
  expect(fs.existsSync(first.outLink)).toBe(false);
  fs.writeFileSync(first.slotYamlPath, prior);
  fs.symlinkSync(copy.storeDir, first.outLink, process.platform === "win32" ? "junction" : "dir");
  const preload = path.join(a.tmp, "unsupported.mjs");
  fs.writeFileSync(preload, `import fs from 'node:fs'; fs.symlinkSync = () => { throw Error('unsupported'); };`);
  expect(a.run(a.dir, repair, 4, preload).error?.code).toBe("LINK_CREATE_ERROR");
  expect(fs.realpathSync(first.outLink)).toBe(fs.realpathSync(copy.storeDir));
  const active = path.resolve(path.dirname(first.slotDir), fs.readlinkSync(first.slotDir));
  unlink(first.slotDir);
  unlink(active);
  expect(a.run(a.dir, repair, 3).error?.code).toBe("SLOT_RECOVERY_UNPROVEN");
  expect(fs.existsSync(first.slotDir)).toBe(false);
  expect(a.run(a.dir, slot("sync"), 3).error?.code).toBe("SLOT_RECOVERY_UNPROVEN");
}, 30000);
