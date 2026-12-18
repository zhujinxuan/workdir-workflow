import { test, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { packages, publicationFixture, type S3Request } from "./fixtures/publication.ts";
import { snapshot } from "./fixtures/portable.ts";

const titleRequest = (r: S3Request) => r.path.startsWith(`${packages}/titles/`);
const titleWrite = (r: S3Request) => titleRequest(r) && r.method === "PUT";
const metadata = z.object({ records: z.array(z.object({ pkgId: z.string(), recordId: z.string(), inputs: z.array(z.unknown()) })) });
function shared(machine: { config: string; root: string; tmp: string; options: object }) {
  fs.writeFileSync(machine.config, JSON.stringify({ defaultRoot: machine.root, ...machine.options,
    projectSync: { root: path.join(machine.tmp, "nas"), authority: "asus" } }));
}

function restore(ids: readonly [string, string], name: string) {
  return ["case", "restore", name, "--project", "sample", "--record", `asus,${ids[0]},${ids[1]}`];
}

test("Retitle updates only display across a Source → Build → Verify closure; cold restore preserves bodies and Delivery history", async () => {
  using s3 = await publicationFixture();
  using host = s3.machine("asus", true);
  using cold = s3.machine("e14", false);
  // Construct the pre-onboarding v5 snapshot before enabling portable receipts.
  fs.writeFileSync(host.config, JSON.stringify({ defaultRoot: host.root }));
  const dir = host.create("source");
  const source = host.ingest(dir);
  const build = host.seal(dir, "result", source.pkgId, "wind.csv");
  const verify = host.seal(dir, "review", build.pkgId, "value.txt", "verify");
  fs.writeFileSync(host.audit + ".stop", "");
  const sourceBody = "\r\n# Original section\r\n原文\r\n";
  const body = "正文\r\n```md\r\n# Example\r\n```\r\n";
  fs.writeFileSync(path.join(source.storeDir, "README.md"), "\uFEFFOld title\r\n===\r\n" + sourceBody);
  fs.writeFileSync(path.join(build.storeDir, "README.md"), body);
  fs.rmSync(path.join(verify.storeDir, "README.md"), { force: true });
  host.run(dir, ["project", "deliver", "create", build.pkgId, "--slug", "report", "--title", "Historical report"]);
  shared(host);
  const ids = host.pin(dir, verify.pkgId);
  const delivery = path.join(path.dirname(dir), "deliveries");
  const historical = snapshot(delivery);
  const push = ["pkg", "push", verify.pkgId];
  const original = metadata.parse((await host.runRemote(dir, push)).data);
  const immutable = new Map([...s3.objects].filter(([key]) => !key.startsWith(`${packages}/titles/`)));
  const check = ["pkg", "check", ...ids, "--metadata-only"];
  expect((await cold.runRemote(cold.tmp, check)).data).toMatchObject({ records: expect.arrayContaining([
    expect.objectContaining({ pkgId: source.pkgId, display: expect.objectContaining({ status: "available", title: "Old title" }) }),
    expect.objectContaining({ pkgId: build.pkgId, display: expect.objectContaining({ status: "absent" }) }),
    expect.objectContaining({ pkgId: verify.pkgId, display: expect.objectContaining({ status: "absent" }) }),
  ]) });
  const names = [[source, "原始观测"], [build, "Analysis ##"], [verify, "Review"]] as const;
  s3.requests.length = 0;
  for (const [pkg, title] of names) host.run(dir, ["project", "retitle", pkg.pkgId, title]);
  expect(s3.requests).toEqual([]);
  expect(host.pin(dir, verify.pkgId)).toEqual(ids);
  const pushed = await host.runRemote(dir, push);
  expect(metadata.parse(pushed.data)).toEqual(original);
  expect(s3.requests.filter(r => r.method === "PUT")).toHaveLength(3);
  expect(s3.requests.filter(titleWrite)).toHaveLength(3);
  for (const [key, bytes] of immutable) expect(s3.objects.get(key)).toEqual(bytes);
  expect(snapshot(delivery)).toEqual(historical);
  s3.requests.length = 0;
  await host.runRemote(dir, push);
  expect(s3.requests.some(r => r.method === "PUT")).toBe(false);
  for (const key of s3.objects.keys()) if (key.includes("/index/")) s3.objects.delete(key);
  s3.requests.length = 0;
  const latest = await cold.runRemote(cold.tmp, check);
  expect(metadata.parse(latest.data)).toEqual(original);
  expect(latest.data).toMatchObject({ records: expect.arrayContaining(names.map(([pkg, title]) =>
    expect.objectContaining({ pkgId: pkg.pkgId, display: expect.objectContaining({ status: "available", title }) }))) });
  const fetched = await cold.runRemote(cold.tmp, ["pkg", "fetch", ...ids, "--path", "value.txt", "--to", "value"]);
  expect(fetched.data).toMatchObject({ display: { title: "Review" } });
  expect(fs.readFileSync(path.join(cold.tmp, "value"), "utf8")).toBe("42\n");
  const name = "2026-12-18-received";
  await cold.runRemote(cold.tmp, restore(ids, name));
  const store = path.join(cold.root, "sample", name, "store");
  for (const [pkg] of names) expect(fs.readFileSync(path.join(store, pkg.dirName, "README.md")))
    .toEqual(fs.readFileSync(path.join(pkg.storeDir, "README.md")));
  expect(fs.readFileSync(path.join(store, source.dirName, "out", "README.md"), "utf8")).toBe("# Output\r\n");
  s3.faults.intercept = r => titleRequest(r) ? 403 : undefined;
  const unavailable = "2026-12-18-originals";
  const bare = await cold.runRemote(cold.tmp, restore(ids, unavailable));
  expect(bare.data).toMatchObject({ titles: expect.arrayContaining([
    expect.objectContaining({ pkgId: source.pkgId, status: "failed", reason: "forbidden" }),
  ]) });
  const untitled = path.join(cold.root, "sample", unavailable, "store");
  expect(fs.readFileSync(path.join(untitled, source.dirName, "README.md"), "utf8")).toBe("\uFEFF" + sourceBody);
  expect(fs.readFileSync(path.join(untitled, build.dirName, "README.md"), "utf8")).toBe(body);
  expect(fs.existsSync(path.join(untitled, verify.dirName, "README.md"))).toBe(false);
  expect(fs.readFileSync(host.audit, "utf8")).toBe("result\nreview\n");
  expect(s3.requests.every(r => r.identity === "reader" && r.method === "GET")).toBe(true);
}, 60000);

test("a queued pinned selection picks up the current H1; refusal and uncertain replies never undo publication", async () => {
  using s3 = await publicationFixture();
  using host = s3.machine("asus", true);
  using cold = s3.machine("e14", false);
  shared(host);
  const dir = host.create("queue");
  const pkg = host.ingest(dir);
  const ids = host.pin(dir, pkg.pkgId);
  const rename = (title: string) => host.run(dir, ["project", "retitle", pkg.pkgId, title]);
  const push = ["pkg", "push", pkg.pkgId];
  const check = ["pkg", "check", ...ids];
  rename("Draft");
  s3.faults.intercept = r => r.method === "PUT" && r.path.includes("/publications/") ? 403 : undefined;
  const queued = await host.runRemote(dir, push, 3);
  const { roundId } = z.object({ roundId: z.string() }).parse(queued.error?.details);
  rename("Final");
  delete s3.faults.intercept;
  s3.faults.loseResponse = titleWrite;
  const resumed = await host.runRemote(dir, ["pkg", "push", "--resume", roundId]);
  expect(resumed.data).toMatchObject({ recordId: ids[1], titleSync: [{ title: "Final", status: "updated" }] });
  expect(s3.requests.filter(titleWrite)).toHaveLength(1);
  expect((await cold.runRemote(cold.tmp, check)).data).toMatchObject({ display: { title: "Final" } });
  delete s3.faults.loseResponse;
  rename("Blocked");
  s3.faults.intercept = r => titleWrite(r) ? 403 : undefined;
  const failed = await host.runRemote(dir, push);
  expect(failed.data).toMatchObject({ history: "published", current: "recoverable",
    titleSync: [{ status: "failed", title: "Final", reason: "forbidden" }] });
  expect((await cold.runRemote(cold.tmp, check)).data).toMatchObject({ display: { title: "Final" } });
  s3.faults.intercept = r => titleRequest(r) ? 403 : undefined;
  const to = path.join(cold.tmp, "input");
  const fetched = await cold.runRemote(cold.tmp, ["pkg", "fetch", ...ids, "--path", "wind.csv", "--to", to]);
  expect(fetched.data).toMatchObject({ display: { title: null, status: "failed", reason: "forbidden" } });
  expect(fs.readFileSync(to, "utf8")).toBe("8.2\n");
  delete s3.faults.intercept;
  const key = s3.requests.find(titleWrite)!.path;
  const invalid = Buffer.from(JSON.stringify({ ...JSON.parse(s3.objects.get(key)!.toString()), project: "unrelated" }));
  s3.objects.set(key, invalid);
  expect((await cold.runRemote(cold.tmp, check)).data).toMatchObject({ current: "recoverable", display: { status: "failed", reason: "corrupt", title: null } });
  expect((await host.runRemote(dir, push)).data).toMatchObject({ titleSync: [{ status: "failed", reason: "corrupt" }] });
  expect(s3.objects.get(key)).toEqual(invalid);
}, 45000);

test("a delayed replacement loses CAS; same-ID records share one Project title, never another Project's", async () => {
  using s3 = await publicationFixture();
  using host = s3.machine("asus", true);
  using cold = s3.machine("e14", false);
  using executor = s3.machine("e14", true);
  shared(host);
  const first = host.create("first"), second = host.create("second"), other = host.create("another", "independent");
  const pin = (dir: string) => host.pin(dir, host.ingest(dir).pkgId);
  const pins = [pin(first), pin(second), pin(other)] as const;
  const pkgId = pins[0][0];
  expect(new Set(pins.map(pin => pin[0])).size).toBe(1);
  expect(new Set(pins.map(pin => pin[1])).size).toBe(3);
  const push = ["pkg", "push", pkgId];
  const rename = (dir: string, title: string) => host.run(dir, ["project", "retitle", pkgId, title]);
  rename(first, "Baseline");
  rename(other, "Independent");
  for (const dir of [first, second, other]) await host.runRemote(dir, push);
  rename(first, "Late");
  const blocked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  s3.faults.pause = async r => {
    if (!titleWrite(r)) return;
    delete s3.faults.pause;
    blocked.resolve();
    await release.promise;
  };
  const late = host.runRemote(first, push);
  try {
    await Promise.race([blocked.promise, late.then(() => { throw new Error("No delayed title write"); })]);
    rename(second, "Winner");
    await host.runRemote(second, push);
  } finally { release.resolve(); }
  expect((await late).data).toMatchObject({ titleSync: [{ status: "conflict", title: "Winner" }] });
  expect(s3.requests.filter(r => titleWrite(r) && r.ifMatch)).toHaveLength(2);
  const execDir = executor.create("job");
  const exec = executor.ingest(execDir);
  executor.run(execDir, ["project", "retitle", exec.pkgId, "Executor suggestion"]);
  executor.pin(execDir, exec.pkgId);
  shared(executor);
  s3.requests.length = 0;
  expect((await executor.runRemote(execDir, push)).data).toMatchObject({ titleSync: [{ status: "skipped", reason: "authority_required" }] });
  fs.writeFileSync(host.config, JSON.stringify({ defaultRoot: host.root, ...host.options }));
  rename(first, "Unconfigured writer");
  expect((await host.runRemote(first, push)).data).toMatchObject({ titleSync: [{ status: "skipped", reason: "authority_required" }] });
  expect(s3.requests.some(titleWrite)).toBe(false);
  for (const pair of pins) {
    const result = await cold.runRemote(cold.tmp, ["pkg", "check", ...pair, "--metadata-only"]);
    expect(result.data).toMatchObject({ recordId: pair[1], display: { title: pair === pins[2] ? "Independent" : "Winner" } });
  }
}, 60000);
