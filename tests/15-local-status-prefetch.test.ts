import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BlobStatusResultSchema } from "../src/schemas/blob.ts";
import { startBlobRemoteFixture } from "./fixtures/blob-remote.ts";

const HEX = "8b3ab623e1009d5660b942fd9d1d3457c84c86fb3c1a0d7289d0ee33a6a30875";
const DIGEST = `sha256:${HEX}`;
const BLOB_KEY = `sha256/8b/3a/${HEX}`;
const BYTES = "managed fixture bytes\n";
const PREFETCH = ["blob", "prefetch", DIGEST];
const MANAGED_PATH = `/wpkg-test/wpkg-blobs/${BLOB_KEY}`;
const RECORD_PATH = `/wpkg-test/wpkg-blobs/locations/sha256/${HEX}.json`;
const STATUS = ["blob", "status"];
const WORK = ["blob", "work"];
const ReceiptSchema = z.object({ received: z.literal(true), taskId: z.string().uuid(), state: z.string(), reused: z.boolean() });

function cachePath(root: string) {
  return path.join(root, ".wpkg-blobs", BLOB_KEY);
}

test.each([
  ["an unknown job kind", "UPDATE blob_work SET kind = 'unknown'"],
  ["an unexpected transfer payload", `UPDATE blob_work SET payload = '{"unexpected":true}'`],
] as const)("the worker refuses %s in durable local state without remote access", async (_kind, corrupt) => {
  const f = startBlobRemoteFixture();
  try {
    fs.mkdirSync(f.config.defaultRoot);
    expect((await f.run(PREFETCH)).envelope.ok).toBe(true);
    const db = new Database(path.join(f.config.defaultRoot, ".wpkg-blobs", "policy.sqlite"));
    try {
      db.exec(corrupt);
    } finally {
      db.close();
    }
    const result = await f.run(WORK);
    expect(result.envelope).toMatchObject({ ok: false, exitCode: 4, error: { code: "INVALID_BLOB_WORK" } });
    expect(fs.existsSync(cachePath(f.config.defaultRoot))).toBe(false);
    expect(f.requests).toEqual([]);
  } finally {
    await f.close();
  }
});

test("status and prefetch receipts neither contact RustFS nor probe any configured mount", async () => {
  const f = startBlobRemoteFixture();
  try {
    const mounted = path.join(f.dir, "would-block-mounted");
    const keep = path.join(mounted, ".keep");
    const probeLog = path.join(f.dir, "probe-log");
    const preload = path.join(f.dir, "audit.ts");
    fs.writeFileSync(preload, `import fs from "node:fs";
      const mount = ${JSON.stringify(mounted)};
      const log = ${JSON.stringify(probeLog)};
      for (const api of [fs, fs.promises]) {
        for (const name of Object.keys(api).filter(name => /^(?:stat|lstat|exists|read|open|access|opendir|realpath)/i.test(name))) {
          const original = api[name];
          if (typeof original !== "function") continue;
          function guarded(query, ...args) {
            if (typeof query === "string" && query.startsWith(mount)) {
              fs.appendFileSync(log, name + " " + query + "\\n");
              throw new Error("Unexpected mounted probe: " + query);
            }
            return original.call(this, query, ...args);
          }
          Object.assign(guarded, original);
          if (typeof original.native === "function") guarded.native = (...args) => {
            if (typeof args[0] === "string" && args[0].startsWith(mount)) {
              fs.appendFileSync(log, name + ".native " + args[0] + "\\n");
              throw new Error("Unexpected mounted probe: " + args[0]);
            }
            return original.native(...args);
          };
          api[name] = guarded;
        }
      }
    `);
    fs.writeFileSync(f.configPath, JSON.stringify({ ...f.config,
      mirrors: { rustfsRoot: mounted, rustfsKeepPath: keep },
      blobRemote: { ...f.config.blobRemote, mountBinding: { root: mounted, bucket: "wpkg-test", prefix: "wpkg-blobs" } },
    }));
    // No credentials are required to capture a locally configured target.
    const env = { WPKG_TEST_S3_ACCESS: undefined, WPKG_TEST_S3_SECRET: undefined };
    const empty = await f.run(STATUS, env, preload);
    expect(empty.envelope.ok).toBe(true);
    expect(fs.existsSync(probeLog)).toBe(false);
    expect(fs.existsSync(f.config.defaultRoot)).toBe(false);
    expect(empty.envelope.data).toMatchObject({
      localBlobCount: 0, localBytes: 0, onlineMirrorCount: null, unsyncedBlobCount: null,
      mirrors: [{ kind: "rustfs", online: null }], work: [], observedAt: expect.any(String),
    });

    fs.mkdirSync(f.config.defaultRoot);
    const before = await f.run(STATUS, env, preload);
    expect(before.envelope.ok).toBe(true);
    expect(fs.readdirSync(f.config.defaultRoot)).toEqual([]);
    const first = ReceiptSchema.parse((await f.run([...PREFETCH, "--size", "22"], env, preload)).envelope.data);
    const second = ReceiptSchema.parse((await f.run(PREFETCH, env, preload)).envelope.data);
    expect(first).toMatchObject({ state: "pending", reused: false });
    expect(second).toMatchObject({ taskId: first.taskId, state: "pending", reused: true });
    const status = BlobStatusResultSchema.parse((await f.run(STATUS, {}, preload)).envelope.data);
    expect(status.work).toMatchObject([{
      taskId: first.taskId, kind: "prefetch", sha256: DIGEST, size: 22,
      target: { origin: f.config.blobRemote.endpoint, bucket: "wpkg-test", prefix: "wpkg-blobs" },
      state: "pending", attempts: 0, retryable: false, queuedAt: expect.any(String), updatedAt: expect.any(String),
      error: null, result: null,
    }]);
    expect(fs.existsSync(cachePath(f.config.defaultRoot))).toBe(false);
    expect(fs.existsSync(probeLog)).toBe(false);
    expect(f.requests).toEqual([]);
  } finally {
    await f.close();
  }
});

test("the worker only publishes a fully verified snapshot from the selected target", async () => {
  const f = startBlobRemoteFixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const targetPath = `/wpkg-test/test-archive/${BLOB_KEY}`;
  try {
    fs.mkdirSync(f.config.defaultRoot);
    f.objects.set(targetPath, () => new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(BYTES.slice(0, 8)));
        started.resolve();
        await release.promise;
        controller.enqueue(new TextEncoder().encode(BYTES.slice(8)));
        controller.close();
      },
    })));
    const { taskId } = ReceiptSchema.parse((await f.run([...PREFETCH, "--store", "fsp-archive", "--size", "22"])).envelope.data);
    const running = f.run(WORK);
    try {
      await Promise.race([started.promise, running.then(result => { throw new Error(`Worker exited before reading: ${result.stdout}`); })]);
      const status = BlobStatusResultSchema.parse((await f.run(STATUS)).envelope.data);
      expect(status.work).toMatchObject([{ taskId, state: "running", attempts: 1 }]);
      expect(status.localBlobCount).toBe(0);
      expect(fs.existsSync(cachePath(f.config.defaultRoot))).toBe(false);
      expect(f.requests).toEqual([{ method: "GET", path: targetPath }]);
    } finally {
      release.resolve();
      await running;
    }
    const status = BlobStatusResultSchema.parse((await f.run(STATUS)).envelope.data);
    expect(status).toMatchObject({
      localBlobCount: 1, localBytes: 22, onlineMirrorCount: null,
      work: [{
        taskId, state: "verified", retryable: false, error: null,
        target: { origin: f.config.blobRemote.endpoint, bucket: "wpkg-test", prefix: "test-archive" },
        result: {
          status: "verified", size: 22, checkedAt: expect.any(String),
          location: { kind: "store", store: "fsp-archive", path: BLOB_KEY }, alreadyExisted: false,
        },
      }],
    });
    expect(fs.readFileSync(cachePath(f.config.defaultRoot), "utf8")).toBe(BYTES);
    const plan = ["blob", "prune", "--plan"];
    expect((await f.run(plan)).envelope).toMatchObject({ ok: true, data: {
      candidates: [{ sha256: DIGEST, usesInLast30Days: 0, lastUsedSource: "mtime" }],
    } });
    expect(f.requests).toEqual([{ method: "GET", path: targetPath }]);
    f.disconnect();
    const destination = path.join(f.dir, "immediate-output");
    expect((await f.run(["blob", "read", DIGEST, "--to", destination])).envelope).toMatchObject({
      ok: true, data: { status: "verified", location: { kind: "cache" } },
    });
    expect(fs.readFileSync(destination, "utf8")).toBe(BYTES);
    expect((await f.run(plan)).envelope).toMatchObject({ ok: true, data: {
      candidates: [{ sha256: DIGEST, usesInLast30Days: 1, lastUsedSource: "usage" }],
    } });
    expect((await f.run(["blob", "verify", DIGEST])).envelope.ok).toBe(false);
  } finally {
    await f.close();
  }
});

test.each([22, 21])("prefetch follows exact registered paths in the selected namespace (record size %d)", async size => {
  const f = startBlobRemoteFixture();
  const remote = f.config.blobRemote;
  const targetPath = `/wpkg-test/test-archive/${BLOB_KEY}`;
  const archiveLocation = { kind: "store", store: "archive-alias", path: "survey/第二 #? %2e%2e.jpg" };
  const badLocation = { kind: "store", store: "fsp-archive", path: "survey/corrupt.jpg" };
  const unrelatedLocation = { kind: "store", store: "managed", path: "survey/wrong-store.jpg" };
  const badPath = "/wpkg-test/test-archive/survey/corrupt.jpg";
  const photoPath = "/wpkg-test/test-archive/survey/%E7%AC%AC%E4%BA%8C%20%23%3F%20%252e%252e.jpg";
  try {
    fs.mkdirSync(f.config.defaultRoot);
    fs.writeFileSync(f.configPath, JSON.stringify({
      ...f.config, blobRemote: { ...remote, stores: {
        ...remote.stores, "archive-alias": remote.stores["fsp-archive"],
      } },
    }));
    f.setObject(RECORD_PATH, JSON.stringify({ size, locations: [unrelatedLocation, badLocation, archiveLocation] }));
    f.setObject("/wpkg-test/wpkg-blobs/survey/wrong-store.jpg", BYTES);
    f.setObject(badPath, "x".repeat(22));
    f.setObject(photoPath, BYTES);
    const { taskId } = ReceiptSchema.parse((await f.run([...PREFETCH, "--store", "fsp-archive"])).envelope.data);
    expect(f.requests).toEqual([]);
    const work = await f.run(WORK);
    if (size === 22) {
      expect(work.envelope).toMatchObject({ ok: true, data: { tasks: [{
        taskId, state: "verified", result: {
          size, location: archiveLocation,
          attempts: [
            { location: { kind: "store", store: "fsp-archive", path: BLOB_KEY }, status: "missing" },
            { location: badLocation, status: "corrupt", reason: expect.stringContaining("SHA-256 mismatch") },
          ],
        },
      }] } });
      expect(fs.readFileSync(cachePath(f.config.defaultRoot), "utf8")).toBe(BYTES);
    } else {
      expect(work.envelope).toMatchObject({ ok: true, data: { tasks: [{
        taskId, state: "failed", error: {
          code: "BLOB_NOT_VERIFIED", message: expect.stringContaining("Shared location record size mismatch"),
        },
      }] } });
      expect(fs.existsSync(cachePath(f.config.defaultRoot))).toBe(false);
    }
    expect(f.requests).toEqual([targetPath, RECORD_PATH, badPath, photoPath].map(path => ({ method: "GET", path })));
  } finally {
    await f.close();
  }
});

test("prefetch does not initialize or write into a missing or frozen Workdirs root", async () => {
  const f = startBlobRemoteFixture();
  try {
    const missing = await f.run(PREFETCH);
    expect(missing.envelope).toMatchObject({ ok: false, exitCode: 3, error: { code: "BLOB_WORK_ROOT_MISSING" } });
    expect(fs.existsSync(f.config.defaultRoot)).toBe(false);
    fs.mkdirSync(f.config.defaultRoot);
    fs.writeFileSync(path.join(f.config.defaultRoot, "workdir-dag.yaml"), "format: 4\n");
    const frozen = await f.run(PREFETCH);
    expect(frozen.envelope).toMatchObject({ ok: false, exitCode: 2, error: { code: "FROZEN_V1_V4_WORKTREE" } });
    expect(fs.readdirSync(f.config.defaultRoot)).toEqual(["workdir-dag.yaml"]);
    expect(f.requests).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each(["linked shard", "corrupt cache blob", "directory at blob path"])("prefetch refuses a %s without replacing anything", async kind => {
  const f = startBlobRemoteFixture();
  try {
    fs.mkdirSync(f.config.defaultRoot);
    const { taskId } = ReceiptSchema.parse((await f.run(PREFETCH)).envelope.data);
    const target = cachePath(f.config.defaultRoot);
    const protectedFile = kind === "linked shard" ? path.join(f.dir, "protected", HEX) : target;
    fs.mkdirSync(path.dirname(protectedFile), { recursive: true });
    if (kind === "directory at blob path") fs.mkdirSync(protectedFile);
    else fs.writeFileSync(protectedFile, "preserve these bytes");
    if (kind === "linked shard") {
      fs.mkdirSync(path.dirname(path.dirname(target)), { recursive: true });
      fs.symlinkSync(path.dirname(protectedFile), path.dirname(target), process.platform === "win32" ? "junction" : "dir");
    }
    f.setObject(MANAGED_PATH, BYTES);
    const work = await f.run(WORK);
    expect(work.envelope).toMatchObject({ ok: true, data: { tasks: [{ taskId, state: "failed", error: { code: "CORRUPT_BLOB" } }] } });
    if (kind === "directory at blob path") expect(fs.statSync(protectedFile).isDirectory()).toBe(true);
    else expect(fs.readFileSync(protectedFile, "utf8")).toBe("preserve these bytes");
    if (kind === "linked shard") expect(f.requests).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each([
  { reason: "missing object", serverBody: null, expectedSize: "22", expectedError: "Object not found (HTTP 404)" },
  { reason: "offline endpoint", serverBody: null, expectedSize: "22", expectedError: "Could not reach RustFS" },
  { reason: "wrong length", serverBody: BYTES, expectedSize: "21", expectedError: "Size mismatch: expected 21 bytes, read 22" },
  { reason: "same-size corruption", serverBody: "x".repeat(22), expectedSize: "22", expectedError: "SHA-256 mismatch" },
])("failed prefetch reports $reason without replacing verified local bytes", async row => {
  const f = startBlobRemoteFixture();
  try {
    const cached = cachePath(f.config.defaultRoot);
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    fs.writeFileSync(cached, BYTES);
    const before = fs.statSync(cached, { bigint: true });
    if (row.reason === "offline endpoint") f.disconnect();
    if (row.serverBody !== null) f.setObject(MANAGED_PATH, row.serverBody);
    const { taskId } = ReceiptSchema.parse((await f.run([...PREFETCH, "--size", row.expectedSize])).envelope.data);
    expect((await f.run(WORK)).envelope).toMatchObject({ ok: true, data: { tasks: [{ taskId, state: "failed" }] } });
    const status = BlobStatusResultSchema.parse((await f.run(STATUS)).envelope.data);
    expect(status).toMatchObject({
      localBlobCount: 1, onlineMirrorCount: null,
      work: [{ taskId, state: "failed", retryable: true, result: null, error: {
        code: "BLOB_NOT_VERIFIED", message: expect.stringContaining(row.expectedError), checkedAt: expect.any(String),
      } }],
    });
    expect(fs.readFileSync(cached, "utf8")).toBe(BYTES);
    const after = fs.statSync(cached, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(f.requests).toEqual(row.reason === "offline endpoint" ? [] : [MANAGED_PATH, RECORD_PATH].map(path => ({ method: "GET", path })));
  } finally {
    await f.close();
  }
});

test("a changed RustFS mapping cannot redirect prefetch, and restored mapping can retry the same task", async () => {
  const f = startBlobRemoteFixture();
  try {
    fs.mkdirSync(f.config.defaultRoot);
    const { taskId } = ReceiptSchema.parse((await f.run(PREFETCH)).envelope.data);
    const remote = f.config.blobRemote;
    fs.writeFileSync(f.configPath, JSON.stringify({ ...f.config,
      blobRemote: { ...remote, stores: { ...remote.stores, managed: { bucket: "wpkg-test", prefix: "other" } } },
    }));
    expect((await f.run(WORK)).envelope).toMatchObject({ ok: true, data: { tasks: [{
      taskId, state: "failed", error: { code: "BLOB_WORK_TARGET_CHANGED" },
    }] } });
    expect(f.requests).toEqual([]);
    expect(fs.existsSync(cachePath(f.config.defaultRoot))).toBe(false);

    fs.writeFileSync(f.configPath, JSON.stringify(f.config));
    f.setObject(MANAGED_PATH, BYTES);
    expect((await f.run([...WORK, "--retry", taskId])).envelope).toMatchObject({ ok: true, data: { tasks: [{
      taskId, state: "verified", attempts: 2, error: null,
    }] } });
    expect(f.requests).toEqual([{ method: "GET", path: MANAGED_PATH }]);
    expect(fs.readFileSync(cachePath(f.config.defaultRoot), "utf8")).toBe(BYTES);
  } finally {
    await f.close();
  }
});

test("an interrupted prefetch resumes from the captured remote without exposing partial bytes", async () => {
  const f = startBlobRemoteFixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let worker: { kill(signal: "SIGKILL"): void; readonly exited: Promise<number> } | undefined;
  try {
    fs.mkdirSync(f.config.defaultRoot);
    f.objects.set(MANAGED_PATH, () => {
      f.setObject(MANAGED_PATH, BYTES);
      return new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode(BYTES.slice(0, 8)));
          started.resolve();
          await release.promise;
          controller.close();
        },
      }));
    });
    const { taskId } = ReceiptSchema.parse((await f.run(PREFETCH)).envelope.data);
    worker = f.spawnCli(WORK);
    await Promise.race([started.promise, worker.exited.then(code => { throw new Error(`Worker exited before download (${code}).`); })]);
    worker.kill("SIGKILL");
    await worker.exited;
    worker = undefined;
    release.resolve();
    const interrupted = BlobStatusResultSchema.parse((await f.run(STATUS)).envelope.data);
    expect(interrupted).toMatchObject({ localBlobCount: 0, work: [{ taskId, state: "running", attempts: 1 }] });
    expect(fs.existsSync(cachePath(f.config.defaultRoot))).toBe(false);
    const resumed = await f.run(WORK);
    expect(resumed.envelope).toMatchObject({ ok: true, data: { tasks: [{ taskId, state: "verified", attempts: 2 }] } });
    expect(fs.readFileSync(cachePath(f.config.defaultRoot), "utf8")).toBe(BYTES);
    expect(f.requests).toEqual([{ method: "GET", path: MANAGED_PATH }, { method: "GET", path: MANAGED_PATH }]);
  } finally {
    release.resolve();
    if (worker !== undefined) {
      worker.kill("SIGKILL");
      await worker.exited;
    }
    await f.close();
  }
});
