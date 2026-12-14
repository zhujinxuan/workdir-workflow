import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startBlobRemoteFixture } from "./fixtures/blob-remote.ts";

const HEX = "8b3ab623e1009d5660b942fd9d1d3457c84c86fb3c1a0d7289d0ee33a6a30875";
const SHA256 = `sha256:${HEX}`;
const RECORD_PATH = `/wpkg-test/wpkg-blobs/locations/sha256/${HEX}.json`;
const TARGET_PATH = `/wpkg-test/wpkg-blobs/sha256/8b/3a/${HEX}`;
const TARGET = { kind: "store", store: "managed", path: `sha256/8b/3a/${HEX}` };

test("previews only an explicitly missing managed blob using exact metadata requests", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const result = await fixture.run(["blob", "preview", HEX, "--size", "22"]);
    expect(result.exitCode).toBe(0);
    expect(result.envelope).toMatchObject({
      ok: true, command: "blob preview",
      data: {
        sha256: SHA256, size: 22, checkedAt: expect.any(String), action: "backfill",
        sharedRecord: { status: "absent" },
        target: { location: TARGET, status: "absent" },
        candidates: expect.arrayContaining([expect.objectContaining({ location: TARGET })]),
      },
      advisories: [expect.stringMatching(/metadata.*fees.*(no|does not).*writ/i)],
    });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }, { method: "HEAD", path: TARGET_PATH }]);
    expect(readdirSync(fixture.dir)).toEqual(["wpkg.config.json"]);
  } finally {
    await fixture.close();
  }
});

test("reports a newly present same-length object without reading it or claiming verification", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const args = ["blob", "preview", SHA256, "--size", "22"];
    expect((await fixture.run(args)).envelope).toMatchObject({ data: { action: "backfill" } });
    fixture.setObject(TARGET_PATH, "x".repeat(22));
    const result = await fixture.run(args);
    expect(result.exitCode).toBe(0);
    expect(result.envelope).toMatchObject({
      data: {
        action: "skip", reason: expect.stringContaining("have not been verified"),
        sharedRecord: { status: "absent" }, target: { location: TARGET, status: "present", size: 22 },
      },
    });
    expect(fixture.requests).toEqual([
      { method: "GET", path: RECORD_PATH }, { method: "HEAD", path: TARGET_PATH },
      { method: "GET", path: RECORD_PATH }, { method: "HEAD", path: TARGET_PATH },
    ]);
  } finally {
    await fixture.close();
  }
});

test("lists registered photo locations without checking the unreachable originals or blank managed address", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const locations = [
      { kind: "store", store: "fsp-archive", path: "drone-pano/wt3m/missing.jpg" },
      { kind: "store", store: "fsp-archive", path: "drone-pano/wt3m/offline.jpg" },
    ];
    fixture.setObject(RECORD_PATH, JSON.stringify({ size: 22, locations }));
    const result = await fixture.run(["blob", "preview", SHA256, "--size", "23"]);
    expect(result.exitCode).toBe(0);
    expect(result.envelope).toMatchObject({
      data: {
        action: "skip", reason: expect.stringContaining("registered"),
        sharedRecord: { status: "found", record: { size: 22, locations } },
        target: { location: TARGET, status: "not_checked" },
        candidates: [{ location: locations[0] }, { location: locations[1] }, { location: TARGET }],
      },
    });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }]);
    expect(readdirSync(fixture.dir)).toEqual(["wpkg.config.json"]);
  } finally {
    await fixture.close();
  }
});

test.each([
  ["denied", 403, null, "inaccessible", "forbidden", "403"],
  ["malformed", 200, "{broken JSON", "malformed", "corrupt", "valid UTF-8 JSON"],
  ["untrusted", 200, '{"size":22,"locations":[{"kind":"store","store":"other","path":"https://example.invalid/photo.jpg"}]}', "malformed", "corrupt", "exact relative RustFS store locations"],
] as const)("does not treat a %s shared record as absent", async (_description, httpStatus, body, status, failure, reason) => {
  const fixture = startBlobRemoteFixture();
  try {
    fixture.objects.set(RECORD_PATH, () => new Response(body, { status: httpStatus }));
    const result = await fixture.run(["blob", "preview", SHA256]);
    expect(result.exitCode).toBe(0);
    expect(result.envelope).toMatchObject({
      data: {
        action: "skip",
        sharedRecord: { status, failure: { status: failure, reason: expect.stringContaining(reason) } },
        target: { location: TARGET, status: "not_checked" },
      },
    });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }]);
  } finally {
    await fixture.close();
  }
});

test("a valid record with an unconfigured archive store still prevents backfill", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const location = { kind: "store", store: "other", path: "photo.jpg" };
    fixture.setObject(RECORD_PATH, JSON.stringify({ size: 22, locations: [location] }));
    expect((await fixture.run(["blob", "preview", SHA256])).envelope).toMatchObject({
      ok: true, data: {
        action: "skip", sharedRecord: { status: "found", record: { size: 22, locations: [location] } },
        target: { location: TARGET, status: "not_checked" },
      },
    });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }]);
  } finally {
    await fixture.close();
  }
});

test.each([[403, "forbidden"], [503, "unavailable"]] as const)(
  "does not treat HTTP %i from the managed target as absent", async (status, failure) => {
    const fixture = startBlobRemoteFixture();
    try {
      fixture.objects.set(TARGET_PATH, () => new Response(null, { status }));
      const result = await fixture.run(["blob", "preview", SHA256]);
      expect(result.exitCode).toBe(0);
      expect(result.envelope).toMatchObject({
        data: {
          action: "skip", sharedRecord: { status: "absent" },
          target: { location: TARGET, status: "inaccessible", failure: { status: failure } },
        },
      });
      expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }, { method: "HEAD", path: TARGET_PATH }]);
    } finally {
      await fixture.close();
    }
  },
);

test("a disconnected RustFS leaves registration status unknown and never plans backfill", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    await fixture.disconnect();
    const result = await fixture.run(["blob", "preview", SHA256]);
    expect(result.exitCode).toBe(0);
    expect(result.envelope).toMatchObject({
      data: {
        action: "skip",
        sharedRecord: { status: "inaccessible", failure: { status: "unavailable" } },
        target: { location: TARGET, status: "not_checked" },
      },
    });
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("lists a configured volume candidate without opening the blob or requiring a mounted volume", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const volume = {
      kind: "volume", host: "not-the-registered-host",
      volume: { kind: "windows-volume-guid", id: "2eca078d-5cbc-43d3-aff8-7e8511f60d0e" },
      path: "drone-pano/wt3m/offline.jpg",
    };
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config, blobRemote: { ...fixture.config.blobRemote, locations: { [HEX]: [volume] } },
    }));
    const result = await fixture.run(["blob", "preview", SHA256]);
    expect(result.exitCode).toBe(0);
    expect(result.envelope).toMatchObject({
      data: { action: "backfill", candidates: [{ location: volume }, { location: TARGET }] },
    });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }, { method: "HEAD", path: TARGET_PATH }]);
  } finally {
    await fixture.close();
  }
});

test("lists cache, mirror, host and shared candidates in configured preference order", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const shared = { kind: "store", store: "fsp-archive", path: "drone-pano/wt3m/pano.jpg" };
    const host = { kind: "host", host: "not-the-registered-host", root: "imports", path: "pano.jpg" };
    const mirror = path.join(fixture.dir, "offline-legacy");
    mkdirSync(path.join(fixture.config.defaultRoot, ".wpkg-blobs"), { recursive: true });
    fixture.setObject(RECORD_PATH, JSON.stringify({ size: 22, locations: [shared] }));
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config,
      mirrors: { rustfsRoot: mirror, rustfsKeepPath: path.join(mirror, ".keep") },
      blobRemote: {
        ...fixture.config.blobRemote,
        roots: { imports: path.join(fixture.dir, "offline-imports") },
        locations: { [HEX]: [host] },
        order: ["mirrors", "managed", "shared", "cache", "locations"],
      },
    }));
    const result = await fixture.run(["blob", "preview", SHA256], { WPKG_MIRROR_SCAN_DIRS: "" });
    expect(result.exitCode).toBe(0);
    expect(result.envelope).toMatchObject({
      data: {
        action: "skip", candidates: [
          { location: { kind: "mirror", mirror: "rustfs", path: TARGET.path } },
          { location: TARGET },
          { location: shared },
          { location: { kind: "cache", path: TARGET.path } },
          { location: host },
        ],
      },
    });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }]);
  } finally {
    await fixture.close();
  }
});

test.each([{ args: ["8b3ab623"] }, { args: [SHA256, "--size", "-1"] }])("rejects invalid preview arguments before contacting RustFS: %j", async ({ args }) => {
  const fixture = startBlobRemoteFixture();
  try {
    const result = await fixture.run(["blob", "preview", ...args]);
    expect(result.exitCode).toBe(2);
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});
