import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { DeliverResultSchema } from "../src/schemas/delivery.ts";
import { Sha256PrefixedSchema as digest } from "../src/schemas/package.ts";
import { portableFixture, snapshot, type PortableCli } from "./fixtures/portable.ts";

const checks = ["--writers-stopped", "--writeback-drained", "--direct-verified"];
const report = z.object({
  pkgId: digest, recordId: digest, resultId: digest, observedAt: z.string().datetime({ offset: true }),
  records: z.array(z.object({ pkgId: digest, recordId: digest, evidencePath: z.string(), manifest: z.object({
    origin: z.object({ hostId: z.string(), project: z.string(), case: z.string(), dirName: z.string() }),
    files: z.array(z.object({ path: z.string(), sha256: digest, size: z.number() })),
    inputs: z.array(z.object({ slot: z.string(), pkgId: digest, recordId: digest, path: z.string().optional() })),
  }) })), references: z.array(z.object({ kind: z.string(), pkgId: digest, recordId: digest })), issues: z.array(z.unknown()),
});

function verify(f: PortableCli, dir: string, id: string) {
  const result = report.parse(f.run(dir, ["pkg", "verify", id, ...checks]).data);
  expect(result.pkgId).toBe(id);
  expect(result.issues).toEqual([]);
  return result;
}

test("onboarding requires each preflight, skips frozen siblings and refuses direct frozen paths without writes", () => {
  using f = portableFixture({ hostId: "asus" });
  const dir = f.create("legacy");
  const raw = f.ingest(dir);
  const frozen = path.join(path.dirname(dir), "20250101-old");
  fs.mkdirSync(frozen);
  fs.writeFileSync(path.join(frozen, "workdir-dag.yaml"), "invalid: [");
  const before = snapshot(f.root);
  for (const missing of checks) {
    expect(f.run(dir, ["pkg", "verify", raw.pkgId, ...checks.filter(flag => flag !== missing)], 3).error?.code).toBe("RECORD_PREFLIGHT_REQUIRED");
  }
  f.run(f.tmp, ["pkg", "verify", raw.pkgId, "--case", frozen, ...checks], 2);
  expect(snapshot(f.root)).toEqual(before);
  const untouched = snapshot(frozen);
  verify(f, dir, raw.pkgId);
  expect(snapshot(frozen)).toEqual(untouched);
}, 20000);

test("recursive evidence binds original records and active project facts without rerunning a Recipe", () => {
  using f = portableFixture({ hostId: "asus" });
  const dir = f.create("original");
  const project = path.dirname(dir);
  const raw = f.ingest(dir);
  const build = f.seal(dir, "result", raw.pkgId, "wind.csv");
  const qa = f.seal(dir, "review", build.pkgId, "value.txt", "verify");
  fs.writeFileSync(f.audit + ".stop", "");
  const delivery = DeliverResultSchema.parse(f.run(dir, ["project", "deliver", build.pkgId, "--slug", "sent"]).data);
  f.run(dir, ["project", "deliver", "attach-verify", delivery.folderName, qa.pkgId, "--name", "report"]);
  f.run(dir, ["project", "dispatch", delivery.folderName, "--recipient", "Reviewer", "--operator", "Tester", "--channel", "email"]);
  for (const id of [raw.pkgId, build.pkgId]) f.run(dir, ["project", "slot", "set", "baseline", id, "--note", "Fixture decision"]);
  fs.writeFileSync(path.join(project, "registry", "timeline.md"), "# Decisions\r\n");
  const protectedPaths = [path.join(dir, "store"), path.join(project, "registry"), path.join(project, "deliveries")];
  const before = protectedPaths.map(snapshot);
  const first = verify(f, dir, qa.pkgId);
  const second = verify(f, dir, qa.pkgId);
  expect(second.recordId).toBe(first.recordId);
  expect(protectedPaths.map(snapshot)).toEqual(before);
  const byId = new Map(first.records.map(r => [r.pkgId, r]));
  expect(byId.size).toBe(3);
  for (const [child, parent, file] of [[qa, build, "value.txt"], [build, raw, "wind.csv"]] as const) {
    expect(byId.get(child.pkgId)?.manifest.inputs).toEqual([{ slot: "selected", pkgId: parent.pkgId, recordId: byId.get(parent.pkgId)!.recordId, path: file }]);
  }
  for (const [kind, pkg] of [["current", build], ["delivery", build], ["verify", qa]] as const) {
    expect(first.references).toContainEqual({ kind, pkgId: pkg.pkgId, recordId: byId.get(pkg.pkgId)!.recordId });
  }
  for (const record of first.records) {
    expect(record.manifest.origin).toMatchObject({ hostId: "asus", project: "sample", case: path.basename(dir) });
    expect(fs.readFileSync(record.evidencePath, "utf8")).toContain(record.recordId);
    expect(record.evidencePath.startsWith(path.join(dir, "store") + path.sep)).toBe(false);
    for (const file of record.manifest.files.filter(item => item.path !== "README.md")) {
      const bytes = fs.readFileSync(path.join(dir, "store", record.manifest.origin.dirName, file.path));
      expect(file.size).toBe(bytes.length);
      expect(file.sha256).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
    }
  }
  expect(byId.get(build.pkgId)!.manifest.files.map(file => file.path)).toEqual(expect.arrayContaining(["manifest.json", "scripts/sample.mjs", "spec.yaml", "out/value.txt"]));
  expect(byId.get(raw.pkgId)!.manifest.files.map(file => file.path)).toContain("out/README.md");
  f.run(dir, ["project", "retitle", raw.pkgId, "Display only"]);
  expect(verify(f, dir, qa.pkgId).recordId).toBe(first.recordId);
  const other = f.create("copy");
  f.run(other, ["case", "copy", "current:baseline", "--project", "sample"]);
  expect(verify(f, other, build.pkgId).recordId).toBe(byId.get(build.pkgId)!.recordId);
  expect(fs.readFileSync(f.audit, "utf8")).toBe("result\nreview\n");
}, 40000);

test("body-only notes and fenced examples survive title changes; equal results retain separate origins", () => {
  using f = portableFixture();
  const a = f.create("first"), b = f.create("second");
  const one = f.ingest(a), two = f.ingest(b);
  fs.writeFileSync(f.config, JSON.stringify({ defaultRoot: f.root, hostId: "asus" }));
  const notes = path.join(one.storeDir, "README.md");
  const body = "正文\r\n```md\r\n# Not a title\r\n```\r\n";
  fs.writeFileSync(notes, body);
  const left = verify(f, a, one.pkgId), right = verify(f, b, two.pkgId);
  expect(left.pkgId).toBe(right.pkgId);
  expect(left.recordId).not.toBe(right.recordId);
  expect(left.resultId).toBe(right.resultId);
  expect(left.records[0]!.manifest.files).toContainEqual({ path: "README.md", size: Buffer.byteLength(body), sha256: `sha256:${createHash("sha256").update(body).digest("hex")}` });
  f.run(a, ["project", "retitle", one.pkgId, "New display"]);
  expect(verify(f, a, one.pkgId).recordId).toBe(left.recordId);
  expect(verify(f, b, two.pkgId).recordId).toBe(right.recordId);
}, 20000);

test("a concurrent manifest edit cannot establish a stable observation", () => {
  using f = portableFixture({ hostId: "asus" });
  const dir = f.create("race");
  const raw = f.ingest(dir);
  const manifest = path.join(raw.storeDir, "manifest.json");
  const preload = path.join(f.tmp, "writer.mjs");
  fs.writeFileSync(preload, `import fs from 'node:fs';
    const read = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
      const result = read(file, ...args);
      if (file === ${JSON.stringify(manifest)}) fs.appendFileSync(file, ' ');
      return result;
    };`);
  const length = fs.statSync(manifest).size;
  f.run(dir, ["pkg", "verify", raw.pkgId, ...checks], 3, preload);
  expect(fs.statSync(manifest).size).toBeGreaterThan(length);
  expect(fs.readFileSync(manifest, "utf8")).toContain(raw.pkgId);
}, 15000);

test("ambiguous inputs and equal-length corruption outside the selected path block the relevant chain", () => {
  using f = portableFixture({ hostId: "asus" });
  const dir = f.create("ambiguous");
  const raw = f.ingest(dir);
  const build = f.seal(dir, "result", raw.pkgId, "wind.csv");
  const extra = path.join(dir, "store", `duplicate-${raw.pkgId.slice(7, 15)}`);
  fs.cpSync(raw.storeDir, extra, { recursive: true });
  const failure = f.run(dir, ["pkg", "verify", build.pkgId, ...checks], 3);
  const context = JSON.stringify(failure.error);
  for (const id of [build.pkgId, raw.pkgId, raw.dirName, path.basename(extra)]) expect(context).toContain(id);
  fs.renameSync(extra, path.join(f.tmp, "duplicate"));
  const wrong = path.join(raw.storeDir, "out", "README.md");
  fs.renameSync(wrong, path.join(f.tmp, "original"));
  fs.writeFileSync(wrong, "# Broken\r\n");
  const corrupt = f.run(dir, ["pkg", "verify", build.pkgId, ...checks], 4);
  expect(JSON.stringify(corrupt.error)).toContain("README.md");
  expect(fs.readFileSync(wrong, "utf8")).toBe("# Broken\r\n");
}, 20000);

test("a missing original cannot be borrowed from another Case; unrelated references stay usable", () => {
  using f = portableFixture({ hostId: "asus" });
  const a = f.create("first"), b = f.create("second");
  const raw = f.ingest(a), other = f.ingest(b);
  const child = f.seal(a, "result", raw.pkgId, "wind.csv");
  const initial = verify(f, a, child.pkgId);
  fs.renameSync(raw.storeDir, path.join(f.tmp, "missing"));
  const failure = f.run(a, ["pkg", "verify", child.pkgId, ...checks], 3);
  expect(JSON.stringify(failure.error)).toContain(raw.pkgId);
  expect(JSON.stringify(failure.error)).toContain(child.pkgId);
  expect(fs.readFileSync(initial.records.find(r => r.pkgId === child.pkgId)!.evidencePath, "utf8")).toContain(initial.recordId);
  verify(f, b, other.pkgId);
}, 20000);
