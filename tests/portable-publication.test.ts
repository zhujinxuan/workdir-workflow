import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { base, managed, packages, publicationFixture } from "./fixtures/publication.ts";
import { snapshot } from "./fixtures/portable.ts";

function keys(recordId: string, body: string) {
  const hex = recordId.slice(7);
  const digest = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  const shard = `${hex.slice(0, 2)}/${hex}`;
  return { archive: `${packages}/asus/records/${shard}.tar.zst`, commit: `${packages}/asus/publications/${shard}.json`,
    blob: `${managed}/sha256/${digest.slice(0, 2)}/${digest.slice(2, 4)}/${digest}`, digest };
}

const catalog = `${packages}/asus/index/catalog.jsonl`;
const projectHash = new Bun.CryptoHasher("sha256").update("sample").digest("hex");
const body = "original wind bytes\n";
const file = "观测 站/input.txt";
const files = { [file]: body };

test("a pinned Source is independently readable by exact IDs; only selected outputs leave an empty receiver", async () => {
  using s3 = await publicationFixture();
  using cold = s3.machine("mini-pc", false, ["e14", "asus"]);
  const ids = await (async () => {
    using source = s3.machine("asus", true);
    const dir = source.create("source");
    const pkg = source.ingest(dir, "weather", { ...files, "duplicate.txt": body, "README.md": "# output\n" });
    source.ingest(source.create("other"), "private", { "not-for-publication": "secret unrelated" });
    const ids = source.pin(dir, pkg.pkgId);
    const { archive, commit, blob } = keys(ids[1], body);
    const before = snapshot(pkg.storeDir);
    s3.faults.versionId = "v1";
    const result = await source.runRemote(dir, ["pkg", "push", pkg.pkgId]);
    expect(result.data).toMatchObject({ history: "published", current: "recoverable", recordId: ids[1], hostId: "asus", unchecked: [] });
    expect(snapshot(pkg.storeDir)).toEqual(before);
    expect([...s3.objects.keys()].sort()).toEqual([archive, commit, blob, keys(ids[1], "# output\n").blob, catalog].sort());
    const tar = new Bun.Archive(await Bun.zstdDecompress(s3.objects.get(archive)!));
    const metadata = await tar.files();
    expect([...metadata.keys()].sort()).toEqual(["manifest.json", "recovery.json", "spec.yaml"]);
    expect(await metadata.get("manifest.json")!.text()).toEqual(fs.readFileSync(path.join(pkg.storeDir, "manifest.json"), "utf8"));
    const publication = s3.objects.get(commit)!;
    expect(publication.toString()).not.toMatch(/fixture-|Credential=|Signature=|WPKG_FIXTURE/);
    expect(JSON.parse(publication.toString())).toMatchObject({ pkgId: ids[0], recordId: ids[1], inputs: [],
      archive: { key: archive.slice("/wpkg-test/".length), size: s3.objects.get(archive)!.length, versionId: "v1" },
      blobs: expect.arrayContaining([expect.objectContaining({ sha256: `sha256:${keys(ids[1], body).digest}`, status: "verified", versionId: "v1" })]) });
    expect(s3.requests.filter(r => r.method === "PUT" && r.path === blob)).toHaveLength(1);
    delete s3.faults.versionId;
    s3.requests.length = 0;
    await source.runRemote(dir, ["pkg", "push", pkg.dirName]);
    expect(s3.requests.some(r => r.method === "PUT")).toBe(false);
    expect(s3.requests).toContainEqual({ identity: "reader", method: "GET", path: blob });
    expect(s3.objects.get(commit)).toEqual(publication);
    return ids;
  })();
  const { archive, commit, blob } = keys(ids[1], body);
  const title = `${packages}/titles/${projectHash}/${ids[0].slice(7)}.json`;
  s3.requests.length = 0;
  const info = await cold.runRemote(cold.tmp, ["pkg", "check", ...ids, "--metadata-only", "--host", "asus"]);
  expect(info.data).toMatchObject({ current: "unchecked", history: "published", outputs: expect.arrayContaining([expect.objectContaining({ path: file })]) });
  expect(s3.requests.map(r => r.path).sort()).toEqual([archive, commit, title].sort());
  s3.requests.length = 0;
  const destination = path.join(cold.tmp, "recovered.txt");
  const result = await cold.runRemote(cold.tmp, ["pkg", "fetch", ...ids, "--path", file, "--to", destination]);
  expect(result.data).toMatchObject({ history: "published", current: "unchecked", destination, unchecked: ["README.md"] });
  expect(fs.readFileSync(destination, "utf8")).toBe(body);
  expect(s3.requests.map(r => r.path).sort()).toEqual([commit.replace("/asus/", "/e14/"), commit, archive, blob, title].sort());
  expect((await cold.runRemote(cold.tmp, ["pkg", "check", ...ids])).data).toMatchObject({ current: "recoverable", unchecked: [] });
  expect(s3.requests.every(r => r.method === "GET" && r.identity === "reader")).toBe(true);
  expect(fs.existsSync(cold.root)).toBe(false);
  await cold.runRemote(cold.tmp, ["pkg", "fetch", ...ids, "--path", "README.md", "--to", destination], 3);
  expect(fs.readFileSync(destination, "utf8")).toBe(body);
  const coldDir = cold.create("readonly");
  await cold.runRemote(coldDir, ["pkg", "push", ids[0]], 3);
  expect(s3.requests.every(r => r.method === "GET")).toBe(true);
}, 15000);

test("hot mount cannot prove readback: denial leaves only staged objects; lost commit reply reconciles at the exact key", async () => {
  using s3 = await publicationFixture();
  using source = s3.machine("asus", true);
  using cold = s3.machine("e14", false);
  const dir = source.create("source");
  const pkg = source.ingest(dir, "weather", files);
  const ids = source.pin(dir, pkg.pkgId);
  const { archive, commit, blob } = keys(ids[1], body);
  const mount = path.join(source.tmp, "mount");
  const hot = path.join(mount, blob.slice(base.length));
  fs.mkdirSync(path.dirname(hot), { recursive: true });
  fs.writeFileSync(hot, body);
  const originalMount = snapshot(mount);
  fs.writeFileSync(source.config, JSON.stringify({ defaultRoot: source.root, ...source.options,
    mirrors: { rustfsRoot: path.join(mount, "wpkg-blobs") }, blobRemote: { ...source.options.blobRemote,
      mountBinding: { root: mount, bucket: "wpkg-test", prefix: "isolated" } } }));
  s3.faults.intercept = r => r.method === "GET" && r.path === blob && r.identity === "reader" && s3.objects.has(blob) ? 403 : undefined;
  const denied = await source.runRemote(dir, ["pkg", "push", pkg.pkgId], 3);
  expect(denied.error?.details).toMatchObject({ history: "unpublished", current: "unknown", reason: "forbidden",
    transfers: [{ state: "uploaded_unverified", path: file }] });
  expect(s3.objects.get(blob)?.toString()).toBe(body);
  expect(s3.objects.has(archive)).toBe(true);
  expect(s3.objects.has(commit)).toBe(false);
  const missing = await cold.runRemote(cold.tmp, ["pkg", "check", ...ids], 3);
  expect(missing.error?.details).toMatchObject({ history: "unpublished", reason: "missing" });
  delete s3.faults.intercept;
  s3.faults.loseResponse = r => r.path === commit;
  const committed = await source.runRemote(dir, ["pkg", "push", pkg.pkgId]);
  expect(committed.data).toMatchObject({ history: "published", current: "recoverable", write: "unknown" });
  expect(s3.requests.filter(r => r.method === "PUT" && r.path === commit)).toHaveLength(1);
  expect(s3.requests.filter(r => r.method === "PUT" && r.path === blob)).toHaveLength(1);
  expect(snapshot(mount)).toEqual(originalMount);
  const before = s3.objects.get(commit);
  s3.objects.delete(blob);
  const lost = await cold.runRemote(cold.tmp, ["pkg", "check", ...ids], 3);
  expect(lost.error?.details).toMatchObject({ history: "published", current: "missing", unchecked: [file] });
  await source.runRemote(dir, ["pkg", "push", pkg.pkgId]);
  expect(s3.objects.get(blob)?.toString()).toBe(body);
  expect(s3.objects.get(commit)).toEqual(before);
}, 15000);

test("same-size conflicts are not overwritten; no broken fetch survives; unavailable, denied and corrupt evidence stay distinct", async () => {
  using s3 = await publicationFixture();
  using source = s3.machine("asus", true);
  using cold = s3.machine("mini-pc", false);
  const dir = source.create("source");
  const pkg = source.ingest(dir, "weather", files);
  const ids = source.pin(dir, pkg.pkgId);
  const { blob, commit, archive, digest } = keys(ids[1], body);
  const wrong = Buffer.from("x".repeat(body.length));
  s3.faults.intercept = r => {
    if (r.method === "PUT" && r.path === blob) s3.objects.set(blob, wrong);
    return undefined;
  };
  expect((await source.runRemote(dir, ["pkg", "push", pkg.pkgId], 4)).error?.details).toMatchObject({ current: "corrupt", history: "unpublished" });
  expect(s3.objects.get(blob)).toEqual(wrong);
  expect(s3.objects.has(commit)).toBe(false);
  delete s3.faults.intercept;
  s3.objects.set(blob, Buffer.from(body));
  await source.runRemote(dir, ["pkg", "push", pkg.pkgId]);
  s3.objects.set(blob, wrong);
  s3.requests.length = 0;
  const destination = path.join(cold.tmp, "bad");
  const failed = await cold.runRemote(cold.tmp, ["pkg", "fetch", ...ids, "--path", file, "--to", destination], 4);
  expect(failed.error?.details).toMatchObject({ current: "corrupt", history: "published", expected: { sha256: `sha256:${digest}` } });
  expect(fs.existsSync(destination)).toBe(false);
  await source.runRemote(dir, ["pkg", "push", pkg.pkgId], 4);
  expect(s3.objects.get(blob)).toEqual(wrong);
  const invalid = await cold.runRemote(cold.tmp, ["pkg", "check", `sha256:${digest}`, ids[1]], 4);
  expect(invalid.error?.details).toMatchObject({ history: "unknown", current: "corrupt" });
  s3.objects.set(archive, Buffer.from("broken archive"));
  expect((await cold.runRemote(cold.tmp, ["pkg", "check", ...ids], 4)).error?.details).toMatchObject({ history: "published", current: "corrupt" });
  s3.faults.intercept = r => r.path === commit ? 403 : undefined;
  const denied = await source.runRemote(dir, ["pkg", "push", pkg.pkgId], 3);
  expect(denied.error?.details).toMatchObject({ history: "unknown", reason: "forbidden" });
  expect(s3.requests.every(r => r.method === "GET")).toBe(true);
  s3.disconnect();
  const offline = await cold.runRemote(cold.tmp, ["pkg", "check", ...ids], 3);
  expect(offline.error?.details).toMatchObject({ history: "unknown", reason: "unavailable" });
}, 15000);

test("unconfirmed commit is unknown; retry reconciles and indexes it without rewriting publication evidence", async () => {
  using s3 = await publicationFixture();
  using source = s3.machine("asus", true);
  const dir = source.create("source");
  const pkg = source.ingest(dir, "weather", files);
  const ids = source.pin(dir, pkg.pkgId);
  const { commit, archive } = keys(ids[1], body);
  const push = ["pkg", "push", pkg.pkgId];
  s3.faults.loseResponse = r => r.path === commit;
  s3.faults.intercept = r => r.path === commit && s3.objects.has(commit) ? 503 : undefined;
  const pending = await source.runRemote(dir, push, 3);
  expect(pending.error?.details).toMatchObject({ history: "unknown", current: "unknown", reason: "unavailable", unchecked: ["commit"] });
  expect(s3.objects.has(commit)).toBe(true);
  delete s3.faults.intercept;
  s3.requests.length = 0;
  expect((await source.runRemote(dir, push)).data).toMatchObject({ history: "published", current: "recoverable" });
  const original = JSON.parse(s3.objects.get(commit)!.toString());
  const conflict = Buffer.from(JSON.stringify({ ...original, recordId: ids[0] }));
  s3.objects.set(commit, conflict);
  expect((await source.runRemote(dir, push, 4)).error?.details).toMatchObject({ history: "unknown", current: "corrupt" });
  expect(s3.objects.get(commit)).toEqual(conflict);
  // Even a matching compressed digest cannot substitute a different recovery manifest.
  const tar = await new Bun.Archive(await Bun.zstdDecompress(s3.objects.get(archive)!)).files();
  const recovery = JSON.parse(await tar.get("recovery.json")!.text());
  recovery.origin.project = "substituted";
  const altered = await Bun.zstdCompress(await new Bun.Archive({
    "recovery.json": JSON.stringify(recovery), "manifest.json": tar.get("manifest.json")!, "spec.yaml": tar.get("spec.yaml")!,
  }).bytes());
  s3.objects.set(archive, altered);
  original.archive.sha256 = `sha256:${new Bun.CryptoHasher("sha256").update(altered).digest("hex")}`;
  original.archive.size = altered.length;
  s3.objects.set(commit, Buffer.from(JSON.stringify(original)));
  const broken = await source.runRemote(dir, ["pkg", "check", ...ids, "--metadata-only"], 4);
  expect(broken.error?.details).toMatchObject({ current: "corrupt", unchecked: ["archive", "outputs"] });
  expect(s3.requests.filter(r => r.method !== "GET")).toEqual([{ method: "PUT", path: catalog, identity: "writer" }]);
}, 15000);

test("registered originals remain read-only and independently retrievable without the producer or photo index", async () => {
  using s3 = await publicationFixture();
  using source = s3.machine("asus", true);
  using cold = s3.machine("e14", false);
  const dir = source.create("source");
  const pkg = source.ingest(dir, "weather", files);
  const ids = source.pin(dir, pkg.pkgId);
  const { blob, commit, digest } = keys(ids[1], body);
  const photo = `${base}/photos/flight 1/照片.jpg`;
  s3.objects.set(photo, Buffer.from(body));
  await source.runRemote(dir, ["blob", "register", "--backend", "rustfs", "--rel-path", "flight 1/照片.jpg", "--sha256", digest]);
  s3.objects.delete(photo);
  s3.requests.length = 0;
  const unavailable = await source.runRemote(dir, ["pkg", "push", pkg.pkgId], 3);
  expect(unavailable.error?.details).toMatchObject({ history: "unpublished", reason: "missing" });
  expect(s3.objects.has(commit)).toBe(false);
  s3.objects.set(photo, Buffer.from(body));
  await source.runRemote(dir, ["pkg", "push", pkg.pkgId]);
  expect(s3.objects.has(blob)).toBe(false);
  expect(s3.requests.filter(r => r.path === photo).every(r => r.method === "GET" && r.identity === "reader")).toBe(true);
  s3.requests.length = 0;
  await cold.runRemote(cold.tmp, ["pkg", "fetch", ...ids, "--path", file, "--to", "original.jpg"]);
  expect(fs.readFileSync(path.join(cold.tmp, "original.jpg"), "utf8")).toBe(body);
  expect(s3.requests.some(r => r.path === photo && r.identity === "reader")).toBe(true);
  expect(s3.requests.every(r => r.method === "GET")).toBe(true);
}, 15000);
