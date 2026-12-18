import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { managed, packages, publicationFixture } from "./fixtures/publication.ts";
import { snapshot } from "./fixtures/portable.ts";

const cli = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");
const accepted = z.object({ roundId: z.string().uuid(), state: z.string() });
const report = accepted.extend({ fullCoverage: z.boolean(), unscanned: z.array(z.string()), records: z.array(z.object({
  pkgId: z.string(), recordId: z.string(), state: z.string(), rechecked: z.boolean(), current: z.string().optional(),
  lastPublishedAt: z.string().datetime().optional(), role: z.string(), caseDir: z.string(),
})) });
function blob(text: string) {
  const hex = new Bun.CryptoHasher("sha256").update(text).digest("hex");
  return `${managed}/sha256/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`;
}
function commits(objects: Map<string, Buffer>) {
  return [...objects.entries()].filter(([key]) => key.includes("/publications/")).map(([, body]) => JSON.parse(body.toString()).recordId).sort();
}

for (const background of [false, true]) test(`one ${background ? "detached" : "foreground"} round fixes each Case before its first transfer`, async () => {
  using s3 = await publicationFixture();
  using owner = s3.machine("asus", true);
  const a = owner.create("early", "alpha"), b = owner.create("later", "zulu");
  const source = owner.ingest(a, "source", { "x.txt": "same" });
  const second = owner.ingest(b, "source", { "x.txt": "same" });
  expect(second.pkgId).toBe(source.pkgId);
  const frozen = path.join(owner.root, "blocked");
  fs.mkdirSync(frozen); fs.writeFileSync(path.join(frozen, "workdir-dag.yaml"), "invalid: [");
  const untouched = snapshot(frozen);
  fs.writeFileSync(path.join(a, "drafts", "private.env"), "private secret");
  fs.writeFileSync(path.join(b, "loose.txt"), "loose");
  let before = "", after = "";
  s3.faults.intercept = request => {
    if (!before && request.path.includes("/publications/")) {
      before = owner.seal(a, "too-late", source.pkgId, "x.txt").pkgId;
      after = owner.seal(b, "in-time", second.pkgId, "x.txt").pkgId;
    }
    return undefined;
  };
  let data = (await owner.runRemote(a, ["pkg", "push", ...(background ? ["--background"] : [])])).data;
  if (background) {
    expect(data).toMatchObject({ state: "accepted", scope: "root", root: owner.root });
    expect(data).not.toHaveProperty("fullCoverage");
    const { roundId } = accepted.parse(data);
    for (let i = 0; i < 40; i++) {
      data = (await owner.runRemote(a, ["pkg", "push", "--status", roundId])).data;
      if (accepted.parse(data).state === "finished") break;
    }
  }
  const round = report.parse(data);
  expect(round).toMatchObject({ state: "finished", fullCoverage: true, unscanned: [] });
  expect(round.records.map(item => [item.caseDir, item.role])).toEqual(expect.arrayContaining([[a, "source"], [b, "source"], [b, "build"]]));
  expect(round.records).toHaveLength(3);
  expect(round.records.find(item => item.role === "build")?.pkgId).toBe(after);
  expect(commits(s3.objects)).toEqual(round.records.map(item => item.recordId).sort());
  expect(s3.requests.filter(r => r.method === "PUT" && r.path === blob("same"))).toHaveLength(1);
  expect(s3.objects.has(blob("private secret")) || s3.objects.has(blob("loose"))).toBe(false);
  expect(snapshot(frozen)).toEqual(untouched);
  expect(data).toMatchObject({ catalogs: [{ host: "asus", status: "updated", records: 3 }], titleSync: expect.any(Array) });
  delete s3.faults.intercept;
  const review = owner.seal(a, "review", before, "value.txt", "verify");
  const later = report.parse((await owner.runRemote(a, ["pkg", "push", "--resume", round.roundId])).data);
  expect(later.records.every(item => item.state === "previously_published" && !item.rechecked && item.lastPublishedAt)).toBe(true);
  expect(commits(s3.objects)).toHaveLength(3);
  s3.requests.length = 0;
  const next = report.parse((await owner.runRemote(a, ["pkg", "push"])).data);
  expect(next.records).toHaveLength(5);
  expect(next.records).toContainEqual(expect.objectContaining({ role: "verify", pkgId: review.pkgId, rechecked: true }));
  expect(next.records).toContainEqual(expect.objectContaining({ caseDir: a, role: "source", rechecked: true }));
  expect(next.records).toContainEqual(expect.objectContaining({ caseDir: b, role: "source", rechecked: false, current: "unchecked" }));
  expect(s3.requests.some(r => r.method === "GET" && r.path === blob("same"))).toBe(true);
  s3.requests.length = 0;
  const old = report.parse((await owner.runRemote(b, ["pkg", "push"])).data);
  expect(old.records.every(item => !item.rechecked && item.current === "unchecked")).toBe(true);
  expect(s3.requests.some(r => r.path.startsWith(`${managed}/sha256/`))).toBe(false);
}, 30000);

test("offline scan fixes both Cases; resume rejects a changed target and never resolves a newly sealed result", async () => {
  using s3 = await publicationFixture();
  using owner = s3.machine("asus", true);
  const a = owner.create("first"), b = owner.create("second");
  owner.ingest(a, "one", { "x": "first" }); owner.ingest(b, "two", { "x": "second" });
  s3.faults.intercept = () => 503;
  const failed = report.parse((await owner.runRemote(a, ["pkg", "push"], 3)).error?.details);
  expect(failed).toMatchObject({ fullCoverage: false, unscanned: [] });
  expect(failed.records.map(item => item.state)).toEqual(["commit_unknown", "commit_unknown"]);
  owner.ingest(b, "private", { "x": "after" });
  delete s3.faults.intercept;
  const resume = ["pkg", "push", "--resume", failed.roundId];
  const config = fs.readFileSync(owner.config);
  const changed = JSON.parse(config.toString());
  changed.blobRemote.stores.managed.prefix = "changed/wpkg-blobs";
  fs.writeFileSync(owner.config, JSON.stringify(changed));
  s3.requests.length = 0;
  expect((await owner.runRemote(a, resume, 3)).error?.code).toBe("PUSH_TARGET_CHANGED");
  expect(s3.requests).toEqual([]);
  fs.writeFileSync(owner.config, config);
  const done = report.parse((await owner.runRemote(b, resume)).data);
  expect(done.fullCoverage).toBe(true);
  expect(commits(s3.objects)).toEqual(failed.records.map(item => item.recordId).sort());
  expect(s3.objects.has(blob("after"))).toBe(false);
  await owner.runRemote(a, ["pkg", "push", "--case", a], 2);
  await owner.runRemote(a, [...resume, failed.records[0]!.pkgId], 2);
}, 20000);

test("termination after the server persisted a commit leaves the unscanned tail outside resume", async () => {
  using s3 = await publicationFixture();
  using owner = s3.machine("asus", true);
  const a = owner.create("first", "alpha"), b = owner.create("later", "zulu");
  owner.ingest(a, "one", { "x": "first" }); owner.ingest(b, "two", { "x": "second" });
  const child = Bun.spawn([process.execPath, cli, "pkg", "push", "--config", owner.config, "--json"],
    { cwd: a, env: owner.env, stdout: "ignore", stderr: "ignore" });
  s3.faults.loseResponse = request => {
    if (!request.path.includes("/publications/")) return false;
    child.kill("SIGKILL");
    return true;
  };
  await child.exited;
  delete s3.faults.loseResponse;
  const status = report.parse((await owner.runRemote(a, ["pkg", "push", "--status", "latest"])).data);
  expect(status).toMatchObject({ state: "interrupted", fullCoverage: false, unscanned: [b] });
  expect(status.records).toMatchObject([{ state: "commit_unknown" }]);
  owner.ingest(a, "newer", { "x": "not selected" });
  const continued = report.parse((await owner.runRemote(a, ["pkg", "push", "--resume", status.roundId], 3)).error?.details);
  expect(continued).toMatchObject({ fullCoverage: false, unscanned: [b], records: [{ state: "previously_published" }] });
  expect(commits(s3.objects)).toEqual([status.records[0]!.recordId]);
  expect(s3.requests.filter(r => r.method === "PUT" && r.path.includes("/publications/"))).toHaveLength(1);
  expect(s3.requests.filter(r => r.method === "PUT" && r.path.startsWith(`${managed}/sha256/`))).toHaveLength(1);
}, 15000);

test("single Push pins actual upstream only; unconfirmed commit reconciles and metadata faults do not withdraw publication", async () => {
  using s3 = await publicationFixture();
  using owner = s3.machine("asus", true);
  const dir = owner.create("selected");
  const source = owner.ingest(dir, "raw", { "x": "selected", "y": "also needed" });
  const result = owner.seal(dir, "build", source.pkgId, "x");
  const [, selected] = owner.pin(dir, result.pkgId);
  owner.ingest(dir, "trial", { "z": "excluded" });
  const key = `${packages}/asus/publications/${selected.slice(7, 9)}/${selected.slice(7)}.json`;
  s3.faults.loseResponse = request => request.path === key;
  s3.faults.intercept = request => request.path === key && s3.objects.has(key) ? 503 : undefined;
  const lost = (await owner.runRemote(owner.tmp, ["pkg", "push", result.pkgId, "--case", dir], 3)).error?.details;
  expect(lost).toMatchObject({ scope: "package", history: "unknown", recordId: selected, fullCoverage: false,
    records: expect.arrayContaining([expect.objectContaining({ state: "commit_unknown", inputs: [expect.objectContaining({ slot: "selected", pkgId: source.pkgId })] })]) });
  expect(s3.objects.get(blob("also needed"))?.toString()).toBe("also needed");
  expect(s3.objects.has(blob("excluded"))).toBe(false);
  s3.faults.intercept = request => request.path.endsWith("catalog.jsonl") ? 503 : undefined;
  const resumed = (await owner.runRemote(dir, ["pkg", "push", "--resume", accepted.parse(lost).roundId])).data;
  expect(resumed).toMatchObject({ history: "published", current: "recoverable", fullCoverage: true, recordId: selected,
    catalogs: [{ status: "stale" }], titleSync: expect.any(Array) });
  expect(s3.requests.filter(r => r.path === key && r.method === "PUT")).toHaveLength(1);
  expect(commits(s3.objects)).toHaveLength(2);
}, 20000);

test("resume cannot borrow an equivalent Source from a different origin at the selected path", async () => {
  using s3 = await publicationFixture();
  using owner = s3.machine("asus", true);
  const a = owner.create("selected"), b = owner.create("other");
  const original = owner.ingest(a, "weather");
  expect(owner.ingest(b, "weather").pkgId).toBe(original.pkgId);
  s3.faults.intercept = () => 503;
  const offline = (await owner.runRemote(a, ["pkg", "push", original.pkgId], 3)).error?.details;
  const { roundId } = accepted.parse(offline);
  delete s3.faults.intercept;
  fs.renameSync(a, path.join(owner.tmp, "original"));
  fs.renameSync(b, a);
  s3.requests.length = 0;
  const rejected = (await owner.runRemote(a, ["pkg", "push", "--resume", roundId], 4)).error?.details;
  expect(rejected).toMatchObject({ fullCoverage: false, issues: [{ reason: "PUSH_RECORD_CHANGED" }] });
  expect(s3.requests.some(request => request.method === "PUT" && !request.path.endsWith("catalog.jsonl"))).toBe(false);
  expect(commits(s3.objects)).toEqual([]);
}, 15000);

test("old local-only Source requires onboarding; conflict blocks its descendants but not unrelated commits", async () => {
  using s3 = await publicationFixture();
  using owner = s3.machine("asus", true);
  const dir = owner.create("old");
  const cfg = fs.readFileSync(owner.config);
  fs.writeFileSync(owner.config, JSON.stringify({ defaultRoot: owner.root }));
  const old = owner.ingest(dir, "old", { "x": "old bytes" });
  fs.writeFileSync(owner.config, cfg);
  const unpinned = (await owner.runRemote(dir, ["pkg", "push"], 3)).error?.details;
  expect(unpinned).toMatchObject({ fullCoverage: false, issues: [{ reason: "PACKAGE_NOT_PINNED", path: old.storeDir }] });
  owner.pin(dir, old.pkgId);
  owner.seal(dir, "derived", old.pkgId, "x");
  fs.writeFileSync(owner.config, JSON.stringify({ defaultRoot: owner.root }));
  const good = owner.ingest(dir, "other", { "x": "good" });
  fs.writeFileSync(owner.config, cfg);
  owner.pin(dir, good.pkgId);
  s3.objects.set(blob("old bytes"), Buffer.from("bad bytes"));
  const partial = (await owner.runRemote(dir, ["pkg", "push"], 4)).error?.details;
  expect(partial).toMatchObject({ fullCoverage: false,
    affected: expect.arrayContaining([{ chain: [expect.any(String), "selected", expect.any(String)], reason: "corrupt" }]),
    records: expect.arrayContaining([
    expect.objectContaining({ pkgId: old.pkgId, state: "conflict" }), expect.objectContaining({ role: "build", reason: "dependency_failed" }),
    expect.objectContaining({ pkgId: good.pkgId, history: "published" }),
  ]) });
  expect(commits(s3.objects)).toHaveLength(1);
  expect(s3.objects.get(blob("good"))?.toString()).toBe("good");
  expect(s3.objects.get(blob("old bytes"))?.toString()).toBe("bad bytes");
}, 20000);
