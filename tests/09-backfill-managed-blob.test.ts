import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BlobStatusResultSchema } from "../src/schemas/blob.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { conditionalBlobLock, startBlobRemoteFixture } from "./fixtures/blob-remote.ts";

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
const LOCK_PATH = `/wpkg-test/wpkg-blobs/locks/sha256/${HEX}`;
const LOCK = { method: "PUT", path: LOCK_PATH };
const UNLOCK = { method: "DELETE", path: LOCK_PATH };
const BACKFILL_WRITE = [...INSPECTION, LOCK, ...INSPECTION, UPLOAD, UNLOCK];
const ARCHIVE_PATH = "/wpkg-test/test-archive/photo.jpg";
const REGISTER_ARGS = ["blob", "register", "--backend", "rustfs", "--rel-path", "photo.jpg", "--sha256", HEX];
const BACKFILL_ARGS = ["blob", "backfill", HEX];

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

function writableFixture(intercept?: (request: Request) => Response | void | Promise<Response | void>, sessionToken?: string) {
  const locks = new Map<string, string>();
  const fixture = startBlobRemoteFixture(async request => {
    const pathname = new URL(request.url).pathname;
    const response = await intercept?.(request);
    if (response !== undefined) return response;
    if (/\/locks\/sha256\/[0-9a-f]{64}$/.test(pathname)) return conditionalBlobLock(locks, request);
    if (request.method !== "PUT" || request.headers.get("if-none-match") !== "*" || request.headers.has("x-ambient")) {
      return new Response(null, { status: 400 });
    }
    const body = new Uint8Array(await request.arrayBuffer());
    if (fixture.objects.has(pathname)) return new Response(null, { status: 412 });
    fixture.setObject(pathname, body);
    return new Response(null, { headers: { ETag: '"synthetic-test-etag"' } });
  }, sessionToken);
  return { ...fixture, locks };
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
      calls: BACKFILL_WRITE, result: { ok: true, exitCode: 0 },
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
    expect(fixture.requests).toEqual([...BACKFILL_WRITE, LOOKUP_RECORD, READ_BACK]);
  } finally {
    await fixture.close();
  }
});

test("concurrent enqueue is offline and detached work returns without waiting on the transfer", async () => {
  const unlocking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = writableFixture(async request => {
    if (request.method === "DELETE" && new URL(request.url).pathname === LOCK_PATH && fixture.objects.has(TARGET_PATH)) {
      unlocking.resolve();
      await release.promise;
    }
  });
  try {
    putFile(fixture.config.defaultRoot, `.wpkg-blobs/${BLOB_PATH}`, BYTES);
    const args = [...BACKFILL_ARGS, "--enqueue", "--size", "22"];
    const results = await Promise.all([fixture.run(args), fixture.run(args)]);
    for (const { envelope } of results) expect(envelope.ok).toBe(true);
    const receiptSchema = z.object({
      received: z.literal(true), state: z.literal("pending"), taskId: z.string().min(1), reused: z.boolean(),
    });
    const receipts = results.map(result => receiptSchema.parse(result.envelope.data));
    const [first, second] = receipts;
    const taskId = first!.taskId;
    expect(second!.taskId).toBe(taskId);
    expect(receipts.map(receipt => receipt.reused).sort()).toEqual([false, true]);
    expect(fixture.requests).toEqual([]);

    // Hold the transfer's lock release open. The launcher must not inherit
    // the worker's pipes or wait for the worker to complete.
    const worker = await fixture.run(["blob", "work", "--background"]);
    expect(worker.envelope).toMatchObject({ ok: true, data: { state: "started" } });
    await unlocking.promise;
    const during = await fixture.run(args);
    expect(during.envelope).toMatchObject({
      ok: true, data: { taskId, state: "uploaded_unverified", reused: true },
    });
    const status = BlobStatusResultSchema.parse((await fixture.run(["blob", "status"])).envelope.data);
    expect(status).toMatchObject({ onlineMirrorCount: null, work: [{
      taskId, sha256: SHA256, kind: "backfill", state: "uploaded_unverified", retryable: true,
      result: { status: "uploaded_unverified", checkedAt: expect.any(String) },
    }] });
    expect((await fixture.run(["blob", "work"])).envelope).toMatchObject({ ok: true, data: { state: "busy" } });
    release.resolve();
    for (;;) {
      const result = await fixture.run(["blob", "work"]);
      expect(result.envelope.ok).toBe(true);
      if (z.object({ state: z.string() }).parse(result.envelope.data).state === "drained") break;
    }
    expect(fixture.requests).toEqual(BACKFILL_WRITE);
  } finally {
    release.resolve();
    await fixture.close();
  }
}, 15_000);

test("a backfill enqueued during prune read-back protects both cache and sealed outputs", async () => {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = writableFixture();
  let pendingPrune: Promise<unknown> | undefined;
  try {
    const mount = path.join(fixture.dir, "mounted");
    const rustfsRoot = path.join(mount, "wpkg-blobs");
    mkdirSync(rustfsRoot, { recursive: true });
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config, mirrors: { rustfsRoot },
      blobRemote: { ...fixture.config.blobRemote, mountBinding: { root: mount, bucket: "wpkg-test" } },
    }));
    const source = putFile(fixture.dir, "source.bin", BYTES);
    const env = { WPKG_MIRROR_SCAN_DIRS: "" };
    const created = await fixture.run(["case", "new", "source", "--project", "test"], env);
    const { caseDir } = CaseNewResultSchema.parse(created.envelope.data);
    const ingested = await fixture.run(["pkg", "ingest", "source", "--from", source, "--case", caseDir, "--local-only"], env);
    const { storeDir } = z.object({ storeDir: z.string() }).parse(ingested.envelope.data);
    const cached = path.join(fixture.config.defaultRoot, ".wpkg-blobs", BLOB_PATH);
    const sealed = path.join(storeDir, "out", "source.bin");
    expect(readFileSync(sealed, "utf8")).toBe(BYTES);
    fixture.objects.set(TARGET_PATH, async request => {
      if (request.method === "HEAD") return new Response(null);
      reading.resolve();
      await release.promise;
      return new Response(BYTES);
    });

    const pruning = fixture.run(["blob", "prune", "--budget", "0B"], env);
    pendingPrune = pruning;
    await Promise.race([reading.promise, pruning.then(result => { throw new Error(`Prune did not reach direct GET: ${result.stdout}`); })]);
    expect((await fixture.run([...BACKFILL_ARGS, "--enqueue", "--size", "22"], env)).envelope)
      .toMatchObject({ ok: true, data: { state: "pending" } });
    expect((await fixture.run(["blob", "prune", "--plan", "--budget", "0B"], env)).envelope)
      .toMatchObject({ ok: true, data: {
        initialBytes: 22, pendingBlobCount: 1, pendingBytes: 22, candidates: [], potentialReadbackBytes: 0,
      } });
    release.resolve();
    expect((await pruning).envelope).toMatchObject({ ok: true, data: {
      status: "partial", evictedBlobs: 0, unlinkedHardlinks: 0, remainingBytes: 22,
      advisories: [expect.stringContaining("backfill")],
    } });
    expect(readFileSync(cached, "utf8")).toBe(BYTES);
    expect(readFileSync(sealed, "utf8")).toBe(BYTES);
    expect((await fixture.run(["blob", "prune", "--budget", "0B"], env)).envelope)
      .toMatchObject({ ok: true, data: { status: "partial", evictedBlobs: 0, unlinkedHardlinks: 0 } });
    expect((await fixture.run(["blob", "work"], env)).envelope)
      .toMatchObject({ ok: true, data: { tasks: [{ state: "verified" }] } });
    expect((await fixture.run(["blob", "prune", "--budget", "0B"], env)).envelope)
      .toMatchObject({ ok: true, data: { status: "pruned", evictedBlobs: 1, unlinkedHardlinks: 1 } });
    expect(fixture.requests).toEqual([{ method: "HEAD", path: TARGET_PATH }, READ_BACK, ...INSPECTION, READ_BACK,
      { method: "HEAD", path: TARGET_PATH }, READ_BACK]);
  } finally {
    release.resolve();
    await pendingPrune;
    await fixture.close();
  }
});

test("a config redirect cannot move an accepted backfill, even while separately authorized work completes", async () => {
  const original = writableFixture();
  const replacement = writableFixture();
  try {
    const cached = putFile(original.config.defaultRoot, `.wpkg-blobs/${BLOB_PATH}`, BYTES);
    const receiptSchema = z.object({ taskId: z.string().uuid() });
    const args = [...BACKFILL_ARGS, "--enqueue"];
    const { taskId } = receiptSchema.parse((await original.run(args)).envelope.data);
    expect((await replacement.run(["blob", "work", "--retry", taskId])).envelope)
      .toMatchObject({ ok: false, error: { code: "BLOB_WORK_NOT_FOUND" } });
    const remote = original.config.blobRemote;
    const input = { ...original.config, blobRemote: { ...remote, managedStore: "same-address", stores: {
      ...remote.stores, "same-address": remote.stores.managed,
    } } };
    writeFileSync(original.configPath, JSON.stringify(input));
    expect((await original.run(args)).envelope).toMatchObject({ ok: true, data: { taskId, reused: true } });

    writeFileSync(original.configPath, JSON.stringify({
      ...input, blobRemote: { ...input.blobRemote, endpoint: replacement.config.blobRemote.endpoint },
    }));
    const other = receiptSchema.parse((await original.run(args)).envelope.data).taskId;
    expect(other).not.toBe(taskId);
    const drained = await original.run(["blob", "work"]);
    expect(drained.envelope).toMatchObject({ ok: true, data: { tasks: [
      { taskId, state: "failed", error: { code: "BLOB_WORK_TARGET_CHANGED" } },
      { taskId: other, state: "uploaded_unverified", result: { sha256: SHA256, size: 22 } },
    ] } });
    expect(original.requests).toEqual([]);
    expect(replacement.requests).toEqual(BACKFILL_WRITE);
    expect(readFileSync(cached, "utf8")).toBe(BYTES);

    writeFileSync(original.configPath, JSON.stringify(original.config));
    expect((await original.run(["blob", "work"])).envelope).toMatchObject({ ok: true, data: { tasks: [] } });
    expect((await original.run(["blob", "work", "--retry", taskId])).envelope)
      .toMatchObject({ ok: true, data: { tasks: [{ taskId, attempts: 2, state: "uploaded_unverified" }] } });
    expect(original.requests).toEqual(BACKFILL_WRITE);
  } finally {
    await original.close();
    await replacement.close();
  }
}, 15_000);

test("upload and read-back failure stay distinct and explicit retry does not resend the bytes", async () => {
  let canRead = false;
  const fixture = writableFixture(request => {
    if (request.method === "DELETE" && new URL(request.url).pathname === LOCK_PATH) {
      fixture.objects.set(TARGET_PATH, request => request.method === "GET" && !canRead
        ? new Response(null, { status: 403 }) : new Response(request.method === "HEAD" ? null : BYTES));
    }
  });
  try {
    putFile(fixture.config.defaultRoot, `.wpkg-blobs/${BLOB_PATH}`, BYTES);
    const { taskId } = z.object({ taskId: z.string().uuid() }).parse((await fixture.run([...BACKFILL_ARGS, "--enqueue"])).envelope.data);
    expect((await fixture.run(["blob", "work"])).envelope).toMatchObject({ ok: true, data: { tasks: [{
      taskId, state: "uploaded_unverified", result: { status: "uploaded_unverified", size: 22, checkedAt: expect.any(String) },
      error: null,
    }] } });
    expect((await fixture.run(["blob", "work"])).envelope).toMatchObject({ ok: true, data: { tasks: [] } });
    expect(fixture.requests).toEqual(BACKFILL_WRITE);
    expect((await fixture.run(["blob", "work", "--retry", taskId])).envelope).toMatchObject({ ok: true, data: { tasks: [{
      taskId, state: "uploaded_unverified", result: { status: "uploaded_unverified", size: 22 },
      error: { code: "BLOB_BACKFILL_READBACK_FAILED", message: expect.stringContaining("403"), checkedAt: expect.any(String) },
    }] } });
    expect((await fixture.run(["blob", "work"])).envelope).toMatchObject({ ok: true, data: { tasks: [] } });
    canRead = true;
    expect((await fixture.run(["blob", "work", "--retry", taskId])).envelope).toMatchObject({ ok: true, data: { tasks: [{
      taskId, state: "verified", result: { size: 22, sha256: SHA256 }, error: null,
    }] } });
    expect(fixture.requests).toEqual([...BACKFILL_WRITE, READ_BACK, READ_BACK]);
  } finally {
    await fixture.close();
  }
});

test("ambiguous lock release preserves a readback-only upload checkpoint across worker restarts", async () => {
  const fixture = writableFixture(request => {
    if (request.method === "DELETE" && new URL(request.url).pathname === LOCK_PATH) {
      return new Response(null, { status: 500 });
    }
  });
  try {
    putFile(fixture.config.defaultRoot, `.wpkg-blobs/${BLOB_PATH}`, BYTES);
    const { taskId } = z.object({ taskId: z.string().uuid() }).parse((await fixture.run([...BACKFILL_ARGS, "--enqueue"])).envelope.data);
    expect((await fixture.run(["blob", "work"])).envelope).toMatchObject({ ok: true, data: { tasks: [{
      taskId, state: "uploaded_unverified", result: { status: "uploaded_unverified", size: 22 },
      error: { code: "BLOB_WRITE_LOCK_RELEASE_FAILED" },
    }] } });
    expect((await fixture.run(["blob", "work"])).envelope).toMatchObject({ ok: true, data: { tasks: [] } });
    expect(fixture.requests).toEqual(BACKFILL_WRITE);
    expect((await fixture.run(["blob", "work", "--retry", taskId])).envelope).toMatchObject({ ok: true, data: { tasks: [{
      taskId, state: "verified", attempts: 2, error: null,
    }] } });
    expect(fixture.locks.has(LOCK_PATH)).toBe(true);
    expect(fixture.requests).toEqual([...BACKFILL_WRITE, READ_BACK]);
  } finally {
    await fixture.close();
  }
});

test("a completed upload receipt never substitutes for fresh prune evidence or pins independently verified bytes", async () => {
  const fixture = writableFixture();
  try {
    const mount = path.join(fixture.dir, "mounted");
    const rustfsRoot = path.join(mount, "wpkg-blobs");
    mkdirSync(rustfsRoot, { recursive: true });
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config, mirrors: { rustfsRoot },
      blobRemote: { ...fixture.config.blobRemote, mountBinding: { root: mount, bucket: "wpkg-test" } },
    }));
    const env = { WPKG_MIRROR_SCAN_DIRS: "" };
    const source = putFile(fixture.dir, "source.bin", BYTES);
    const { caseDir } = CaseNewResultSchema.parse((await fixture.run(["case", "new", "source", "--project", "test"], env)).envelope.data);
    const ingest = await fixture.run(["pkg", "ingest", "source", "--from", source, "--case", caseDir, "--local-only"], env);
    const { storeDir } = z.object({ storeDir: z.string() }).parse(ingest.envelope.data);
    const cached = path.join(fixture.config.defaultRoot, ".wpkg-blobs", BLOB_PATH);
    const sealed = path.join(storeDir, "out", "source.bin");
    expect((await fixture.run([...BACKFILL_ARGS, "--enqueue"], env)).envelope.ok).toBe(true);
    expect((await fixture.run(["blob", "work"], env)).envelope).toMatchObject({ ok: true, data: { tasks: [{
      state: "uploaded_unverified", error: null,
    }] } });
    fixture.setObject(TARGET_PATH, "x".repeat(22));
    const prune = ["blob", "prune", "--budget", "0B"];
    expect((await fixture.run(prune, env)).envelope).toMatchObject({ ok: false, error: { code: "PRUNE_UNMIRRORED_REFUSED" } });
    expect(readFileSync(cached, "utf8")).toBe(BYTES);
    expect(readFileSync(sealed, "utf8")).toBe(BYTES);
    fixture.setObject(TARGET_PATH, BYTES);
    expect((await fixture.run(prune, env)).envelope).toMatchObject({ ok: true, data: { evictedBlobs: 1, unlinkedHardlinks: 1 } });
    expect(existsSync(cached)).toBe(false);
    expect(existsSync(sealed)).toBe(false);
    const readback = [{ method: "HEAD", path: TARGET_PATH }, READ_BACK];
    expect(fixture.requests).toEqual([...BACKFILL_WRITE, ...readback, ...readback]);
  } finally {
    await fixture.close();
  }
});

test("explicit retry only touches the named task and recreates a lost upload only after confirmed absence", async () => {
  const fixture = writableFixture();
  try {
    putFile(fixture.config.defaultRoot, `.wpkg-blobs/${BLOB_PATH}`, BYTES);
    const backfill = [...BACKFILL_ARGS, "--enqueue"];
    const parseReceipt = z.object({ taskId: z.string().uuid() });
    const { taskId } = parseReceipt.parse((await fixture.run(backfill)).envelope.data);
    expect((await fixture.run(["blob", "work"])).envelope).toMatchObject({ ok: true, data: { tasks: [{
      taskId, state: "uploaded_unverified",
    }] } });
    const other = parseReceipt.parse((await fixture.run(["blob", "prefetch", SHA256, "--store", "fsp-archive"])).envelope.data);
    let headStatus = 403;
    fixture.objects.set(TARGET_PATH, request => new Response(null, { status: request.method === "HEAD" ? headStatus : 404 }));
    const retry = ["blob", "work", "--retry", taskId];
    expect((await fixture.run(retry)).envelope).toMatchObject({ ok: true, data: { tasks: [{
      taskId, state: "uploaded_unverified", error: { code: "BLOB_BACKFILL_TARGET_UNKNOWN" },
    }] } });
    expect(fixture.requests).toEqual([...BACKFILL_WRITE, READ_BACK, ...INSPECTION]);
    headStatus = 404;
    fixture.objects.delete(TARGET_PATH);
    expect((await fixture.run(retry)).envelope).toMatchObject({ ok: true, data: { tasks: [{
      taskId, state: "uploaded_unverified", attempts: 3, error: null,
    }] } });
    expect(fixture.requests).toEqual([...BACKFILL_WRITE, READ_BACK, ...INSPECTION, READ_BACK, ...BACKFILL_WRITE]);
    expect(BlobStatusResultSchema.parse((await fixture.run(["blob", "status"])).envelope.data).work).toContainEqual(
      expect.objectContaining({ taskId: other.taskId, state: "pending", attempts: 0 }),
    );
  } finally {
    await fixture.close();
  }
});

test("offline RustFS still accepts local work without claiming a transfer", async () => {
  const fixture = writableFixture();
  try {
    const cached = putFile(fixture.config.defaultRoot, `.wpkg-blobs/${BLOB_PATH}`, BYTES);
    await fixture.disconnect();
    const receipt = await fixture.run([...BACKFILL_ARGS, "--enqueue"]);
    expect(receipt.envelope).toMatchObject({ ok: true, data: { state: "pending", received: true } });
    expect((await fixture.run(["blob", "work"])).envelope).toMatchObject({ ok: true, data: { tasks: [{
      state: "failed", error: { code: "BLOB_BACKFILL_TARGET_UNKNOWN" },
    }] } });
    expect(readFileSync(cached, "utf8")).toBe(BYTES);
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test.each(["before send", "during transfer", "after storage accepted"] as const)(
  "interrupted work %s restarts without another live worker or unsafe lock recovery", async phase => {
    const reached = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    let firstPut = true;
    const fixture = writableFixture(async request => {
      if (!firstPut || phase === "before send" || request.method !== "PUT" || new URL(request.url).pathname !== TARGET_PATH) return;
      firstPut = false;
      const body = new Uint8Array(await request.arrayBuffer());
      if (phase === "after storage accepted") fixture.setObject(TARGET_PATH, body);
      reached.resolve();
      await proceed.promise;
      return phase === "after storage accepted" ? new Response(null, { headers: { ETag: '"accepted"' } }) : new Response(null, { status: 500 });
    });
    let worker: { kill(signal: "SIGKILL"): void; readonly exited: Promise<number> } | undefined;
    try {
      putFile(fixture.config.defaultRoot, `.wpkg-blobs/${BLOB_PATH}`, BYTES);
      if (phase === "before send") {
        fixture.objects.set(RECORD_PATH, async () => {
          fixture.objects.delete(RECORD_PATH);
          reached.resolve();
          await proceed.promise;
          return new Response(null, { status: 404 });
        });
      }
      const args = [...BACKFILL_ARGS, "--enqueue"];
      const receipt = await fixture.run(args);
      const { taskId } = z.object({ taskId: z.string().uuid() }).parse(receipt.envelope.data);
      worker = fixture.spawnCli(["blob", "work"], { TMP: fixture.dir, TEMP: fixture.dir, TMPDIR: fixture.dir });
      await Promise.race([reached.promise, worker.exited.then(code => { throw new Error(`Worker exited before interruption (${code}).`); })]);
      expect((await fixture.run(args)).envelope).toMatchObject({ data: { taskId, state: "running", reused: true } });
      expect((await fixture.run(["blob", "work", "--retry", taskId])).envelope)
        .toMatchObject({ ok: false, error: { code: "BLOB_WORK_BUSY" } });
      worker.kill("SIGKILL");
      await worker.exited;
      worker = undefined;
      proceed.resolve();

      const resumed = await fixture.run(["blob", "work"]);
      if (phase === "during transfer") {
        expect(resumed.envelope).toMatchObject({ ok: true, data: { tasks: [{
          taskId, attempts: 2, state: "failed", error: { code: "BLOB_WRITE_LOCK_BUSY" },
        }] } });
        expect(fixture.objects.has(TARGET_PATH)).toBe(false);
        expect(fixture.locks.has(LOCK_PATH)).toBe(true);
      } else {
        expect(resumed.envelope).toMatchObject({ ok: true, data: { tasks: [{
          taskId, attempts: 2, state: phase === "before send" ? "uploaded_unverified" : "verified",
        }] } });
        expect(fixture.objects.has(TARGET_PATH)).toBe(true);
      }
      expect(fixture.requests.filter(request => request.path === TARGET_PATH && request.method === "PUT")).toEqual([UPLOAD]);
      if (phase !== "before send") expect(fixture.requests).not.toContainEqual(UNLOCK);
    } finally {
      if (worker !== undefined) {
        worker.kill("SIGKILL");
        await worker.exited;
      }
      proceed.resolve();
      await fixture.close();
    }
  },
  15_000,
);

test("ordinary ingest, reuse, and push never use configured RustFS write credentials", async () => {
  const fixture = writableFixture();
  try {
    const mount = path.join(fixture.dir, "mounted");
    const rustfsRoot = path.join(mount, "wpkg-blobs");
    mkdirSync(rustfsRoot, { recursive: true });
    putFile(mount, ".keep", "");
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config, mirrors: { rustfsRoot },
      blobRemote: { ...fixture.config.blobRemote, mountBinding: { root: mount, bucket: "wpkg-test" } },
    }));
    const archive = path.join(fixture.dir, "survey-archive");
    const source = putFile(archive, "photo.jpg", BYTES);
    fixture.setObject(ARCHIVE_PATH, BYTES);
    const record = JSON.stringify({ size: 22, locations: [{ kind: "store", store: "fsp-archive", path: "photo.jpg" }] });
    fixture.setObject(RECORD_PATH, record);
    const env = { WPKG_MIRROR_SCAN_DIRS: "" };
    const created = await fixture.run(["case", "new", "source", "--project", "test"], env);
    expect(created.exitCode).toBe(0);
    const { caseDir } = CaseNewResultSchema.parse(created.envelope.data);
    const ingest = ["pkg", "ingest", "photo", "--from", source, "--case", caseDir];
    expect((await fixture.run(ingest, env)).envelope).toMatchObject({
      ok: true, data: { status: "ingested", mirrorSync: { copiedCount: 0 } },
    });
    expect((await fixture.run(ingest, env)).envelope).toMatchObject({
      ok: true, data: { status: "reused", mirrorSync: { copiedCount: 0 } },
    });
    expect((await fixture.run(["blob", "push", caseDir], env)).envelope).toMatchObject({
      ok: false, exitCode: 3, error: { code: "MIRROR_OFFLINE" },
    });
    expect(fixture.requests).toEqual([]);
    expect(fixture.locks.size).toBe(0);
    expect([...fixture.objects.keys()]).toEqual([ARCHIVE_PATH, RECORD_PATH]);
    expect(readdirSync(rustfsRoot)).toEqual([]);
    expect(readFileSync(source, "utf8")).toBe(BYTES);
  } finally {
    await fixture.close();
  }
});

test("synchronous backfill checks configured authentication before locking and uses it for the conditional upload", async () => {
  const sessionToken = "fixture-session-token";
  const fixture = writableFixture(undefined, sessionToken);
  try {
    const { endpoint, ...remote } = fixture.config.blobRemote;
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config,
      blobRemote: {
        ...remote,
        endpointEnv: "WPKG_TEST_S3_ENDPOINT",
        credentials: { ...remote.credentials, sessionTokenEnv: "WPKG_TEST_S3_TOKEN" },
      },
    }));
    putFile(fixture.config.defaultRoot, `.wpkg-blobs/${BLOB_PATH}`, BYTES);
    const env = {
      WPKG_TEST_S3_ENDPOINT: endpoint, WPKG_TEST_S3_TOKEN: sessionToken,
      AWS_ACCESS_KEY_ID: "ambient-access", AWS_SECRET_ACCESS_KEY: "ambient-secret", AWS_SESSION_TOKEN: "ambient-token",
      RCLONE_S3_ACCESS_KEY_ID: "ambient-rclone-access", RCLONE_S3_SECRET_ACCESS_KEY: "ambient-rclone-secret",
      RCLONE_S3_SESSION_TOKEN: "ambient-rclone-token",
    };

    const denied = await fixture.run(BACKFILL_ARGS, { ...env, WPKG_TEST_S3_SECRET: "wrong-signing-secret" });
    expect(denied.envelope).toMatchObject({
      ok: false, exitCode: 3, error: { code: "BLOB_BACKFILL_TARGET_UNKNOWN", message: expect.stringContaining("403") },
    });
    expect(fixture.requests).toEqual([LOOKUP_RECORD]);
    expect(fixture.locks.size).toBe(0);
    expect(fixture.objects.size).toBe(0);

    const uploaded = await fixture.run(BACKFILL_ARGS, env);
    expect(uploaded.envelope).toMatchObject({ ok: true, data: { status: "uploaded_unverified", location: TARGET } });
    expect(fixture.requests).toEqual([LOOKUP_RECORD, ...BACKFILL_WRITE]);
    expect(fixture.locks.size).toBe(0);
    const stored = fixture.objects.get(TARGET_PATH)!(new Request(endpoint + TARGET_PATH));
    expect(await (await stored).text()).toBe(BYTES);
    expect(denied.stdout + denied.stderr + uploaded.stdout + uploaded.stderr)
      .not.toMatch(/test-secret|wrong-signing-secret|fixture-session-token|ambient-token/);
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
    expect(fixture.requests).toEqual([...BACKFILL_WRITE, ...INSPECTION, READ_BACK]);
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
      if (timing !== "after preview") calls.push(LOCK);
      calls.push(...INSPECTION);
      if (timing === "after final inspection") calls.push(UPLOAD, ...INSPECTION);
      calls.push(READ_BACK);
      if (timing !== "after preview") calls.push(UNLOCK);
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
      expect(fixture.requests).toEqual(timing === "newly registered"
        ? [...INSPECTION, LOCK, LOOKUP_RECORD, UNLOCK] : [LOOKUP_RECORD]);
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
        calls.push(LOCK, ...INSPECTION, UNLOCK);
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
  const fixture = writableFixture(request => denied && request.method === "PUT" && new URL(request.url).pathname === TARGET_PATH
    ? new Response("<Error><Code>AccessDenied</Code><Message>synthetic-secret</Message></Error>", { status: 403 }) : undefined);
  try {
    setupMirror(fixture);
    putFile(path.join(fixture.dir, "legacy"), emptyPath, "");
    const first = await fixture.run(["blob", "backfill", empty, "--size", "0"]);
    expect(first.envelope).toMatchObject({ ok: true, data: { status: "uploaded_unverified", size: 0 } });
    const emptyInspection = [{ method: "GET", path: `/wpkg-test/wpkg-blobs/locations/sha256/${empty}.json` },
      { method: "HEAD", path: emptyTarget }];
    const emptyLock = `/wpkg-test/wpkg-blobs/locks/sha256/${empty}`;
    const initialCalls = [...emptyInspection, { method: "PUT", path: emptyLock }, ...emptyInspection,
      { method: "PUT", path: emptyTarget }, { method: "DELETE", path: emptyLock }];
    expect(fixture.requests).toEqual(initialCalls);
    denied = true;
    const args = ["blob", "backfill", SHA256];
    const failure = await fixture.run(args);
    expect(failure.envelope).toMatchObject({
      ok: false, exitCode: 4, error: { code: "BLOB_BACKFILL_UPLOAD_FAILED", details: { status: "upload_failed" } },
    });
    expect(failure.stdout + failure.stderr).not.toMatch(/synthetic-secret|test-secret|test-access/);
    const failedCalls = [...initialCalls, ...INSPECTION, LOCK, ...INSPECTION, UPLOAD, ...INSPECTION, UNLOCK];
    expect(fixture.requests).toEqual(failedCalls);
    expect([...fixture.objects.keys()]).toEqual([emptyTarget]);
    denied = false;
    expect((await fixture.run(args)).envelope).toMatchObject({ ok: true, data: { status: "uploaded_unverified" } });
    expect(fixture.requests).toEqual([...failedCalls, ...BACKFILL_WRITE]);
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

test.each(["register", "backfill"] as const)("one digest cannot be registered and backfilled while %s holds the lock", async winningCommand => {
  const registrationWins = winningCommand === "register";
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const winningKey = registrationWins ? RECORD_PATH : TARGET_PATH;
  const fixture = writableFixture(async request => {
    if (request.method === "PUT" && new URL(request.url).pathname === winningKey) {
      ready.resolve();
      await resume.promise;
    }
  });
  const winnerArgs = registrationWins ? REGISTER_ARGS : BACKFILL_ARGS;
  const loserArgs = registrationWins ? BACKFILL_ARGS : REGISTER_ARGS;
  const { config } = fixture;
  setupMirror({
    ...fixture, config: { ...config, blobRemote: { ...config.blobRemote, fspBackends: { rustfs: "fsp-archive" } } },
  });
  fixture.setObject(ARCHIVE_PATH, BYTES);
  const winningResult = fixture.run(winnerArgs);
  try {
    await Promise.race([ready.promise, winningResult.then(result => { throw new Error(`Winner never reached its conditional write: ${result.stdout}`); })]);
    expect((await fixture.run(loserArgs)).envelope).toMatchObject({
      ok: false, exitCode: 3, error: { code: "BLOB_WRITE_LOCK_BUSY" },
    });
    resume.resolve();
    expect((await winningResult).envelope).toMatchObject({
      ok: true, data: { status: registrationWins ? "registered" : "uploaded_unverified" },
    });
    expect([...fixture.objects.keys()]).toEqual([ARCHIVE_PATH, winningKey]);
    expect(fixture.requests.filter(call => call.path === LOCK_PATH)).toEqual([LOCK, LOCK, UNLOCK]);
    expect(fixture.locks.size).toBe(0);
    const retry = await fixture.run(loserArgs);
    if (registrationWins) {
      expect(retry.envelope).toMatchObject({ ok: true, data: { status: "registered" } });
    } else {
      expect(retry.envelope).toMatchObject({ ok: false, exitCode: 3, error: { code: "FSP_MANAGED_BLOB_CONFLICT" } });
    }
    expect([...fixture.objects.keys()]).toEqual([ARCHIVE_PATH, winningKey]);
    expect(fixture.locks.size).toBe(0);
  } finally {
    resume.resolve();
    await winningResult;
    await fixture.close();
  }
});

test.each(["stale", "denied"] as const)("a %s write lock acquisition never authorizes backfill or lock deletion", async outcome => {
  const fixture = writableFixture(request => outcome === "denied" && new URL(request.url).pathname === LOCK_PATH
    ? new Response(null, { status: 403 }) : undefined);
  try {
    setupMirror(fixture);
    if (outcome === "stale") fixture.locks.set(LOCK_PATH, '"stale-owner"');
    expect((await fixture.run(BACKFILL_ARGS)).envelope).toMatchObject({
      ok: false, exitCode: 3, error: { code: outcome === "stale" ? "BLOB_WRITE_LOCK_BUSY" : "BLOB_WRITE_LOCK_UNAVAILABLE" },
    });
    expect(fixture.requests).toEqual([...INSPECTION, LOCK]);
    expect(fixture.locks.get(LOCK_PATH)).toBe(outcome === "stale" ? '"stale-owner"' : undefined);
    expect(fixture.objects.size).toBe(0);
  } finally {
    await fixture.close();
  }
});

test("a lock release failure reports the completed write and does not delete the replacement lock", async () => {
  const fixture = writableFixture(request => {
    if (request.method === "DELETE" && new URL(request.url).pathname === LOCK_PATH) {
      fixture.locks.set(LOCK_PATH, '"another-owner"');
    }
  });
  try {
    setupMirror(fixture);
    expect((await fixture.run(BACKFILL_ARGS)).envelope).toMatchObject({
      ok: false, exitCode: 4, error: { code: "BLOB_WRITE_LOCK_RELEASE_FAILED", message: expect.stringContaining("manually"), details: {
        lockLocation: { store: "managed", path: `locks/sha256/${HEX}` },
        writeResult: { status: "uploaded_unverified", location: TARGET },
      } },
    });
    expect(fixture.requests).toEqual([...INSPECTION, LOCK, ...INSPECTION, UPLOAD, UNLOCK]);
    expect(fixture.locks.get(LOCK_PATH)).toBe('"another-owner"');
    expect(fixture.objects.has(TARGET_PATH)).toBe(true);
  } finally {
    await fixture.close();
  }
});
