import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { packages, publicationFixture, type S3Request } from "./fixtures/publication.ts";

const catalog = `${packages}/asus/index/catalog.jsonl`;
const commits = `${packages}/asus/publications/`;
const prefix = commits.slice("/wpkg-test/".length);
const row = z.object({ hostId: z.string(), pkgId: z.string(), recordId: z.string(), role: z.string(), project: z.string(),
  case: z.string(), sealedAt: z.string(), location: z.string(), inputs: z.array(z.object({ slot: z.string(), hostId: z.string(),
    pkgId: z.string(), recordId: z.string(), path: z.string().optional() })) });
function rows(bytes: Buffer) {
  const jsonl = bytes.toString("utf8");
  expect(jsonl.endsWith("\n")).toBe(true);
  return jsonl.slice(0, -1).split("\n").map(line => row.parse(JSON.parse(line)));
}
const putCatalog = (r: S3Request) => r.path === catalog && r.method === "PUT";

// These are different producer roots with the same stable source identity. Neither holds the other's local index.
test("a missed commit remains directly fetchable; a partial producer reconstructs both originals without listing archives", async () => {
  using s3 = await publicationFixture();
  const first = await (async () => {
    using a = s3.machine("asus", true);
    const dir = a.create("first", "project-one");
    const pkg = a.ingest(dir, "weather", { "风.csv": "original" });
    const ids = a.pin(dir, pkg.pkgId);
    s3.faults.intercept = r => r.prefix === prefix ? 403 : undefined;
    const pushed = await a.runRemote(dir, ["pkg", "push", pkg.pkgId]);
    expect(pushed.data).toMatchObject({ history: "published", catalogs: [{ host: "asus", status: "stale", reason: expect.stringContaining("forbidden") }] });
    expect(s3.objects.has(catalog)).toBe(false);
    return { ids, dirName: pkg.dirName, caseName: path.basename(dir), seal: pkg.manifest.meta.created_at };
  })();
  using cold = s3.machine("e14", false);
  const dest = path.join(cold.tmp, "wind");
  await cold.runRemote(cold.tmp, ["pkg", "fetch", ...first.ids, "--host", "asus", "--path", "风.csv", "--to", dest]);
  expect(fs.readFileSync(dest, "utf8")).toBe("original");
  delete s3.faults.intercept;
  s3.faults.pageSize = 1;
  const orphan = `${packages}/asus/records/ab/ab${"0".repeat(62)}.tar.zst`;
  s3.objects.set(orphan, Buffer.from("not committed"));
  using b = s3.machine("asus", true);
  const dir = b.create("second", "project-two");
  const pkg = b.ingest(dir, "weather", { "风.csv": "original" });
  const ids = b.pin(dir, pkg.pkgId);
  expect(ids[0]).toBe(first.ids[0]);
  expect(ids[1]).not.toBe(first.ids[1]);
  const push = ["pkg", "push", ids[0]];
  const result = await b.runRemote(dir, push);
  expect(result.data).toMatchObject({ catalogs: [{ host: "asus", status: "updated", records: 2 }] });
  const complete = s3.objects.get(catalog)!;
  const all = rows(complete);
  expect(all.map(item => item.recordId).sort()).toEqual([first.ids[1], ids[1]].sort());
  expect(all.find(item => item.recordId === first.ids[1])).toMatchObject({ hostId: "asus", role: "source", pkgId: first.ids[0],
    project: "project-one", case: first.caseName, location: `project-one/${first.caseName}/store/${first.dirName}`, sealedAt: first.seal });
  expect(s3.requests.some(r => r.path === orphan)).toBe(false);
  expect(s3.requests.filter(putCatalog)).toHaveLength(1);
  expect(s3.versions.size).toBe(0);
  s3.requests.length = 0;
  expect((await b.runRemote(dir, push)).data).toMatchObject({ catalogs: [{ status: "unchanged", records: 2 }] });
  expect(s3.requests.filter(putCatalog)).toEqual([]);
  expect(s3.requests.filter(r => r.prefix === prefix)).toHaveLength(2);
  s3.objects.delete(catalog);
  await b.runRemote(dir, push);
  expect(s3.objects.get(catalog)).toEqual(complete);
  expect(s3.objects.get(orphan)?.toString()).toBe("not committed");
}, 30000);

test("one round reconciles cross-host bindings independently and writes at most one snapshot per source", async () => {
  using s3 = await publicationFixture();
  using a = s3.machine("asus", true);
  using e = s3.machine("e14", true);
  const original = a.create("first");
  const input = a.pin(original, a.ingest(original).pkgId);
  const dir = e.create("compute");
  e.run(dir, ["case", "copy", input[0], "--from-case", original]);
  const build = e.pin(dir, e.seal(dir, "summary", input[0], "wind.csv").pkgId);
  const verify = e.pin(dir, e.seal(dir, "audit", build[0], "value.txt", "verify").pkgId);
  fs.writeFileSync(e.audit + ".stop", "");
  const other = catalog.replace("/asus/", "/e14/");
  s3.faults.intercept = r => r.prefix === prefix ? 503 : undefined;
  const round = await e.runRemote(dir, ["pkg", "push"]);
  expect(round.data).toMatchObject({ catalogs: expect.arrayContaining([expect.objectContaining({ host: "asus", status: "stale" }),
    expect.objectContaining({ host: "e14", status: "updated", records: 2 })]) });
  const snapshot = s3.objects.get(other)!;
  expect(rows(snapshot)).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: "build", recordId: build[1], inputs: [{ hostId: "asus", slot: "selected", pkgId: input[0], recordId: input[1], path: "wind.csv" }] }),
    expect.objectContaining({ role: "verify", recordId: verify[1], inputs: [{ hostId: "e14", slot: "selected", pkgId: build[0], recordId: build[1], path: "value.txt" }] }),
  ]));
  expect(s3.requests.filter(r => r.path === other && r.method === "PUT")).toHaveLength(1);
  delete s3.faults.intercept;
  s3.objects.delete(other);
  await e.runRemote(dir, ["pkg", "push", build[0]]);
  expect(s3.objects.get(other)).toEqual(snapshot);
  expect(rows(s3.objects.get(catalog)!)).toMatchObject([{ recordId: input[1], role: "source" }]);
  expect(fs.readFileSync(e.audit, "utf8")).toBe("summary\naudit\n");
}, 30000);

test("a failed candidate consumes no version; lost responses reconcile once and a third success rotates only the oldest catalog", async () => {
  using s3 = await publicationFixture();
  using a = s3.machine("asus", true);
  const dir = a.create("series");
  function next(slug: string) {
    const [pkgId] = a.pin(dir, a.ingest(dir, slug, { "data": slug }).pkgId);
    return ["pkg", "push", pkgId];
  }
  await a.runRemote(dir, next("one"));
  const one = s3.objects.get(catalog)!;
  const commit = [...s3.objects.keys()].find(key => key.startsWith(commits))!;
  const proof = s3.objects.get(commit)!;
  const two = next("two");
  s3.faults.versioning = "Suspended";
  expect((await a.runRemote(dir, two)).data).toMatchObject({ catalogs: [{ status: "stale", reason: expect.stringContaining("retention") }] });
  expect(s3.requests.filter(putCatalog)).toHaveLength(1);
  delete s3.faults.versioning;
  s3.faults.intercept = r => putCatalog(r) ? 501 : undefined;
  expect((await a.runRemote(dir, two)).data).toMatchObject({ catalogs: [{ status: "stale", reason: expect.stringContaining("unsupported") }] });
  expect(s3.objects.get(catalog)).toEqual(one);
  expect(s3.versions.size).toBe(0);
  delete s3.faults.intercept;
  s3.faults.loseResponse = putCatalog;
  s3.requests.length = 0;
  expect((await a.runRemote(dir, two)).data).toMatchObject({ catalogs: [{ status: "updated", records: 2 }] });
  const second = s3.objects.get(catalog)!;
  expect([...s3.versions.values()]).toEqual([one]);
  expect(s3.requests.filter(putCatalog)).toMatchObject([{ ifMatch: expect.any(String), identity: "writer" }]);
  delete s3.faults.loseResponse;
  const three = next("three");
  s3.objects.delete(commit);
  expect((await a.runRemote(dir, three)).data).toMatchObject({ catalogs: [{ status: "stale", reason: expect.stringContaining("missing") }] });
  expect(s3.objects.get(catalog)).toEqual(second);
  expect([...s3.versions.values()]).toEqual([one]);
  s3.objects.set(commit, proof);
  const evidence = [...s3.objects].filter(([k]) => k.includes("/publications/") || k.includes("/records/"));
  await a.runRemote(dir, three);
  expect(rows(s3.objects.get(catalog)!).map(item => item.recordId).sort()).toEqual(evidence.filter(([key]) => key.startsWith(commits))
    .map(([, body]) => JSON.parse(body.toString()).recordId).sort());
  expect([...s3.versions.values()]).toEqual([second]);
  expect(s3.requests.filter(r => r.method === "DELETE" && r.path === catalog)).toMatchObject([{ versionId: expect.any(String), identity: "writer" }]);
  for (const [key, body] of evidence) expect(s3.objects.get(key)).toEqual(body);
  const complete = s3.objects.get(catalog)!;
  // A clean cut at a record boundary is still an incomplete snapshot. Never promote an older version.
  const truncated = complete.subarray(0, complete.indexOf("\n") + 1);
  s3.objects.set(catalog, truncated);
  const stale = await a.runRemote(dir, three);
  expect(stale.data).toMatchObject({ catalogs: [{ status: "stale", reason: expect.stringContaining("corrupt"),
    fallback: { stale: true, records: 2, versionId: expect.any(String) } }] });
  expect(s3.objects.get(catalog)).toEqual(truncated);
  expect([...s3.versions.values()]).toEqual([second]);
}, 30000);

test("two real writers on one ETag cannot install the late subset or consume a version for the losing CAS", async () => {
  using s3 = await publicationFixture();
  using a = s3.machine("asus", true);
  using b = s3.machine("asus", true);
  const dirA = a.create("writer-a"), dirB = b.create("writer-b");
  const first = a.pin(dirA, a.ingest(dirA).pkgId);
  await a.runRemote(dirA, ["pkg", "push", first[0]]);
  const baseline = s3.objects.get(catalog)!;
  const late = a.pin(dirA, a.ingest(dirA, "late", { data: "late" }).pkgId);
  const early = b.pin(dirB, b.ingest(dirB, "early", { data: "early" }).pkgId);
  const paused = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  s3.requests.length = 0;
  s3.faults.pause = async r => {
    if (!putCatalog(r)) return;
    delete s3.faults.pause;
    paused.resolve();
    await release.promise;
  };
  const losing = a.runRemote(dirA, ["pkg", "push", late[0]]);
  try {
    await Promise.race([paused.promise, losing.then(result => { throw new Error(`No competing write: ${JSON.stringify(result.data)}`); })]);
    await b.runRemote(dirB, ["pkg", "push", early[0]]);
  } finally { release.resolve(); }
  expect((await losing).data).toMatchObject({ catalogs: [{ status: "unchanged", records: 3 }] });
  const writes = s3.requests.filter(putCatalog);
  expect(writes).toHaveLength(2);
  expect(writes[0]?.ifMatch).toBeTruthy();
  expect(writes[1]?.ifMatch).toBe(writes[0]!.ifMatch);
  expect(rows(s3.objects.get(catalog)!).map(item => item.recordId).sort()).toEqual([first[1], early[1], late[1]].sort());
  expect([...s3.versions.values()]).toEqual([baseline]);
}, 30000);
