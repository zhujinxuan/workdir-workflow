import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DraftCreateResultSchema, SealResultSchema } from "../src/schemas/draft.ts";
import { DeliverResultSchema } from "../src/schemas/delivery.ts";
import { Sha256PrefixedSchema as digest } from "../src/schemas/package.ts";
import { portableFixture, snapshot, type PortableCli } from "./fixtures/portable.ts";

type Fixture = PortableCli & { tmp: string; audit: string };
const read = (file: string) => fs.readFileSync(file, "utf8");
const checks = ["--writers-stopped", "--writeback-drained", "--direct-verified"];
const report = z.object({ recordId: digest, resultId: digest, records: z.array(z.object({
  pkgId: digest, recordId: digest, manifest: z.object({ inputs: z.array(z.object({ slot: z.string(), recordId: digest })) }),
})) });
function verify(f: Fixture, dir: string, pkgId: string) {
  return report.parse(f.run(dir, ["pkg", "verify", pkgId, ...checks]).data);
}

// One Recipe, two possible complete outputs. The selected file is deliberately identical.
function sample(f: Fixture, dir: string, variant: string, pkg?: string) {
  const draft = DraftCreateResultSchema.parse(f.run(dir, ["pkg", "draft", "new", "trial", "--mode", "scripted"]).data);
  fs.writeFileSync(path.join(f.tmp, "variant"), variant);
  fs.writeFileSync(path.join(draft.draftDir, "scripts", "trial.mjs"), `import fs from 'node:fs';
    const audit = ${JSON.stringify(f.audit)};
    fs.appendFileSync(audit, 'trial\\n');
    if (fs.existsSync(audit + '.stop')) process.exit(74);
    const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, 'utf8'));
    const v = fs.readFileSync(${JSON.stringify(path.join(f.tmp, "variant"))}, 'utf8');
    fs.writeFileSync(ctx.out_dir + '/chosen.txt', ctx.inputs.raw ? fs.readFileSync(ctx.inputs.raw.resolved_path) : 'identical');
    fs.writeFileSync(ctx.out_dir + '/other.txt', v);
    fs.writeFileSync(ctx.out_dir + '/' + v + '.txt', 'unique');`);
  fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), JSON.stringify({
    schema: "workdir-pkg-spec/v5", role: "build", params: {}, inputs: pkg ? { raw: { pkg, path: "wind.csv" } } : {},
    impl: { mode: "scripted", runtime: { kind: "system", name: "bun", version: Bun.version },
      externals: [{ name: "fixture", assumed: "pure" }], entrypoint: ["bun", "scripts/trial.mjs"] },
  }));
  return draft;
}
function seal(f: Fixture, dir: string, id: string) {
  return SealResultSchema.parse(f.run(dir, ["pkg", "seal", id]).data);
}

test("a selected file and identical summary do not mask a fork; copy, Project lookup and seed report both routes before mutation", () => {
  using f = portableFixture({ hostId: "asus" });
  const a = f.create("first"), b = f.create("second");
  const first = seal(f, a, sample(f, a, "left").draftId);
  const left = f.seal(a, "summary", first.pkgId, "chosen.txt");
  const delivery = DeliverResultSchema.parse(f.run(a, ["project", "deliver", left.pkgId, "--slug", "send"]).data);
  const second = seal(f, b, sample(f, b, "right").draftId);
  const right = f.seal(b, "summary", second.pkgId, "chosen.txt");
  expect(first.pkgId).toBe(second.pkgId);
  expect(left.pkgId).toBe(right.pkgId);
  expect(left.manifest.outputs).toEqual(right.manifest.outputs);
  fs.writeFileSync(f.audit + ".stop", "");
  const one = verify(f, a, left.pkgId), two = verify(f, b, right.pkgId);
  expect(one.resultId).not.toBe(two.resultId);
  const ref = `delivery:${delivery.folderName}`;
  const before = snapshot(b);
  for (const args of [
    ["case", "copy", left.pkgId, "--from-case", a], ["case", "copy", ref],
    ["pkg", "draft", "new", "borrow", "--from", ref, "--detach"], ["pkg", "trace", left.pkgId, "--project", "sample"],
  ]) {
    const error = f.run(b, args, 3).error;
    expect(error).toMatchObject({ code: "PACKAGE_RESULT_CONFLICT", details: {
      slot: "selected", pkgId: first.pkgId, source: { chain: expect.arrayContaining([a, left.pkgId, "selected", first.pkgId]) },
      destination: { chain: expect.arrayContaining([b, right.pkgId, "selected", second.pkgId]) },
      differences: expect.arrayContaining([expect.objectContaining({ path: "other.txt" }),
        expect.objectContaining({ path: "left.txt", actual: null }), expect.objectContaining({ path: "right.txt", expected: null })]),
    } });
    expect(snapshot(b)).toEqual(before);
  }
  const c = f.create("separate");
  f.run(c, ["case", "copy", ref]);
  expect(verify(f, c, left.pkgId).recordId).toBe(one.recordId);
  expect(read(path.join(c, "store", first.dirName, "out", "other.txt"))).toBe("left");
  expect(read(path.join(second.storeDir, "out", "other.txt"))).toBe("right");
  expect(read(f.audit)).toBe("trial\nsummary\ntrial\nsummary\n");
}, 30000);

test("Seal preserves a conflicting witnessed run, but a fresh Draft reuses the verified cache without executing", () => {
  using f = portableFixture({ hostId: "asus" });
  const dir = f.create("attempts");
  const old = seal(f, dir, sample(f, dir, "old").draftId);
  const draft = sample(f, dir, "new");
  f.run(dir, ["pkg", "draft", "run", draft.draftId]);
  fs.writeFileSync(f.audit + ".stop", "");
  const before = snapshot(dir);
  expect(f.run(dir, ["pkg", "seal", draft.draftId], 3).error).toMatchObject({ code: "PACKAGE_RESULT_CONFLICT", details: {
    pkgId: old.pkgId, source: { chain: [draft.draftDir, old.pkgId] }, destination: { chain: [old.storeDir, old.pkgId] },
    differences: expect.arrayContaining([expect.objectContaining({ path: "other.txt" })]),
  } });
  expect(snapshot(dir)).toEqual(before);
  expect(read(path.join(draft.draftDir, "out", "other.txt"))).toBe("new");
  expect(read(path.join(old.storeDir, "out", "other.txt"))).toBe("old");
  const edited = path.join(draft.draftDir, "out", "other.txt");
  fs.writeFileSync(edited, "edited");
  expect(f.run(dir, ["pkg", "seal", draft.draftId], 3).error).toMatchObject({
    code: "DRAFT_OUTPUT_DRIFT", details: { differences: [expect.objectContaining({ path: "other.txt" })] },
  });
  expect(read(edited)).toBe("edited");
  const fresh = sample(f, dir, "ignored");
  expect(seal(f, dir, fresh.draftId)).toMatchObject({ pkgId: old.pkgId, status: "reused", witnessUsed: false, cacheHit: true });
  expect(read(f.audit)).toBe("trial\ntrial\n");
}, 20000);

test("equivalent results retain distinct upstream records and cannot silently replace a pinned Delivery", () => {
  using f = portableFixture();
  const a = f.create("alpha"), b = f.create("beta");
  const rawA = f.ingest(a), rawB = f.ingest(b);
  fs.writeFileSync(path.join(rawB.storeDir, "README.md"), "Other notes\n");
  fs.writeFileSync(f.config, JSON.stringify({ defaultRoot: f.root, hostId: "asus" }));
  const one = seal(f, a, sample(f, a, "equal", rawA.pkgId).draftId);
  const delivery = DeliverResultSchema.parse(f.run(a, ["project", "deliver", one.pkgId, "--slug", "accepted"]).data);
  const two = seal(f, b, sample(f, b, "equal", rawB.pkgId).draftId);
  const left = verify(f, a, one.pkgId), right = verify(f, b, two.pkgId);
  expect(left.recordId).not.toBe(right.recordId);
  expect(left.resultId).toBe(right.resultId);
  const idA = verify(f, a, rawA.pkgId).recordId, idB = verify(f, b, rawB.pkgId).recordId;
  expect(idA).not.toBe(idB);
  for (const [result, id] of [[left, idA], [right, idB]] as const) {
    expect(result.records.find(entry => entry.recordId === result.recordId)?.manifest.inputs).toEqual([{ slot: "raw", recordId: id }]);
  }
  const ref = `delivery:${delivery.folderName}`;
  const before = snapshot(b);
  expect(f.run(b, ["case", "copy", ref], 3).error?.code).toBe("RECORD_COPY_CONFLICT");
  expect(snapshot(b)).toEqual(before);
  const file = path.join(path.dirname(a), "deliveries", delivery.folderName, "delivery.yaml");
  fs.writeFileSync(file, read(file).replace(path.basename(a), path.basename(b)));
  expect(f.run(a, ["pkg", "trace", ref], 3).error?.code).toBe("RECORD_BINDING_DRIFT");
  f.run(b, ["pkg", "trace", two.pkgId]);
}, 30000);

test("a witnessed run cannot be sealed against a subsequently substituted input record or recomputed automatically", () => {
  using f = portableFixture({ hostId: "asus" });
  const dir = f.create("experiment");
  const raw = f.ingest(dir);
  const draft = sample(f, dir, "trial", raw.pkgId);
  f.run(dir, ["pkg", "draft", "run", draft.draftId]);
  fs.writeFileSync(f.audit + ".stop", "");
  fs.writeFileSync(path.join(raw.storeDir, "README.md"), "Different provenance\n");
  const before = snapshot(dir);
  const failure = f.run(dir, ["pkg", "seal", draft.draftId], 3);
  expect(failure.error?.code).toBe("RECORD_BINDING_DRIFT");
  expect(JSON.stringify(failure.error)).toContain("README.md");
  expect(snapshot(dir)).toEqual(before);
  expect(read(f.audit)).toBe("trial\n");
}, 15000);

test("Source corruption outside the selected file and impure identity tampering are not variants; unrelated work still runs", () => {
  using f = portableFixture();
  const dir = f.create("damaged"), target = f.create("other");
  const raw = f.ingest(dir);
  const build = f.seal(dir, "impure", raw.pkgId, "wind.csv");
  const next = sample(f, dir, "consumer", raw.pkgId);
  const file = path.join(raw.storeDir, "out", "README.md");
  fs.renameSync(file, path.join(f.tmp, "original"));
  fs.writeFileSync(file, "# Broken\r\n");
  const before = snapshot(target);
  for (const [cwd, args] of [[dir, ["pkg", "draft", "run", next.draftId]], [target, ["case", "copy", build.pkgId, "--from-case", dir]]] as const) {
    const error = f.run(cwd, [...args], 4).error;
    expect(JSON.stringify(error)).toContain("README.md");
    expect(JSON.stringify(error)).toContain(raw.pkgId);
  }
  expect(snapshot(target)).toEqual(before);
  fs.unlinkSync(file);
  fs.renameSync(path.join(f.tmp, "original"), file);
  const changed = "43\n";
  fs.writeFileSync(path.join(build.storeDir, "out", "value.txt"), changed);
  build.manifest.outputs[0]!.sha256 = `sha256:${createHash("sha256").update(changed).digest("hex")}`;
  fs.writeFileSync(path.join(build.storeDir, "manifest.json"), JSON.stringify(build.manifest));
  const error = f.run(target, ["case", "copy", build.pkgId, "--from-case", dir], 4).error;
  expect(error).toMatchObject({ code: "CORRUPT_STORE_OUTPUT", details: { identityDifferences: [expect.objectContaining({ path: "value.txt" })] } });
  expect(snapshot(target)).toEqual(before);
  expect(read(f.audit)).toBe("impure\n");
  const other = f.ingest(target, "valid");
  expect(f.seal(target, "unrelated", other.pkgId, "wind.csv").status).toBe("sealed");
  expect(read(f.audit)).toBe("impure\nunrelated\n");
}, 20000);
