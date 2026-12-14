import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startBlobRemoteFixture } from "./fixtures/blob-remote.ts";

const HEX = "8b3ab623e1009d5660b942fd9d1d3457c84c86fb3c1a0d7289d0ee33a6a30875";
const SHA256 = `sha256:${HEX}`;
const BYTES = "managed fixture bytes\n";
const BLOB_PATH = `sha256/8b/3a/${HEX}`;
const RECORD_PATH = `/wpkg-test/wpkg-blobs/locations/sha256/${HEX}.json`;
const TARGET_PATH = `/wpkg-test/wpkg-blobs/${BLOB_PATH}`;
const TARGET = { kind: "store", store: "managed", path: BLOB_PATH };
const LOOKUP_RECORD = { method: "GET", path: RECORD_PATH };
const INSPECTION = [LOOKUP_RECORD, { method: "HEAD", path: TARGET_PATH }];
const UPLOAD = { method: "PUT", path: TARGET_PATH };
const READ_BACK = { method: "GET", path: TARGET_PATH };

function putFile(root: string, relative: string, contents: string) {
  const filename = path.join(root, relative);
  mkdirSync(path.dirname(filename), { recursive: true });
  writeFileSync(filename, contents);
  return filename;
}

function setupMirror(fixture: { dir: string; configPath: string; config: object }, bytes = BYTES) {
  const mirror = path.join(fixture.dir, "legacy");
  const sentinel = putFile(mirror, ".keep", "");
  writeFileSync(fixture.configPath, JSON.stringify({
    ...fixture.config, mirrors: { rustfsRoot: mirror, rustfsKeepPath: sentinel },
  }));
  return putFile(mirror, BLOB_PATH, bytes);
}

function writableFixture() {
  const fixture = startBlobRemoteFixture(async request => {
    const pathname = new URL(request.url).pathname;
    if (request.headers.get("if-none-match") !== "*" || request.headers.has("x-ambient")) {
      return new Response(null, { status: 400 });
    }
    const body = new Uint8Array(await request.arrayBuffer());
    if (fixture.objects.has(pathname)) return new Response(null, { status: 412 });
    fixture.setObject(pathname, body);
    return new Response(null, { headers: { ETag: '"synthetic-test-etag"' } });
  });
  return fixture;
}

test("backfills a missing managed blob from an online legacy mirror without claiming read-back", async () => {
  const fixture = writableFixture();
  try {
    const source = setupMirror(fixture);
    const cached = path.join(fixture.config.defaultRoot, ".wpkg-blobs", BLOB_PATH);
    const result = await fixture.run(["blob", "backfill", HEX, "--size", "22"], {
      RCLONE_DRY_RUN: "true", RCLONE_HEADER_UPLOAD: "X-Ambient: test",
      RCLONE_CONFIG: path.join(fixture.dir, "ambient.conf"),
      RCLONE_S3_ACCESS_KEY_ID: "wrong-access", RCLONE_S3_SECRET_ACCESS_KEY: "wrong-secret",
      AWS_SESSION_TOKEN: "ambient-token",
    });
    expect({ calls: fixture.requests, result: result.envelope }).toMatchObject({
      calls: [...INSPECTION, ...INSPECTION, UPLOAD], result: { ok: true, exitCode: 0 },
    });
    expect(result.envelope).toMatchObject({ ok: true, command: "blob backfill", data: {
      sha256: SHA256, status: "uploaded_unverified", checkedAt: expect.any(String), size: 22, location: TARGET,
      source: { kind: "mirror", mirror: "rustfs", path: BLOB_PATH },
    } });
    expect(result.stdout + result.stderr).not.toMatch(/test-access|test-secret|wrong-secret|ambient-token/);
    expect(fixture.objects.size).toBe(1);
    expect(readFileSync(source, "utf8")).toBe(BYTES);
    expect(existsSync(cached)).toBe(false);

    const verification = await fixture.run(["blob", "verify", SHA256]);
    expect(verification.envelope).toMatchObject({ ok: true, data: { status: "verified", location: TARGET } });
    expect(fixture.requests).toEqual([...INSPECTION, ...INSPECTION, UPLOAD, LOOKUP_RECORD, READ_BACK]);
  } finally {
    await fixture.close();
  }
});

test("uploads the verified snapshot even if the local mirror changes, and does not upload again on retry", async () => {
  const fixture = writableFixture();
  try {
    const source = setupMirror(fixture);
    const replacement = "x".repeat(22);
    let headCount = 0;
    fixture.objects.set(TARGET_PATH, () => {
      if (++headCount === 2) {
        // This runs after the local stream has been verified.
        writeFileSync(source, replacement);
        fixture.objects.delete(TARGET_PATH);
      }
      return new Response(null, { status: 404 });
    });

    const args = ["blob", "backfill", SHA256];
    expect((await fixture.run(args)).envelope).toMatchObject({ ok: true, data: { status: "uploaded_unverified" } });
    expect((await fixture.run(args)).envelope).toMatchObject({
      ok: true, data: { status: "already_verified", sha256: SHA256, location: TARGET, size: 22 },
    });
    expect(readFileSync(source, "utf8")).toBe(replacement);
    expect(fixture.requests).toEqual([...INSPECTION, ...INSPECTION, UPLOAD, ...INSPECTION, READ_BACK]);
  } finally {
    await fixture.close();
  }
});

test.each(["after preview", "during final inspection", "after final inspection"] as const)(
  "never overwrites a same-size conflicting object that arrives %s", async timing => {
    const fixture = writableFixture();
    try {
      setupMirror(fixture);
      const conflicting = "x".repeat(22);
      const calls = [...INSPECTION];
      if (timing === "after preview") {
        expect((await fixture.run(["blob", "preview", SHA256])).envelope).toMatchObject({ data: { action: "backfill" } });
        fixture.setObject(TARGET_PATH, conflicting);
      } else {
        let headCount = 0;
        fixture.objects.set(TARGET_PATH, () => {
          if (++headCount === 1) return new Response(null, { status: 404 });
          fixture.setObject(TARGET_PATH, conflicting);
          return new Response(null, { status: timing === "during final inspection" ? 200 : 404 });
        });
      }
      calls.push(...INSPECTION);
      if (timing === "after final inspection") calls.push(UPLOAD, ...INSPECTION);
      calls.push(READ_BACK);
      const result = await fixture.run(["blob", "backfill", SHA256, "--size", "22"]);
      expect(result.envelope).toMatchObject({
        ok: false, exitCode: 4, error: { code: "BLOB_BACKFILL_CONFLICT", details: {
          status: "conflict", location: TARGET, attempts: [{ status: "corrupt", reason: expect.stringContaining("SHA-256 mismatch") }],
        } },
      });
      expect(fixture.requests).toEqual(calls);
      const stored = fixture.objects.get(TARGET_PATH)!(new Request(`http://localhost${TARGET_PATH}`));
      expect(await (await stored).text()).toBe(conflicting);
    } finally {
      await fixture.close();
    }
  },
);

test.each(["already present", "newly registered"] as const)(
  "does not upload a registered photo when its record is %s and its archive is unreachable", async timing => {
    const fixture = writableFixture();
    try {
      setupMirror(fixture);
      const record = JSON.stringify({ size: 22, locations: [
        { kind: "store", store: "fsp-archive", path: "isolated/photo.jpg" },
      ] });
      let checks = 0;
      fixture.objects.set(RECORD_PATH, () => timing === "newly registered" && ++checks === 1
        ? new Response(null, { status: 404 }) : new Response(record));
      const result = await fixture.run(["blob", "backfill", SHA256]);
      expect(result.envelope).toMatchObject({ ok: true, data: {
        status: "registered", location: TARGET,
        recordLocation: { store: "managed", path: `locations/sha256/${HEX}.json` },
      } });
      expect(fixture.requests).toEqual([
        ...(timing === "newly registered" ? INSPECTION : []), LOOKUP_RECORD,
      ]);
      expect(fixture.objects.size).toBe(1);
    } finally {
      await fixture.close();
    }
  },
);

test.each([
  ["same-length corruption", "x".repeat(22), "22", "SHA-256 mismatch"],
  ["an unexpected size", BYTES, "23", "Size mismatch"],
])("does not upload a local source with %s", async (_description, bytes, size, reason) => {
  const fixture = writableFixture();
  try {
    const source = setupMirror(fixture, bytes);
    const result = await fixture.run(["blob", "backfill", SHA256, "--size", size]);
    expect(result.envelope).toMatchObject({
      ok: false, exitCode: 4, error: { code: "BLOB_BACKFILL_NO_SOURCE", details: {
        location: TARGET, status: "no_verified_source", attempts: expect.arrayContaining([
          { location: { kind: "mirror", mirror: "rustfs", path: BLOB_PATH }, status: "corrupt", reason: expect.stringContaining(reason) },
        ]),
      } },
    });
    expect(fixture.requests).toEqual(INSPECTION);
    expect(fixture.objects.size).toBe(0);
    expect(readFileSync(source, "utf8")).toBe(bytes);
  } finally {
    await fixture.close();
  }
});

test.each(["record", "managed HEAD", "rechecked HEAD", "managed read"] as const)(
  "does not treat denied access to the %s as absence", async denied => {
    const fixture = writableFixture();
    try {
      setupMirror(fixture);
      const calls = denied === "record" ? [LOOKUP_RECORD] : [...INSPECTION];
      const deny = () => new Response("redacted-by-client", { status: 403 });
      if (denied === "rechecked HEAD") {
        let checks = 0;
        fixture.objects.set(TARGET_PATH, () => ++checks === 1 ? new Response(null, { status: 404 }) : deny());
        calls.push(...INSPECTION);
      } else if (denied === "managed read") {
        fixture.objects.set(TARGET_PATH, request => request.method === "HEAD" ? new Response(null) : deny());
        calls.push(READ_BACK);
      } else {
        fixture.objects.set(denied === "record" ? RECORD_PATH : TARGET_PATH, deny);
      }
      const result = await fixture.run(["blob", "backfill", SHA256]);
      expect(result.envelope).toMatchObject({
        ok: false, exitCode: 3, error: { code: "BLOB_BACKFILL_TARGET_UNKNOWN", message: expect.stringContaining("403") },
      });
      expect(result.stdout + result.stderr).not.toContain("redacted-by-client");
      expect(fixture.requests).toEqual(calls);
    } finally {
      await fixture.close();
    }
  },
);

test("does not treat offline RustFS as absent even when the mirror has the right bytes", async () => {
  const fixture = writableFixture();
  try {
    setupMirror(fixture);
    await fixture.disconnect();
    const result = await fixture.run(["blob", "backfill", SHA256]);
    expect(result.envelope).toMatchObject({ ok: false, exitCode: 3, error: {
      code: "BLOB_BACKFILL_TARGET_UNKNOWN", details: {
        status: "target_unknown", sharedRecord: { status: "inaccessible", failure: { status: "unavailable" } },
      },
    } });
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("an empty blob survives a separate denied upload, and retry targets only the failed digest", async () => {
  const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const emptyPath = `sha256/e3/b0/${empty}`;
  const emptyTarget = `/wpkg-test/wpkg-blobs/${emptyPath}`;
  let denied = false;
  const fixture = startBlobRemoteFixture(async request => {
    if (denied) return new Response("<Error><Code>AccessDenied</Code><Message>synthetic-secret</Message></Error>", { status: 403 });
    const pathname = new URL(request.url).pathname;
    fixture.setObject(pathname, new Uint8Array(await request.arrayBuffer()));
    return new Response(null);
  });
  try {
    setupMirror(fixture);
    putFile(path.join(fixture.dir, "legacy"), emptyPath, "");
    const first = await fixture.run(["blob", "backfill", empty, "--size", "0"]);
    expect(first.envelope).toMatchObject({ ok: true, data: { status: "uploaded_unverified", size: 0 } });
    const emptyInspection = [{ method: "GET", path: `/wpkg-test/wpkg-blobs/locations/sha256/${empty}.json` },
      { method: "HEAD", path: emptyTarget }];
    const initialCalls = [...emptyInspection, ...emptyInspection, { method: "PUT", path: emptyTarget }];
    expect(fixture.requests).toEqual(initialCalls);
    denied = true;
    const args = ["blob", "backfill", SHA256];
    const failure = await fixture.run(args);
    expect(failure.envelope).toMatchObject({
      ok: false, exitCode: 4, error: { code: "BLOB_BACKFILL_UPLOAD_FAILED", details: { status: "upload_failed" } },
    });
    expect(failure.stdout + failure.stderr).not.toMatch(/synthetic-secret|test-secret|test-access/);
    const failedCalls = [...initialCalls, ...INSPECTION, ...INSPECTION, UPLOAD, ...INSPECTION];
    expect(fixture.requests).toEqual(failedCalls);
    expect([...fixture.objects.keys()]).toEqual([emptyTarget]);
    denied = false;
    expect((await fixture.run(args)).envelope).toMatchObject({ ok: true, data: { status: "uploaded_unverified" } });
    expect(fixture.requests).toEqual([...failedCalls, ...INSPECTION, ...INSPECTION, UPLOAD]);
  } finally {
    await fixture.close();
  }
});

test("requires rclone with conditional PUT support before trying to upload", async () => {
  const fixture = writableFixture();
  try {
    setupMirror(fixture);
    const result = await fixture.run(["blob", "backfill", SHA256], { PATH: fixture.dir });
    expect(result.envelope).toMatchObject({ ok: false, exitCode: 3, error: {
      code: "BLOB_BACKFILL_RCLONE_UNSUPPORTED", message: expect.stringContaining("rclone v1.72.0 or newer"),
      details: { sha256: SHA256, location: TARGET, status: "rclone_unsupported" },
    } });
    expect(fixture.requests).toEqual(INSPECTION);
  } finally {
    await fixture.close();
  }
});

test("refuses a frozen system temporary directory before creating a backfill snapshot", async () => {
  const fixture = writableFixture();
  try {
    const source = setupMirror(fixture);
    const frozen = path.join(fixture.dir, "frozen");
    putFile(frozen, "workdir-dag.yaml", "format: 4\n");
    putFile(fixture.dir, "guard-temp.mjs", `
      import fs from "node:fs/promises";
      import os from "node:os";
      import path from "node:path";
      if (path.relative(${JSON.stringify(frozen)}, os.tmpdir()) !== "") throw new Error("Temporary root override did not reach backfill");
      fs.mkdtemp = () => { throw new Error("Attempted to create scratch under the frozen temporary root"); };
    `);
    const result = await fixture.run(["blob", "backfill", SHA256], {
      TEMP: frozen, TMP: frozen, TMPDIR: frozen, BUN_OPTIONS: "--preload ./guard-temp.mjs",
    });
    expect(result.envelope).toMatchObject({ ok: false, exitCode: 2, error: { code: "FROZEN_V1_V4_WORKTREE" } });
    expect(fixture.requests).toEqual(INSPECTION);
    expect(readdirSync(frozen)).toEqual(["workdir-dag.yaml"]);
    expect(readFileSync(source, "utf8")).toBe(BYTES);
  } finally {
    await fixture.close();
  }
});
