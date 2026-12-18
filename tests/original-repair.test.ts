import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { base, managed, packages, publicationFixture } from "./fixtures/publication.ts";

const original = "42\n";
const hash = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const digest = `sha256:${hash(original)}`;
function blob(text: string) {
  const hex = hash(text);
  return `${managed}/sha256/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`;
}
const key = blob(original);
const conflict = Buffer.from("24\n");
const repairs = `${managed}/repairs/`;

test("cross-project Source, Build and Verify recover separately using permanent evidence, never from a failed readback or a re-run", async () => {
  using s3 = await publicationFixture();
  using asus = s3.machine("asus", true);
  using e14 = s3.machine("e14", true);
  const first = asus.create("first");
  const extra = "whole package required\n";
  const input = asus.ingest(first, "raw", { "file.txt": original, "other.txt": extra });
  const source = asus.pin(first, input.pkgId);
  const dir = e14.create("compute");
  e14.run(dir, ["case", "copy", source[0], "--from-case", first]);
  const build = e14.pin(dir, e14.seal(dir, "summary", source[0], "file.txt").pkgId);
  const verify = e14.pin(dir, e14.seal(dir, "review", build[0], "value.txt", "verify").pkgId);
  fs.writeFileSync(e14.audit + ".stop", "");
  await e14.runRemote(dir, ["pkg", "push", verify[0]]);
  const independent = asus.create("second", "another");
  const other = asus.pin(independent, asus.ingest(independent, "independent", { "independent.csv": original }).pkgId);
  await asus.runRemote(independent, ["pkg", "push", other[0]]);
  const permanent = [...s3.objects].filter(([key]) => key.includes("/publications/") || key.endsWith(".tar.zst"));
  expect(s3.requests.filter(r => r.method === "PUT" && r.path === key)).toHaveLength(1);
  const inspect = ["pkg", "repair", ...source, "--host", "asus", "--sha256", digest];
  const full = [...inspect, "--all"];
  const file = path.join(input.storeDir, "out", "file.txt");
  const fix = [...full, "--authorize", "--from", file];
  const check = ["pkg", "check", ...verify, "--host", "e14"];
  s3.objects.delete(key);
  s3.requests.length = 0;
  const missing = await asus.runRemote(first, check, 3);
  expect(missing.error?.details).toMatchObject({ history: "published", current: "missing", affected: [{
    chain: [verify[1], "selected", build[1], "selected", source[1]], reason: "missing" }] });
  expect(s3.requests.every(r => r.method === "GET" && r.identity === "reader")).toBe(true);
  expect((await asus.runRemote(first, fix)).data).toMatchObject({ action: { status: "restored" }, current: "recoverable" });
  expect(s3.objects.get(key)?.toString()).toBe(original);
  s3.objects.set(key, conflict);
  s3.requests.length = 0;
  s3.faults.intercept = r => r.identity === "reader" && r.path === key ? 403 : undefined;
  expect((await asus.runRemote(first, fix, 3)).error?.details).toMatchObject({ current: "unknown", records: expect.arrayContaining([
    expect.objectContaining({ recordId: source[1], reason: "forbidden", expected: expect.objectContaining({ sha256: digest }) }),
  ]) });
  delete s3.faults.intercept;
  await asus.runRemote(first, [...full, "--from", file], 2);
  const partial = await asus.runRemote(first, inspect);
  expect(partial.data).toMatchObject({ current: "corrupt", complete: false, affected: expect.arrayContaining([
    expect.objectContaining({ recordId: other[1], project: "another" }),
    expect.objectContaining({ chain: [verify[1], "selected", build[1], "selected", source[1]] }),
  ]) });
  s3.faults.intercept = r => r.prefix?.endsWith("e14/publications/") ? 403 : undefined;
  expect((await asus.runRemote(first, full)).data).toMatchObject({ complete: false, unchecked: expect.arrayContaining([
    expect.objectContaining({ hostId: "e14", reason: "forbidden" }),
  ]) });
  delete s3.faults.intercept;
  const wrong = path.join(asus.tmp, "wrong.txt");
  fs.writeFileSync(wrong, conflict);
  await asus.runRemote(first, [...full, "--authorize", "--from", wrong], 4);
  await asus.runRemote(first, [...full, "--authorize", "--from", path.join(asus.tmp, "lost.txt")], 3);
  expect(s3.requests.every(r => r.method === "GET" && r.identity === "reader")).toBe(true);
  await asus.runRemote(first, ["pkg", "push", source[0]], 4);
  expect(s3.objects.get(key)).toEqual(conflict);
  expect([...s3.objects.keys()].some(k => k.startsWith(repairs))).toBe(false);
  s3.faults.intercept = r => r.identity === "reader" && r.path.startsWith(repairs) && r.path.includes("/copies/") ? 403 : undefined;
  const denied = await asus.runRemote(first, fix, 3);
  expect(denied.error?.details).toMatchObject({ current: "corrupt", action: { status: "failed" } });
  expect([...s3.objects.keys()].some(k => k.startsWith(repairs) && k.includes("/copies/"))).toBe(true);
  expect([...s3.objects.keys()].some(k => k.startsWith(repairs) && k.endsWith(".json"))).toBe(false);
  delete s3.faults.intercept;
  await e14.runRemote(dir, check, 4);
  s3.objects.delete(blob(extra));
  s3.faults.loseResponse = r => r.path.startsWith(repairs);
  s3.faults.versionId = "alternate-v2";
  const repaired = await asus.runRemote(first, fix);
  expect(repaired.data).toMatchObject({ complete: true, unchecked: [], action: { status: "alternate" }, records: expect.arrayContaining([
    expect.objectContaining({ recordId: other[1], current: "recoverable" }),
    ...[source, build, verify].map(ids => expect.objectContaining({ recordId: ids[1], current: "missing" })),
  ]) });
  const receipts = [...s3.objects].filter(([key]) => key.startsWith(repairs) && key.endsWith(".json"));
  expect(receipts).toHaveLength(1);
  const evidence = JSON.parse(receipts[0]![1].toString());
  expect(evidence).toMatchObject({ original: { key: key.slice("/wpkg-test/".length), sha256: digest }, failure: { status: "corrupt" },
    replacement: { status: "verified", size: 3, sha256: digest, versionId: "alternate-v2" } });
  expect(s3.objects.get(`/wpkg-test/${evidence.replacement.key}`)?.toString()).toBe(original);
  expect(s3.objects.get(key)).toEqual(conflict);
  delete s3.faults.loseResponse;
  s3.objects.set(blob(extra), Buffer.from(extra));
  s3.requests.length = 0;
  expect((await asus.runRemote(first, fix)).data).toMatchObject({ action: { status: "already_verified" } });
  for (const [key, bytes] of permanent) expect(s3.objects.get(key)).toEqual(bytes);
  for (const key of s3.objects.keys()) if (key.endsWith("/catalog.jsonl")) s3.objects.delete(key);
  using cold = s3.machine("mini-pc", false);
  for (const [ids, file, host] of [[source, "file.txt", "asus"], [build, "value.txt", "e14"], [verify, "value.txt", "e14"], [other, "independent.csv", "asus"]] as const) {
    const destination = path.join(cold.tmp, ids[1].slice(7));
    expect((await cold.runRemote(cold.tmp, ["pkg", "check", ...ids, "--host", host])).data).toMatchObject({ current: "recoverable", recordId: ids[1] });
    await cold.runRemote(cold.tmp, ["pkg", "fetch", ...ids, "--host", host, "--path", file, "--to", destination]);
    expect(fs.readFileSync(destination, "utf8")).toBe(original);
  }
  expect(fs.existsSync(cold.root)).toBe(false);
  expect(s3.requests.every(r => r.method === "GET" && r.identity === "reader")).toBe(true);
  expect(fs.readFileSync(e14.audit, "utf8")).toBe("summary\nreview\n");
}, 45000);

test("lost host metadata requires the exact original backup, not another Host or a reconstructed history", async () => {
  using s3 = await publicationFixture();
  using asus = s3.machine("asus", true);
  using e14 = s3.machine("e14", true);
  const dir = asus.create("metadata");
  const input = asus.ingest(dir, "raw", { "file.txt": original });
  const ids = asus.pin(dir, input.pkgId);
  await asus.runRemote(dir, ["pkg", "push", ids[0]]);
  const hex = ids[1].slice(7), shard = `${hex.slice(0, 2)}/${hex}`;
  const commit = `${packages}/asus/publications/${shard}.json`, archive = `${packages}/asus/records/${shard}.tar.zst`;
  const tar = s3.objects.get(archive)!, json = s3.objects.get(commit)!;
  const backup = path.join(asus.tmp, "original.tar.zst"), receipt = path.join(asus.tmp, "original.json");
  fs.writeFileSync(backup, tar);
  fs.writeFileSync(receipt, json);
  const repair = ["pkg", "repair", ...ids, "--host", "asus", "--authorize", "--all"];
  const fixArchive = [...repair, "--archive", "--from", backup];
  const fixCommit = [...repair, "--commit", "--from", receipt];
  s3.objects.delete(archive);
  s3.objects.set(archive.replace("/asus/", "/e14/"), tar);
  s3.requests.length = 0;
  const check = ["pkg", "check", ...ids, "--host", "asus"];
  expect((await e14.runRemote(e14.tmp, check, 3)).error?.details).toMatchObject({ history: "published", current: "missing" });
  await e14.runRemote(e14.tmp, fixArchive, 3);
  await asus.runRemote(dir, [...repair, "--archive", "--from", receipt], 4);
  expect(s3.requests.every(r => r.method === "GET" && !r.path.includes("/e14/records/"))).toBe(true);
  await asus.runRemote(dir, fixArchive);
  expect(s3.objects.get(archive)).toEqual(tar);
  const wrong = Buffer.from("corrupt archive");
  s3.objects.set(archive, wrong);
  expect((await asus.runRemote(dir, fixArchive)).data).toMatchObject({ action: { status: "alternate" }, current: "recoverable" });
  expect(s3.objects.get(archive)).toEqual(wrong);
  s3.objects.delete(commit);
  s3.requests.length = 0;
  expect((await e14.runRemote(e14.tmp, check, 3)).error?.details).toMatchObject({ history: "unknown", reason: "missing_historical_commit" });
  s3.objects.delete(`${packages}/asus/index/catalog.jsonl`);
  await asus.runRemote(dir, ["pkg", "push", ids[0]], 3);
  await e14.runRemote(e14.tmp, fixCommit, 3);
  using empty = s3.machine("asus", true);
  await empty.runRemote(empty.tmp, fixCommit, 3);
  expect(s3.requests.some(r => r.method === "PUT" && r.path === commit)).toBe(false);
  expect((await asus.runRemote(dir, fixCommit)).data).toMatchObject({ action: { status: "restored" }, current: "recoverable" });
  expect(s3.objects.get(commit)).toEqual(json);
  await e14.runRemote(e14.tmp, check);
}, 30000);

test("a directly readable original version supersedes a conflicting latest object, and registered archive repairs are refused", async () => {
  using s3 = await publicationFixture();
  using asus = s3.machine("asus", true);
  const dir = asus.create("version");
  const pkg = asus.ingest(dir, "raw", { "file.txt": original });
  const ids = asus.pin(dir, pkg.pkgId);
  s3.faults.versionId = "original+/v1=";
  await asus.runRemote(dir, ["pkg", "push", ids[0]]);
  s3.versions.set(`${key}?versionId=original+/v1=`, Buffer.from(original));
  s3.faults.versionId = "bad-v2";
  s3.objects.set(key, conflict);
  s3.requests.length = 0;
  const result = await asus.runRemote(dir, ["pkg", "repair", ...ids, "--host", "asus", "--sha256", digest,
    "--from", path.join(pkg.storeDir, "out", "file.txt"), "--authorize"]);
  expect(result.data).toMatchObject({ current: "recoverable", action: { status: "already_verified", proof: { versionId: "original+/v1=" } } });
  expect(s3.requests.every(r => r.method === "GET" && r.identity === "reader")).toBe(true);
  expect(s3.objects.get(key)).toEqual(conflict);
  const photo = `${base}/photos/field.jpg`, text = "photo bytes";
  s3.objects.set(photo, Buffer.from(text));
  const archived = asus.ingest(dir, "photos", { "file.jpg": text });
  const pair = asus.pin(dir, archived.pkgId);
  await asus.runRemote(dir, ["blob", "register", "--backend", "rustfs", "--rel-path", "field.jpg", "--sha256", hash(text)]);
  await asus.runRemote(dir, ["pkg", "push", pair[0]]);
  s3.objects.set(photo, conflict);
  s3.requests.length = 0;
  await asus.runRemote(dir, ["pkg", "repair", ...pair, "--host", "asus", "--sha256", hash(text),
    "--from", path.join(archived.storeDir, "out", "file.jpg"), "--authorize"], 3);
  expect(s3.requests.every(r => r.method === "GET")).toBe(true);
  expect(s3.objects.has(blob(text))).toBe(false);
  expect(s3.objects.get(photo)).toEqual(conflict);
}, 20000);
