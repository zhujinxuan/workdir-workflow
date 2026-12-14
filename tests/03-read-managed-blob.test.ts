import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { startBlobRemoteFixture } from "./fixtures/blob-remote.ts";

const HEX = "8b3ab623e1009d5660b942fd9d1d3457c84c86fb3c1a0d7289d0ee33a6a30875";
const SHA256 = `sha256:${HEX}`;
const BYTES = "managed fixture bytes\n";
const SIZE = 22;
const OBJECT_PATH = `/wpkg-test/wpkg-blobs/sha256/8b/3a/${HEX}`;
const RECORD_PATH = `/wpkg-test/wpkg-blobs/locations/sha256/${HEX}.json`;
const LOCATION = { kind: "store", store: "managed", path: `sha256/8b/3a/${HEX}` };

test("reads the exact managed key when no shared record exists and no workdirs are available", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    fixture.setObject(OBJECT_PATH, BYTES);
    const result = await fixture.run(["blob", "read", HEX, "--to", "restored.bin", "--size", String(SIZE)]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.envelope).toMatchObject({
      ok: true, command: "blob read",
      data: { sha256: SHA256, location: LOCATION, status: "verified", checkedAt: expect.any(String), size: SIZE,
        destination: path.join(fixture.dir, "restored.bin"), attempts: [] },
    });
    expect(readFileSync(path.join(fixture.dir, "restored.bin"), "utf8")).toBe(BYTES);
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }, { method: "GET", path: OBJECT_PATH }]);
    expect(readdirSync(fixture.dir).sort()).toEqual(["restored.bin", "wpkg.config.json"]);
  } finally {
    await fixture.close();
  }
});

test("only a delivered read records use, and an unsafe cache path cannot redirect the database", async () => {
  const fixture = startBlobRemoteFixture();
  const root = fixture.config.defaultRoot;
  const cache = path.join(root, ".wpkg-blobs");
  const db = path.join(cache, "policy.sqlite");
  const outside = path.join(fixture.dir, "outside");
  try {
    mkdirSync(root);
    fixture.setObject(OBJECT_PATH, BYTES);
    expect((await fixture.run(["blob", "verify", SHA256])).exitCode).toBe(0);
    expect(existsSync(cache)).toBe(false);
    expect((await fixture.run(["blob", "read", SHA256, "--to", "first.bin", "--size", "1"])).exitCode).toBe(4);
    expect(existsSync(cache)).toBe(false);
    mkdirSync(outside);
    symlinkSync(outside, cache, "junction");
    expect((await fixture.run(["blob", "read", SHA256, "--to", "first.bin"])).exitCode).toBe(0);
    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(path.join(fixture.dir, "first.bin"), "utf8")).toBe(BYTES);
    if (process.platform === "win32") rmdirSync(cache);
    else unlinkSync(cache);
    expect((await fixture.run(["blob", "read", SHA256, "--to", "second.bin"])).exitCode).toBe(0);
    expect(readFileSync(db).subarray(0, 16).toString()).toBe("SQLite format 3\0");
    expect(readdirSync(cache)).toEqual(["policy.sqlite"]);
  } finally {
    await fixture.close();
  }
});

test("explicit verify reads RustFS again without publishing or relying on prior success", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    fixture.setObject(OBJECT_PATH, BYTES);
    const verify = await fixture.run(["blob", "verify", SHA256]);
    expect(verify.exitCode).toBe(0);
    expect(verify.envelope).toMatchObject({
      ok: true, command: "blob verify",
      data: { sha256: SHA256, location: LOCATION, status: "verified", checkedAt: expect.any(String), size: SIZE, attempts: [] },
      advisories: [expect.stringMatching(/read permission.*request.*retrieval.*egress/i)],
    });
    fixture.objects.set(OBJECT_PATH, () => new Response(null, { status: 403 }));
    const refused = await fixture.run(["blob", "verify", SHA256]);
    expect(refused.exitCode).toBe(3);
    expect(refused.envelope).toMatchObject({
      ok: false, command: "blob verify", error: {
        code: "BLOB_NOT_VERIFIED", details: { sha256: SHA256, status: "not_verified", checkedAt: expect.any(String),
          attempts: [{ location: LOCATION, status: "forbidden", reason: expect.stringContaining("403") }],
        },
      },
    });
    expect(fixture.requests).toEqual([
      { method: "GET", path: RECORD_PATH }, { method: "GET", path: OBJECT_PATH },
      { method: "GET", path: RECORD_PATH }, { method: "GET", path: OBJECT_PATH },
    ]);
    expect(readdirSync(fixture.dir)).toEqual(["wpkg.config.json"]);
  } finally {
    await fixture.close();
  }
});

test("signed requests preserve literal key segments and do not inherit ambient session credentials", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const prefix = "wpkg #? %2e%2e";
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config,
      blobRemote: {
        ...fixture.config.blobRemote,
        stores: { managed: { ...fixture.config.blobRemote.stores.managed, prefix } },
      },
    }));
    const exactPath = OBJECT_PATH.replace("/wpkg-blobs/", "/wpkg%20%23%3F%20%252e%252e/");
    fixture.setObject(exactPath, BYTES);
    const result = await fixture.run(["blob", "verify", HEX], {
      AWS_SESSION_TOKEN: "unrelated-aws-token", S3_SESSION_TOKEN: "unrelated-s3-token",
    });
    expect(result.exitCode).toBe(0);
    const exactRecord = RECORD_PATH.replace("/wpkg-blobs/", "/wpkg%20%23%3F%20%252e%252e/");
    expect(fixture.requests).toEqual([{ method: "GET", path: exactRecord }, { method: "GET", path: exactPath }]);
  } finally {
    await fixture.close();
  }
});

test("short queries and invalid byte counts are rejected before opening storage", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const short = await fixture.run(["blob", "read", HEX.slice(0, 12), "--to", "not-written"]);
    expect(short.envelope).toMatchObject({ ok: false, exitCode: 2, error: { code: "INVALID_BLOB_DIGEST" } });
    const badSize = await fixture.run(["blob", "verify", SHA256, "--size", "1e3"]);
    expect(badSize.envelope).toMatchObject({ ok: false, exitCode: 2, error: { code: "INVALID_BLOB_SIZE" } });
    expect(fixture.requests).toEqual([]);
    expect(readdirSync(fixture.dir)).toEqual(["wpkg.config.json"]);
  } finally {
    await fixture.close();
  }
});

test("failed blobs do not affect a separately delivered blob and can be retried by digest", async () => {
  const fixture = startBlobRemoteFixture();
  const other = "652cbe25429713679a00e4015f44dc6df62f8fcf98c7e7c2ce909cb1d2a03919";
  const otherPath = `/wpkg-test/wpkg-blobs/sha256/65/2c/${other}`;
  const otherRecord = `/wpkg-test/wpkg-blobs/locations/sha256/${other}.json`;
  const read = ["blob", "read", other, "--to", "second.bin"];
  try {
    fixture.setObject(OBJECT_PATH, BYTES);
    expect((await fixture.run(["blob", "read", SHA256, "--to", "first.bin"])).exitCode).toBe(0);

    const missing = await fixture.run(read);
    expect(missing.envelope).toMatchObject({
      ok: false, exitCode: 3, error: { code: "BLOB_NOT_VERIFIED", details: {
        sha256: `sha256:${other}`, status: "not_verified", attempts: [{ status: "missing" }],
      } },
    });
    expect(existsSync(path.join(fixture.dir, "second.bin"))).toBe(false);

    fixture.setObject(otherPath, "wrong! fixture bytes\n");
    const corrupt = await fixture.run([...read, "--size", "21"]);
    expect(corrupt.envelope).toMatchObject({
      ok: false, exitCode: 4, error: { details: {
        attempts: [{ status: "corrupt", reason: expect.stringContaining("SHA-256 mismatch") }],
      } },
    });
    expect(existsSync(path.join(fixture.dir, "second.bin"))).toBe(false);

    fixture.setObject(otherPath, "second fixture bytes\n");
    const sizeMismatch = await fixture.run([...read, "--size", "20"]);
    expect(sizeMismatch.envelope).toMatchObject({
      ok: false, exitCode: 4, error: { details: {
        attempts: [{ status: "corrupt", reason: "Size mismatch: expected 20 bytes, read 21" }],
      } },
    });
    expect(existsSync(path.join(fixture.dir, "second.bin"))).toBe(false);
    expect((await fixture.run(read)).exitCode).toBe(0);

    expect(fixture.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET ${RECORD_PATH}`, `GET ${OBJECT_PATH}`,
      `GET ${otherRecord}`, `GET ${otherPath}`, `GET ${otherRecord}`, `GET ${otherPath}`,
      `GET ${otherRecord}`, `GET ${otherPath}`, `GET ${otherRecord}`, `GET ${otherPath}`,
    ]);
    expect(readFileSync(path.join(fixture.dir, "first.bin"), "utf8")).toBe(BYTES);
    expect(readFileSync(path.join(fixture.dir, "second.bin"), "utf8")).toBe("second fixture bytes\n");
    expect(readdirSync(fixture.dir).sort()).toEqual(["first.bin", "second.bin", "wpkg.config.json"]);
  } finally {
    await fixture.close();
  }
});

test("read never overwrites a destination created while it is fetching", async () => {
  const fixture = startBlobRemoteFixture();
  const destination = path.join(fixture.dir, "raced.bin");
  try {
    fixture.objects.set(OBJECT_PATH, () => {
      writeFileSync(destination, "another writer");
      return new Response(BYTES);
    });
    const args = ["blob", "read", HEX, "--to", destination];
    const raced = await fixture.run(args);
    expect(raced.envelope).toMatchObject({ ok: false, exitCode: 3, error: { code: "BLOB_DESTINATION_EXISTS" } });
    const alreadyExists = await fixture.run(args);
    expect(alreadyExists.envelope).toMatchObject({ ok: false, exitCode: 3, error: { code: "BLOB_DESTINATION_EXISTS" } });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }, { method: "GET", path: OBJECT_PATH }]);
    expect(readFileSync(destination, "utf8")).toBe("another writer");
    expect(readdirSync(fixture.dir).sort()).toEqual(["raced.bin", "wpkg.config.json"]);
  } finally {
    await fixture.close();
  }
});

test("offline RustFS is unavailable, not missing or verified", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    await fixture.disconnect();
    const result = await fixture.run(["blob", "verify", SHA256]);
    expect(result.envelope).toMatchObject({
      ok: false, exitCode: 3, error: { code: "BLOB_NOT_VERIFIED", details: {
        sha256: SHA256, status: "not_verified", attempts: [
          { location: { path: `locations/sha256/${HEX}.json` }, status: "unavailable" },
          { location: LOCATION, status: "unavailable" },
        ],
      } },
    });
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("an empty blob verifies and publishes as an empty new file", async () => {
  const fixture = startBlobRemoteFixture();
  const hex = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const objectPath = `/wpkg-test/wpkg-blobs/sha256/e3/b0/${hex}`;
  try {
    fixture.setObject(objectPath, "");
    const result = await fixture.run(["blob", "read", hex, "--to", "empty.bin", "--size", "0"]);
    expect(result.envelope).toMatchObject({ ok: true, data: { status: "verified", size: 0 } });
    expect(readFileSync(path.join(fixture.dir, "empty.bin")).length).toBe(0);
    expect(fixture.requests).toEqual([
      { method: "GET", path: `/wpkg-test/wpkg-blobs/locations/sha256/${hex}.json` }, { method: "GET", path: objectPath },
    ]);
  } finally {
    await fixture.close();
  }
});

test("read refuses HTTP redirects and never fetches the replacement object", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    fixture.objects.set(OBJECT_PATH, () => new Response(null, {
      status: 302, headers: { Location: "/another-object" },
    }));
    fixture.setObject("/another-object", BYTES);
    const result = await fixture.run(["blob", "read", HEX, "--to", "not-written"]);
    expect(result.envelope).toMatchObject({
      ok: false, exitCode: 3, error: { details: { attempts: [{ status: "unavailable" }] } },
    });
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }, { method: "GET", path: OBJECT_PATH }]);
    expect(readdirSync(fixture.dir)).toEqual(["wpkg.config.json"]);
  } finally {
    await fixture.close();
  }
});

test("allows a new file under unrelated manifest.json and spec.yaml files", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const folder = path.join(fixture.dir, "ordinary");
    const out = path.join(folder, "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(folder, "manifest.json"), "{}");
    writeFileSync(path.join(folder, "spec.yaml"), "{}");
    fixture.setObject(OBJECT_PATH, BYTES);
    const destination = path.join(out, "restored");
    expect((await fixture.run(["blob", "read", HEX, "--to", destination])).envelope).toMatchObject({
      ok: true, data: { status: "verified", destination },
    });
    expect(readFileSync(destination, "utf8")).toBe(BYTES);
    expect(fixture.requests).toEqual([{ method: "GET", path: RECORD_PATH }, { method: "GET", path: OBJECT_PATH }]);
  } finally {
    await fixture.close();
  }
});

test("read rejects writes into a sealed Package before fetching", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const { caseDir } = CaseNewResultSchema.parse((await fixture.run(["case", "new", "protected", "--project", "blob"])).envelope.data);
    writeFileSync(path.join(fixture.dir, "source.txt"), "existing Source");
    const { storeDir } = IngestResultSchema.parse((await fixture.run([
      "pkg", "ingest", "protected", "--from", "source.txt", "--case", caseDir, "--local-only",
    ])).envelope.data);
    const out = path.join(storeDir, "out");
    fixture.setObject(OBJECT_PATH, BYTES);
    const result = await fixture.run(["blob", "read", HEX, "--to", path.join(out, "no-new-file")]);
    expect(result.envelope).toMatchObject({ ok: false, exitCode: 3, error: { code: "BLOB_DESTINATION_PROTECTED" } });
    expect(fixture.requests).toEqual([]);
    expect(readdirSync(out)).toEqual(["source.txt"]);
  } finally {
    await fixture.close();
  }
});

test.skipIf(process.platform !== "win32")("read refuses a Windows alternate data stream as an output", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    writeFileSync(path.join(fixture.dir, "existing.bin"), "existing bytes");
    fixture.setObject(OBJECT_PATH, BYTES);
    const result = await fixture.run(["blob", "read", HEX, "--to", "existing.bin:source"]);
    expect(result.envelope).toMatchObject({ ok: false, exitCode: 2, error: { code: "INVALID_BLOB_DESTINATION" } });
    expect(fixture.requests).toEqual([]);
    expect(readFileSync(path.join(fixture.dir, "existing.bin"), "utf8")).toBe("existing bytes");
  } finally {
    await fixture.close();
  }
});
