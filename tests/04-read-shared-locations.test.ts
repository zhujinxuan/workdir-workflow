import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { startBlobRemoteFixture } from "./fixtures/blob-remote.ts";

const HEX = "8b3ab623e1009d5660b942fd9d1d3457c84c86fb3c1a0d7289d0ee33a6a30875";
const SHA256 = `sha256:${HEX}`;
const BYTES = "managed fixture bytes\n";
const SIZE = 22;
const RECORD_PATH = `/wpkg-test/wpkg-blobs/locations/sha256/${HEX}.json`;
const MANAGED_PATH = `/wpkg-test/wpkg-blobs/sha256/8b/3a/${HEX}`;
const ARCHIVE_PATH = "/wpkg-test/test-archive/drone-pano/wt3m";
const archive = (name: string) => ({ kind: "store", store: "fsp-archive", path: `drone-pano/wt3m/${name}` });
const PHOTO = archive("photo.jpg");

test("read and verify resolve the same exact archive location with only the digest and storage config", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    fixture.setObject(RECORD_PATH, JSON.stringify({ size: SIZE, locations: [PHOTO] }));
    fixture.setObject(`${ARCHIVE_PATH}/photo.jpg`, BYTES);
    const read = await fixture.run(["blob", "read", HEX, "--to", "restored.jpg"]);
    expect(read.exitCode).toBe(0);
    expect(read.envelope).toMatchObject({
      ok: true, data: { sha256: SHA256, status: "verified", size: SIZE, location: PHOTO, attempts: [] },
    });
    expect(readFileSync(path.join(fixture.dir, "restored.jpg"), "utf8")).toBe(BYTES);

    const verify = await fixture.run(["blob", "verify", SHA256, "--size", String(SIZE)]);
    expect(verify.exitCode).toBe(0);
    expect(verify.envelope).toMatchObject({
      ok: true, data: { sha256: SHA256, status: "verified", size: SIZE, location: PHOTO, attempts: [] },
    });
    expect(readdirSync(fixture.dir).sort()).toEqual(["restored.jpg", "wpkg.config.json"]);
    expect(fixture.requests).toEqual([
      { method: "GET", path: RECORD_PATH }, { method: "GET", path: `${ARCHIVE_PATH}/photo.jpg` },
      { method: "GET", path: RECORD_PATH }, { method: "GET", path: `${ARCHIVE_PATH}/photo.jpg` },
    ]);
  } finally {
    await fixture.close();
  }
});

test.each([
  ["missing", 404, "HTTP 404"],
  ["forbidden", 403, "HTTP 403"],
  ["unavailable", 302, "Could not reach RustFS"],
  ["unavailable", 503, "HTTP 503"],
  ["corrupt", 200, "SHA-256 mismatch"],
] as const)("shared candidates retain %s and stop after the next matching object", async (status, httpStatus, reason) => {
  const fixture = startBlobRemoteFixture();
  const first = archive("first.jpg");
  const second = archive("第二 #? %2e%2e.jpg");
  const third = archive("third.jpg");
  const firstPath = `${ARCHIVE_PATH}/first.jpg`;
  const secondPath = `${ARCHIVE_PATH}/%E7%AC%AC%E4%BA%8C%20%23%3F%20%252e%252e.jpg`;
  try {
    fixture.setObject(RECORD_PATH, JSON.stringify({ size: SIZE, locations: [first, second, third] }));
    fixture.objects.set(firstPath, () => new Response(httpStatus === 200 ? "altered fixture bytes\n" : null, {
      status: httpStatus,
      headers: httpStatus === 302 ? { Location: "/outside-configured-root/photo.jpg" } : {},
    }));
    fixture.setObject(secondPath, BYTES);
    fixture.setObject(`${ARCHIVE_PATH}/third.jpg`, BYTES);
    fixture.setObject(MANAGED_PATH, BYTES);
    const result = await fixture.run(["blob", "read", HEX, "--to", "restored.jpg"]);
    expect(result.envelope).toMatchObject({
      ok: true, data: { location: second, size: SIZE, attempts: [{ location: first, status, reason: expect.stringContaining(reason) }] },
    });
    expect(readFileSync(path.join(fixture.dir, "restored.jpg"), "utf8")).toBe(BYTES);
    expect(fixture.requests).toEqual([
      { method: "GET", path: RECORD_PATH }, { method: "GET", path: firstPath }, { method: "GET", path: secondPath },
    ]);
  } finally {
    await fixture.close();
  }
});

test.each(["before", "after"] as const)("an unconfigured store %s a verified candidate cannot stop resolution", async order => {
  const fixture = startBlobRemoteFixture();
  try {
    const unroutable = { ...PHOTO, store: "constructor" };
    const locations = order === "before" ? [unroutable, PHOTO] : [PHOTO, unroutable];
    fixture.setObject(RECORD_PATH, JSON.stringify({ size: SIZE, locations }));
    fixture.setObject(`${ARCHIVE_PATH}/photo.jpg`, BYTES);
    const result = await fixture.run(["blob", "verify", HEX]);
    expect(result.envelope).toMatchObject({
      ok: true, data: { status: "verified", location: PHOTO, attempts: order === "before" ? [
        { location: unroutable, status: "invalid_location", reason: expect.stringContaining("configured RustFS store") },
      ] : [] },
    });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }, { method: "GET", path: `${ARCHIVE_PATH}/photo.jpg` }]);
  } finally {
    await fixture.close();
  }
});

test.each([
  ["a host location", { kind: "host", host: "old-host", root: "old-disk", path: "photo.jpg" }],
  ["a volume location", { kind: "volume", host: "old-host", volume: { kind: "linux-fs-uuid", id: "test" }, path: "photo.jpg" }],
  ["an arbitrary network address", { ...PHOTO, path: "http://127.0.0.1:1/photo.jpg" }],
  ["a URL without slashes", { ...PHOTO, path: "https:127.0.0.1/photo.jpg" }],
  ["a store that is a URL", { ...PHOTO, store: "http://127.0.0.1:1" }],
  ["an absolute path", { ...PHOTO, path: "/photo.jpg" }],
  ["an absolute Windows path", { ...PHOTO, path: "C:/photo.jpg" }],
  ["a Windows network path", { ...PHOTO, path: "\\\\server\\photos\\photo.jpg" }],
  ["a traversal segment", { ...PHOTO, path: "drone-pano/../../photo.jpg" }],
  ["an out-of-schema direct URL", { ...PHOTO, url: "http://127.0.0.1:1/photo.jpg" }],
  ["a path without a Unicode scalar representation", { ...PHOTO, path: "bad\uD800.jpg" }],
] as const)("untrusted shared records cannot nominate %s", async (_, location) => {
  const fixture = startBlobRemoteFixture();
  try {
    fixture.setObject(RECORD_PATH, JSON.stringify({ size: SIZE, locations: [PHOTO, location] }));
    fixture.setObject(`${ARCHIVE_PATH}/photo.jpg`, BYTES);
    const result = await fixture.run(["blob", "verify", HEX]);
    expect(result.envelope).toMatchObject({
      ok: false, exitCode: 4, error: { code: "BLOB_NOT_VERIFIED", details: { attempts: [
        { status: "corrupt", location: { store: "managed", path: `locations/sha256/${HEX}.json` } },
        { status: "missing" },
      ] } },
    });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }, { method: "GET", path: MANAGED_PATH }]);
  } finally {
    await fixture.close();
  }
});

test("record absence, inaccessibility, and malformed content have different fallback diagnostics", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    fixture.setObject(MANAGED_PATH, BYTES);
    const args = ["blob", "verify", HEX];
    expect((await fixture.run(args)).envelope).toMatchObject({ ok: true, data: { attempts: [] } });

    fixture.objects.set(RECORD_PATH, () => new Response(null, { status: 403 }));
    expect((await fixture.run(args)).envelope).toMatchObject({
      ok: true, data: { attempts: [{ status: "forbidden", reason: expect.stringContaining("HTTP 403") }] },
    });

    fixture.setObject(RECORD_PATH, "{");
    expect((await fixture.run(args)).envelope).toMatchObject({
      ok: true, data: { attempts: [{ status: "corrupt", reason: expect.stringContaining("JSON") }] },
    });
    expect(fixture.requests).toEqual([
      { method: "GET", path: RECORD_PATH }, { method: "GET", path: MANAGED_PATH },
      { method: "GET", path: RECORD_PATH }, { method: "GET", path: MANAGED_PATH },
      { method: "GET", path: RECORD_PATH }, { method: "GET", path: MANAGED_PATH },
    ]);
  } finally {
    await fixture.close();
  }
});

test.each([
  { size: -1, locations: [PHOTO] },
  { size: 9_007_199_254_740_992, locations: [PHOTO] },
  { size: SIZE, locations: [] },
  { size: SIZE, locations: [PHOTO], sha256: SHA256 },
])("malformed record metadata cannot verify bytes: %j", async record => {
  const fixture = startBlobRemoteFixture();
  try {
    fixture.setObject(RECORD_PATH, JSON.stringify(record));
    fixture.setObject(`${ARCHIVE_PATH}/photo.jpg`, BYTES);
    const result = await fixture.run(["blob", "verify", HEX]);
    expect(result.envelope).toMatchObject({
      ok: false, exitCode: 4, error: { details: { attempts: [{ status: "corrupt" }, { status: "missing" }] } },
    });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }, { method: "GET", path: MANAGED_PATH }]);
  } finally {
    await fixture.close();
  }
});

test("checks both the caller's expected size and the shared record size without publishing", async () => {
  const fixture = startBlobRemoteFixture();
  const args = ["blob", "read", SHA256, "--to", "not-published.jpg"];
  try {
    fixture.setObject(RECORD_PATH, JSON.stringify({ size: SIZE, locations: [PHOTO] }));
    fixture.setObject(`${ARCHIVE_PATH}/photo.jpg`, BYTES);
    expect((await fixture.run([...args, "--size", String(SIZE + 1)])).envelope).toMatchObject({
      ok: false, exitCode: 4, error: { details: { attempts: [
        { location: PHOTO, status: "corrupt", reason: "Size mismatch: expected 23 bytes, read 22" },
        { status: "missing" },
      ] } },
    });

    fixture.setObject(RECORD_PATH, JSON.stringify({ size: SIZE + 1, locations: [PHOTO] }));
    expect((await fixture.run([...args, "--size", String(SIZE)])).envelope).toMatchObject({
      ok: false, exitCode: 4, error: { details: { attempts: [
        { location: PHOTO, status: "corrupt", reason: "Shared location record size mismatch: expected 23 bytes, read 22" },
        { status: "missing" },
      ] } },
    });
    expect(existsSync(path.join(fixture.dir, "not-published.jpg"))).toBe(false);
  } finally {
    await fixture.close();
  }
});

test("missing or replaced archive bytes fail individually without touching another verified blob", async () => {
  const fixture = startBlobRemoteFixture();
  const other = "652cbe25429713679a00e4015f44dc6df62f8fcf98c7e7c2ce909cb1d2a03919";
  const otherRecord = `/wpkg-test/wpkg-blobs/locations/sha256/${other}.json`;
  const otherArchive = `${ARCHIVE_PATH}/other.jpg`;
  try {
    fixture.setObject(otherRecord, JSON.stringify({ size: 21, locations: [archive("other.jpg")] }));
    fixture.setObject(otherArchive, "second fixture bytes\n");
    const good = await fixture.run(["blob", "read", other, "--to", "other.jpg"]);
    expect(good.exitCode).toBe(0);

    fixture.setObject(RECORD_PATH, JSON.stringify({ size: SIZE, locations: [PHOTO] }));
    const args = ["blob", "read", HEX, "--to", "not-published.jpg"];
    expect((await fixture.run(args)).envelope).toMatchObject({
      ok: false, exitCode: 3, error: { details: { attempts: [{ location: PHOTO, status: "missing" }, { status: "missing" }] } },
    });
    fixture.setObject(`${ARCHIVE_PATH}/photo.jpg`, "altered fixture bytes\n");
    expect((await fixture.run(args)).envelope).toMatchObject({
      ok: false, exitCode: 4, error: { details: { attempts: [
        { location: PHOTO, status: "corrupt", reason: expect.stringContaining("SHA-256 mismatch") },
        { status: "missing" },
      ] } },
    });
    expect(readFileSync(path.join(fixture.dir, "other.jpg"), "utf8")).toBe("second fixture bytes\n");
    expect(readdirSync(fixture.dir).sort()).toEqual(["other.jpg", "wpkg.config.json"]);
    expect(fixture.requests).toEqual([
      { method: "GET", path: otherRecord }, { method: "GET", path: otherArchive },
      { method: "GET", path: RECORD_PATH }, { method: "GET", path: `${ARCHIVE_PATH}/photo.jpg` }, { method: "GET", path: MANAGED_PATH },
      { method: "GET", path: RECORD_PATH }, { method: "GET", path: `${ARCHIVE_PATH}/photo.jpg` }, { method: "GET", path: MANAGED_PATH },
    ]);
  } finally {
    await fixture.close();
  }
});
