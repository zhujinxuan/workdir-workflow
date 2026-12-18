import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DraftCreateResultSchema, SealResultSchema } from "../src/schemas/draft.ts";
import { packages, publicationFixture, type S3Request } from "./fixtures/publication.ts";
import { snapshot } from "./fixtures/portable.ts";

const asus = `${packages}/asus/index/catalog.jsonl`;
const e14 = `${packages}/e14/index/catalog.jsonl`;
const discover = ["pkg", "discover"];
const receipt = z.object({
  indexPath: z.string(), matches: z.number(), choiceRequired: z.boolean(), unchecked: z.array(z.string()),
  sources: z.array(z.object({ hostId: z.string(), syncedAt: z.string().nullable(), status: z.string(), stale: z.boolean(),
    reason: z.string().nullable(), basis: z.string().nullable() })),
  groups: z.array(z.object({ pkgId: z.string(), results: z.array(z.object({ resultId: z.string().nullable(), count: z.number(),
    missing: z.array(z.unknown()), differences: z.array(z.unknown()), records: z.array(z.object({ hostId: z.string(), pkgId: z.string(),
      recordId: z.string(), location: z.string(), role: z.string(), sealedAt: z.string(), inputs: z.array(z.unknown()).optional(),
      outputs: z.array(z.unknown()).optional(), display: z.unknown().optional() })) })) })),
});
function metadataOnly(requests: S3Request[]) {
  expect(requests.filter(r => r.identity !== "reader" || !["GET", "HEAD"].includes(r.method) ||
    (!(r.prefix?.startsWith("isolated/wpkg-packages/") || r.path.startsWith(`${packages}/`))))).toEqual([]);
}

test("cold discovery filters exact origins, expands independent display titles and can browse offline without writes", async () => {
  using s3 = await publicationFixture();
  using a = s3.machine("asus", true);
  using cold = s3.machine("mini-pc", false);
  const dir = a.create("survey", "wind");
  const source = a.ingest(dir, "raw", { "风速.csv": "original" });
  a.run(dir, ["project", "retitle", source.pkgId, "Observation 站"]);
  const ids = a.pin(dir, source.pkgId);
  await a.runRemote(dir, ["pkg", "push", source.pkgId]);
  s3.requests.length = 0;
  const empty = receipt.parse((await cold.runRemote(cold.tmp, [...discover, "--offline"])).data);
  expect(empty).toMatchObject({ matches: 0, unchecked: ["asus", "e14"] });
  expect(fs.existsSync(cold.root)).toBe(false);
  await cold.runRemote(cold.tmp, [...discover, "--host", "unknown"], 2);
  await cold.runRemote(cold.tmp, [...discover, "--since", "2020"], 2);
  expect(s3.requests).toEqual([]);
  const args = [...discover, ids[0].slice(7, 14), "--host", "asus", "--project", "wind", "--case", path.basename(dir),
    "--location", `wind/${path.basename(dir)}/store/${source.dirName}`, "--role", "source", "--record", ids[1].slice(0, 18),
    "--since", source.manifest.meta.created_at, "--until", source.manifest.meta.created_at, "--expand"];
  const first = receipt.parse((await cold.runRemote(cold.tmp, args)).data);
  expect(first).toMatchObject({ matches: 1, unchecked: ["e14"], sources: [{ hostId: "asus", status: "refreshed", stale: false }],
    groups: [{ pkgId: ids[0], results: [{ records: [{ hostId: "asus", recordId: ids[1], inputs: [], outputs: source.manifest.outputs,
      display: { title: "Observation 站", stale: false } }] }] }] });
  expect(s3.requests.some(r => r.path.startsWith(`${packages}/e14/`))).toBe(false);
  metadataOnly(s3.requests);
  s3.requests.length = 0;
  const warm = receipt.parse((await cold.runRemote(cold.tmp, [...discover, "--host", "asus", "--role", "verify"])).data);
  expect(warm).toMatchObject({ matches: 0, sources: [{ status: "unchanged" }] });
  expect(s3.requests).toEqual([{ method: "HEAD", identity: "reader", path: asus }]);
  s3.requests.length = 0;
  const before = snapshot(cold.root);
  const old = receipt.parse((await cold.runRemote(cold.tmp, [...args, "--offline"])).data);
  expect(old).toMatchObject({ matches: 1, sources: [{ stale: true, syncedAt: warm.sources[0]!.syncedAt }],
    groups: [{ results: [{ records: [{ recordId: ids[1], display: { title: "Observation 站", stale: true } }] }] }] });
  expect(snapshot(cold.root)).toEqual(before);
  expect(s3.requests).toEqual([]);
  const dest = path.join(cold.tmp, "selected");
  await cold.runRemote(cold.tmp, ["pkg", "fetch", ...ids, "--host", "asus", "--path", "风速.csv", "--to", dest]);
  expect(fs.readFileSync(dest, "utf8")).toBe("original");
}, 30000);

test("interruption, denial and incomplete JSONL preserve the prior source transaction without hiding successful origins", async () => {
  using s3 = await publicationFixture();
  using a = s3.machine("asus", true);
  using e = s3.machine("e14", true);
  using cold = s3.machine("mini-pc", false);
  const one = a.create("a");
  const first = a.pin(one, a.ingest(one).pkgId);
  await a.runRemote(one, ["pkg", "push", first[0]]);
  const initial = receipt.parse((await cold.runRemote(cold.tmp, discover)).data);
  const two = a.pin(one, a.ingest(one, "second", { x: "second" }).pkgId);
  await a.runRemote(one, ["pkg", "push", two[0]]);
  const other = e.create("e");
  const third = e.pin(other, e.ingest(other, "third", { y: "other" }).pkgId);
  await e.runRemote(other, ["pkg", "push", third[0]]);
  s3.requests.length = 0;
  const complete = s3.objects.get(asus)!;
  const prior = { stale: true, syncedAt: initial.sources[0]!.syncedAt };
  s3.faults.interruptRead = r => r.path === asus;
  const interrupted = receipt.parse((await cold.runRemote(cold.tmp, discover)).data);
  expect(interrupted.sources).toMatchObject([prior, { status: "refreshed", hostId: "e14", stale: false }]);
  expect(interrupted.groups.map(g => g.pkgId).sort()).toEqual([first[0], third[0]].sort());
  expect(interrupted.unchecked).toEqual(["asus"]);
  delete s3.faults.interruptRead;
  s3.faults.intercept = r => r.path === asus ? 403 : undefined;
  const denied = receipt.parse((await cold.runRemote(cold.tmp, discover)).data);
  expect(denied.sources[0]).toMatchObject({ ...prior, reason: expect.stringContaining("forbidden") });
  delete s3.faults.intercept;
  s3.objects.set(asus, complete.subarray(0, complete.indexOf("\n") + 1));
  const invalid = receipt.parse((await cold.runRemote(cold.tmp, discover)).data);
  expect(invalid).toMatchObject({ matches: 2, sources: [{ ...prior, reason: expect.stringContaining("corrupt") }, { status: "unchanged" }] });
  using fallback = s3.machine("mini-pc", false);
  expect((await fallback.runRemote(fallback.tmp, [...discover, "--host", "asus"])).data).toMatchObject({ matches: 1,
    sources: [{ basis: "previous", stale: true, syncedAt: null }] });
  s3.objects.set(asus, complete);
  const recovered = receipt.parse((await cold.runRemote(cold.tmp, discover)).data);
  expect(recovered).toMatchObject({ matches: 3, unchecked: [] });
  expect(s3.requests.filter(r => r.path === e14 && r.method === "GET")).toHaveLength(1);
  expect(recovered.groups.map(g => g.pkgId).sort()).toEqual([first[0], two[0], third[0]].sort());
  metadataOnly(s3.requests);
}, 30000);

test("a shared prefix does not merge Package IDs; per-target caches cannot leak matches to another endpoint", async () => {
  using s3 = await publicationFixture();
  using a = s3.machine("asus", true);
  using cold = s3.machine("mini-pc", false);
  const dir = a.create("prefix");
  const byPrefix = new Map<string, string>();
  const pair: string[] = [];
  // Pigeonhole bound, independent of the particular v5 hash implementation.
  for (let i = 0; i < 17; i++) {
    const { pkgId } = a.ingest(dir, `entry-${i}`, { file: String(i) });
    const prior = byPrefix.get(pkgId[7]!);
    if (prior) { pair.push(prior, pkgId); break; }
    byPrefix.set(pkgId[7]!, pkgId);
  }
  for (const id of pair) { a.pin(dir, id); await a.runRemote(dir, ["pkg", "push", id]); }
  s3.requests.length = 0;
  const found = receipt.parse((await cold.runRemote(cold.tmp, [...discover, pair[0]![7]!, "--host", "asus"])).data);
  expect(found.choiceRequired).toBe(true);
  expect(found.groups.map(group => group.pkgId).sort()).toEqual(pair.sort());
  metadataOnly(s3.requests);
  using separate = await publicationFixture();
  using reader = separate.machine("mini-pc", false);
  fs.writeFileSync(reader.config, JSON.stringify({ defaultRoot: cold.root, ...reader.options }));
  const isolated = receipt.parse((await reader.runRemote(reader.tmp, [...discover, "--offline"])).data);
  expect(isolated.indexPath).not.toEqual(found.indexPath);
  expect(isolated.matches).toBe(0);
  expect(separate.requests).toEqual([]);
  const mount = path.join(reader.tmp, "mount");
  fs.writeFileSync(reader.config, JSON.stringify({ defaultRoot: path.join(mount, "workdirs"), ...reader.options,
    blobRemote: { ...reader.options.blobRemote, mountBinding: { root: mount, bucket: "wpkg-test", prefix: "isolated" } } }));
  await reader.runRemote(reader.tmp, discover, 3);
  expect(fs.existsSync(mount)).toBe(false);
}, 45000);

test("equivalent records fold but identical downstream bytes do not conceal a divergent upstream; losing both indexes preserves bindings", async () => {
  using s3 = await publicationFixture();
  using a = s3.machine("asus", true);
  using e = s3.machine("e14", true);
  using cold = s3.machine("mini-pc", false);
  const originals = [];
  for (const [slug, value] of [["one", "left"], ["two", "right"], ["three", "left"]] as const) {
    const origin = a.create(slug);
    const draft = DraftCreateResultSchema.parse(a.run(origin, ["pkg", "draft", "new", "trial", "--role", "build", "--mode", "scripted"]).data);
    fs.writeFileSync(a.audit + ".parameter", value);
    fs.writeFileSync(path.join(draft.draftDir, "scripts", "trial.mjs"), `import fs from 'node:fs';
      const audit = ${JSON.stringify(a.audit)};
      fs.appendFileSync(audit, 'trial\\n');
      const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, 'utf8'));
      fs.writeFileSync(ctx.out_dir + '/shared', 'same');
      fs.writeFileSync(ctx.out_dir + '/other', fs.readFileSync(audit + '.parameter'));`);
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), JSON.stringify({ schema: "workdir-pkg-spec/v5", role: "build", inputs: {}, params: {},
      impl: { mode: "scripted", runtime: { kind: "system", name: "bun", version: Bun.version },
        externals: [{ name: "trial", assumed: "pure" }], entrypoint: ["bun", "scripts/trial.mjs"] } }));
    const parent = a.pin(origin, SealResultSchema.parse(a.run(origin, ["pkg", "seal", draft.draftId]).data).pkgId);
    const dir = e.create(slug);
    e.run(dir, ["case", "copy", parent[0], "--from-case", origin]);
    const child = e.pin(dir, e.seal(dir, "summary", parent[0], "shared").pkgId);
    originals.push({ parent, child });
  }
  fs.writeFileSync(e.audit + ".stop", "");
  await e.runRemote(e.tmp, ["pkg", "push"]);
  const selected = originals[2]!;
  const pkg = selected.child[0];
  const args = [...discover, pkg, "--expand"];
  s3.requests.length = 0;
  const limited = receipt.parse((await cold.runRemote(cold.tmp, [...args, "--host", "e14"])).data);
  expect(limited.matches).toBe(3);
  expect(limited.groups[0]!.results.map(r => r.resultId)).toEqual([null, null, null]);
  expect(limited.groups[0]!.results[0]!.missing).toMatchObject([{ chain: ["selected"] }]);
  expect(s3.requests.some(r => r.path.startsWith(`${packages}/asus/`))).toBe(false);
  const complete = receipt.parse((await cold.runRemote(cold.tmp, args)).data);
  expect(complete.choiceRequired).toBe(true);
  const results = complete.groups[0]!.results;
  expect(results.map(r => r.count).sort()).toEqual([1, 2]);
  expect(results.flatMap(r => r.differences)).toMatchObject([{ chain: ["selected"], path: "other", expected: { size: 4 }, actual: { size: 5 } }]);
  const equivalents = results.find(r => r.count === 2)!;
  expect(equivalents.records.map(r => r.recordId).sort()).toEqual([originals[0]!.child[1], selected.child[1]].sort());
  for (const { child, parent } of originals) {
    expect(results.flatMap(r => r.records).find(r => r.recordId === child[1])?.inputs).toMatchObject([
      { hostId: "asus", pkgId: parent[0], recordId: parent[1], path: "shared" }]);
  }
  const collapsed = receipt.parse((await cold.runRemote(cold.tmp, [...discover, pkg, "--offline"])).data);
  expect(collapsed.groups[0]!.results.find(r => r.count === 2)!.records).toHaveLength(1);
  fs.unlinkSync(complete.indexPath);
  s3.objects.delete(asus);
  s3.objects.delete(e14);
  const rebuilt = receipt.parse((await cold.runRemote(cold.tmp, args)).data);
  expect(rebuilt.sources.map(s => s.status)).toEqual(["rebuilt", "rebuilt"]);
  expect(rebuilt.groups[0]!.results.flatMap(r => r.records).map(r => [r.recordId, r.inputs])).toEqual(results.flatMap(r => r.records).map(r => [r.recordId, r.inputs]));
  expect(s3.requests.some(r => r.path.endsWith(".tar.zst"))).toBe(true);
  metadataOnly(s3.requests);
  const exact = receipt.parse((await cold.runRemote(cold.tmp, [...args, "--record", selected.child[1], "--offline"])).data);
  const chosen = exact.groups[0]!.results[0]!.records[0]!;
  expect(chosen.recordId).toBe(selected.child[1]);
  const restored = z.object({ caseDir: z.string() }).parse((await cold.runRemote(cold.tmp, ["case", "restore", "2026-12-18-reuse", "--project", "work",
    "--record", [chosen.hostId, chosen.pkgId, chosen.recordId].join(",")])).data);
  const next = cold.seal(restored.caseDir, "next", pkg, "value.txt");
  const verified = cold.run(restored.caseDir, ["pkg", "verify", next.pkgId, "--writers-stopped", "--writeback-drained", "--direct-verified"]);
  expect(verified.data).toMatchObject({ records: expect.arrayContaining([expect.objectContaining({ recordId: chosen.recordId }),
    expect.objectContaining({ recordId: selected.parent[1] })]) });
  expect(fs.readFileSync(e.audit, "utf8")).toBe("summary\nsummary\nsummary\n");
  expect(fs.readFileSync(a.audit, "utf8")).toBe("trial\ntrial\ntrial\n");
}, 60000);
