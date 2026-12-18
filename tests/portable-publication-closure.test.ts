import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DraftCreateResultSchema, SealResultSchema } from "../src/schemas/draft.ts";
import { managed, packages, publicationFixture } from "./fixtures/publication.ts";
import { snapshot, type PortableCli } from "./fixtures/portable.ts";

const record = z.object({ pkgId: z.string(), recordId: z.string(), hostId: z.string(), role: z.string(),
  history: z.string(), current: z.string(), inputs: z.array(z.object({ slot: z.string(), recordId: z.string(), path: z.string() })) });
const result = z.object({ records: z.array(record) });
const visible = (host: string, id: string) => `${packages}/${host}/publications/${id.slice(7, 9)}/${id.slice(7)}.json`;
function blob(bytes: string) {
  const hex = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return `${managed}/sha256/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`;
}

function trial(f: PortableCli & { audit: string }, dir: string, role: "build" | "verify", inputs: Record<string, { pkg: string; path: string }>, value: string) {
  const draft = DraftCreateResultSchema.parse(f.run(dir, ["pkg", "draft", "new", "trial", "--role", role, "--mode", "scripted"]).data);
  fs.writeFileSync(f.audit + ".value", value);
  fs.writeFileSync(path.join(draft.draftDir, "scripts", "trial.mjs"), `import fs from 'node:fs';
    const audit = ${JSON.stringify(f.audit)};
    fs.appendFileSync(audit, 'trial\\n');
    if (fs.existsSync(audit + '.stop')) process.exit(77);
    const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, 'utf8'));
    fs.writeFileSync(ctx.out_dir + '/value.txt', fs.readFileSync(audit + '.value'));`);
  fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), JSON.stringify({
    schema: "workdir-pkg-spec/v5", role, inputs, params: {},
    impl: { mode: "scripted", runtime: { kind: "system", name: "bun", version: Bun.version },
      externals: [{ name: "trial", assumed: "pure" }], entrypoint: ["bun", "scripts/trial.mjs"] },
  }));
  return SealResultSchema.parse(f.run(dir, ["pkg", "seal", draft.draftId]).data);
}

const chosen = "选中 input.csv";
const bytes = "42\n";
const extra = "unused but indispensable\n";
const raw = { [chosen]: bytes, "other.txt": extra };

test("a cross-host diamond commits each upstream independently; Verify remains terminal and recovery never runs the old Recipe", async () => {
  using s3 = await publicationFixture();
  const bindings = await (async () => {
    using asus = s3.machine("asus", true);
    using e14 = s3.machine("e14", true);
    const first = asus.create("first");
    const source = asus.ingest(first, "sample", raw);
    const input = asus.pin(first, source.pkgId);
    const dir = e14.create("compute");
    e14.run(dir, ["case", "copy", input[0], "--from-case", first]);
    const build = e14.seal(dir, "summary", source.pkgId, chosen);
    const verify = trial(e14, dir, "verify", {
      report: { pkg: build.pkgId, path: "value.txt" }, raw: { pkg: source.pkgId, path: chosen },
    }, bytes);
    const buildIds = e14.pin(dir, build.pkgId);
    const verifyIds = e14.pin(dir, verify.pkgId);
    const unrelated = e14.ingest(dir, "unrelated", { "private.txt": "unrelated bytes" });
    const draft = DraftCreateResultSchema.parse(e14.run(dir, ["pkg", "draft", "new", "private"]).data);
    fs.writeFileSync(path.join(draft.draftDir, "private.env"), "private draft key");
    fs.writeFileSync(e14.audit + ".stop", "");
    const before = snapshot(path.join(dir, "store"));
    const pushed = result.parse((await e14.runRemote(dir, ["pkg", "push", build.pkgId])).data);
    expect(pushed.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "source", hostId: "asus", recordId: input[1], current: "recoverable" }),
      expect.objectContaining({ role: "build", hostId: "e14", recordId: buildIds[1], inputs: [{ slot: "selected", path: chosen, recordId: input[1] }] }),
    ]));
    const sourceKey = visible("asus", input[1]), buildKey = visible("e14", buildIds[1]), verifyKey = visible("e14", verifyIds[1]);
    expect([...s3.objects.keys()].filter(key => key.includes("/publications/")).sort()).toEqual([sourceKey, buildKey].sort());
    expect(s3.objects.get(blob(extra))?.toString()).toBe(extra);
    expect(s3.objects.get(blob(bytes))?.toString()).toBe(bytes);
    expect(s3.requests.some(r => r.path === blob(bytes) && r.method === "GET" && r.identity === "reader")).toBe(true);
    const buildCommit = s3.objects.get(buildKey)!;
    expect(JSON.parse(buildCommit.toString())).toMatchObject({ inputs: [{ hostId: "asus", pkgId: input[0], recordId: input[1], path: chosen }],
      dependencies: [{ recordId: input[1], commit: { status: "verified", sha256: `sha256:${new Bun.CryptoHasher("sha256").update(s3.objects.get(sourceKey)!).digest("hex")}` } }] });
    const reviewed = result.parse((await e14.runRemote(dir, ["pkg", "push", verify.pkgId])).data);
    expect(reviewed.records.find(item => item.role === "verify")?.inputs).toEqual([
      { slot: "raw", path: chosen, recordId: input[1] }, { slot: "report", path: "value.txt", recordId: buildIds[1] },
    ]);
    expect(s3.objects.get(buildKey)).toEqual(buildCommit);
    expect(s3.requests.filter(r => r.method === "PUT" && r.path === blob(bytes))).toHaveLength(1);
    expect([...s3.objects.keys()].filter(key => key.includes("/publications/")).sort()).toEqual([sourceKey, buildKey, verifyKey].sort());
    expect(s3.objects.has(blob("unrelated bytes"))).toBe(false);
    expect(s3.objects.has(blob("private draft key"))).toBe(false);
    for (const [key, object] of s3.objects) {
      const text = key.endsWith(".tar.zst") ? (await Bun.zstdDecompress(object)).toString() : object.toString();
      expect(text).not.toMatch(/private draft key|fixture-(read|write)-(secret|key)|Authorization:/);
      expect(text).not.toContain(unrelated.pkgId);
    }
    expect(snapshot(path.join(dir, "store"))).toEqual(before);
    expect(fs.readFileSync(e14.audit, "utf8")).toBe("summary\ntrial\n");
    return { input, buildIds, verifyIds, buildKey, sourceKey };
  })();
  using cold = s3.machine("mini-pc", false);
  const { input, buildIds, verifyIds, buildKey, sourceKey } = bindings;
  s3.requests.length = 0;
  const checked = result.parse((await cold.runRemote(cold.tmp, ["pkg", "check", ...verifyIds, "--host", "e14"])).data);
  expect(checked.records.map(item => item.recordId).sort()).toEqual([input[1], buildIds[1], verifyIds[1]].sort());
  expect(checked.records.every(item => item.current === "recoverable")).toBe(true);
  expect(s3.requests.filter(r => r.path === blob(bytes))).toHaveLength(1);
  expect(s3.requests.filter(r => r.path === sourceKey)).toHaveLength(1);
  expect(s3.requests.some(r => r.path === buildKey)).toBe(true);
  for (const [ids, name, contents] of [[input, "other.txt", extra], [buildIds, "value.txt", bytes], [verifyIds, "value.txt", bytes]] as const) {
    const target = path.join(cold.tmp, ids[1].slice(7));
    await cold.runRemote(cold.tmp, ["pkg", "fetch", ...ids, "--path", name, "--to", target]);
    expect(fs.readFileSync(target, "utf8")).toBe(contents);
  }
  // A semantically plausible replacement is still not the exact upstream commit originally bound.
  s3.objects.set(sourceKey, Buffer.concat([s3.objects.get(sourceKey)!, Buffer.from("\n")]));
  const changed = await cold.runRemote(cold.tmp, ["pkg", "check", ...buildIds, "--metadata-only"], 4);
  expect(changed.error?.details).toMatchObject({ current: "corrupt", reason: "dependency_conflict" });
  const target = path.join(cold.tmp, "substituted");
  await cold.runRemote(cold.tmp, ["pkg", "fetch", ...verifyIds, "--path", "value.txt", "--to", target], 4);
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.existsSync(cold.root)).toBe(false);
  expect(s3.requests.every(r => r.identity === "reader" && r.method === "GET")).toBe(true);
}, 30000);

test("receiver refusal and interrupted writes block only dependent commits; retries repair missing bytes and never invent lost history", async () => {
  using s3 = await publicationFixture();
  using machine = s3.machine("asus", true);
  using cold = s3.machine("e14", false);
  const dir = machine.create("branches");
  const input = machine.ingest(dir, "left", raw);
  const second = machine.ingest(dir, "right", { "right.txt": "other branch" });
  const build = machine.seal(dir, "summary", input.pkgId, chosen);
  const root = trial(machine, dir, "verify", {
    left: { pkg: build.pkgId, path: "value.txt" }, right: { pkg: second.pkgId, path: "right.txt" },
  }, "unique review");
  const a = machine.pin(dir, input.pkgId), b = machine.pin(dir, second.pkgId);
  const summary = machine.pin(dir, build.pkgId), ids = machine.pin(dir, root.pkgId);
  const leftKey = visible("asus", a[1]), rightKey = visible("asus", b[1]), topKey = visible("asus", ids[1]);
  const push = ["pkg", "push", root.pkgId];
  fs.writeFileSync(machine.audit + ".stop", "");
  await machine.runRemote(dir, ["pkg", "push", input.pkgId]);
  const old = s3.objects.get(leftKey);
  s3.faults.intercept = r => r.identity === "reader" && r.path === blob(extra) ? 403 : undefined;
  const denied = await machine.runRemote(dir, push, 3);
  expect(denied.error?.details).toMatchObject({ history: "unpublished", blockedBy: [summary[1]],
    affected: [{ chain: [ids[1], "left", summary[1], "selected", a[1]], reason: "forbidden" }],
    records: expect.arrayContaining([expect.objectContaining({ recordId: b[1], current: "recoverable" })]) });
  expect(s3.objects.has(topKey)).toBe(false);
  expect(s3.objects.has(visible("asus", summary[1]))).toBe(false);
  expect(s3.objects.has(rightKey)).toBe(true);
  expect(s3.objects.get(leftKey)).toEqual(old);
  s3.objects.delete(blob(extra));
  s3.faults.intercept = r => r.method === "PUT" && r.path === blob("unique review") ? 503 : undefined;
  const failed = await machine.runRemote(dir, push, 3);
  expect(failed.error?.details).toMatchObject({ history: "unpublished", unchecked: ["value.txt"] });
  expect(s3.objects.get(blob(extra))?.toString()).toBe(extra);
  expect(s3.objects.has(visible("asus", summary[1]))).toBe(true);
  expect(s3.objects.has(topKey)).toBe(false);
  delete s3.faults.intercept;
  s3.requests.length = 0;
  await machine.runRemote(dir, push);
  const catalog = `${packages}/asus/index/catalog.jsonl`;
  const permanentWrites = s3.requests.filter(r => r.method === "PUT" && !r.path.includes("/locks/") &&
    r.path !== catalog && !r.path.startsWith(`${packages}/titles/`));
  expect(permanentWrites.map(r => r.path).sort()).toEqual([topKey, blob("unique review")].sort());
  const original = s3.objects.get(topKey);
  s3.objects.delete(blob(extra));
  const lost = await cold.runRemote(cold.tmp, ["pkg", "check", ...ids], 3);
  expect(lost.error?.details).toMatchObject({ history: "published", current: "missing",
    affected: [{ chain: [ids[1], "left", summary[1], "selected", a[1]], reason: "missing" }] });
  await machine.runRemote(dir, push);
  expect(s3.objects.get(topKey)).toEqual(original);
  s3.objects.delete(leftKey);
  s3.requests.length = 0;
  for (const error of [(await cold.runRemote(cold.tmp, ["pkg", "check", ...ids], 3)).error, (await machine.runRemote(dir, push, 3)).error]) {
    expect(error?.details).toMatchObject({ history: "published", current: "missing", records: expect.arrayContaining([
      expect.objectContaining({ recordId: a[1], history: "unknown", reason: "missing_historical_commit" }),
    ]) });
  }
  expect(s3.requests.every(r => r.method === "GET" || r.method === "HEAD")).toBe(true);
  expect(s3.objects.get(topKey)).toEqual(original);
  expect(fs.readFileSync(machine.audit, "utf8")).toBe("summary\ntrial\n");
}, 30000);

test("one Package ID preserves divergent outputs and distinct equivalent originals in independent Cases", async () => {
  using s3 = await publicationFixture();
  using machine = s3.machine("asus", true);
  using cold = s3.machine("e14", false);
  const variants = [["one", "left"], ["two", "right"], ["three", "left"]] as const;
  const ids = [];
  for (const [slug, value] of variants) {
    const dir = machine.create(slug);
    const build = trial(machine, dir, "build", {}, value);
    const pair = machine.pin(dir, build.pkgId);
    ids.push(pair);
    await machine.runRemote(dir, ["pkg", "push", build.pkgId]);
  }
  expect(new Set(ids.map(pair => pair[0])).size).toBe(1);
  expect(new Set(ids.map(pair => pair[1])).size).toBe(3);
  expect(s3.requests.filter(r => r.path === blob("left") && r.method === "PUT")).toHaveLength(1);
  for (const [i, pair] of ids.entries()) {
    const dest = path.join(cold.tmp, `recovered-${i}`);
    await cold.runRemote(cold.tmp, ["pkg", "fetch", ...pair, "--path", "value.txt", "--to", dest]);
    expect(fs.readFileSync(dest, "utf8")).toBe(variants[i]![1]);
  }
}, 30000);
