import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BlobStatusResultSchema } from "../src/schemas/blob.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { startBlobRemoteFixture } from "./fixtures/blob-remote.ts";
import { createRemovableMirrorFixture } from "./fixtures/removable-mirror.ts";

const STATUS = ["blob", "status"];
const CONFIRM = ["blob", "prune", "--confirm"];
const receipt = z.object({ taskId: z.string().uuid(), reused: z.boolean(), worker: z.object({ pid: z.number() }) });

function fixture(high = 8, low = 2) {
  const f = startBlobRemoteFixture();
  const vfs = path.join(f.dir, "unmounted");
  const config = {
    ...f.config, blobCache: { budgetBytes: high, lowWaterBytes: low },
    mirrors: { rustfsRoot: vfs },
    blobRemote: { ...f.config.blobRemote, mountBinding: { root: vfs, bucket: "wpkg-test", prefix: "wpkg-blobs" } },
  };
  fs.writeFileSync(f.configPath, JSON.stringify(config));
  const env = { WPKG_MIRROR_SCAN_DIRS: "" };
  const run = (args: readonly string[], overrides?: Record<string, string | undefined>) => f.run(args, { ...env, ...overrides });
  async function status() {
    return BlobStatusResultSchema.parse((await run(STATUS)).envelope.data);
  }
  async function waitForTask(taskId: string, states: string[]) {
    const until = Date.now() + 10_000;
    do {
      const task = (await status()).work.find(t => t.taskId === taskId);
      if (task && states.includes(task.state)) return task;
      if (task?.state === "failed") throw new Error(`Prune ${taskId} failed: ${task.error?.message}`);
    } while (Date.now() < until);
    throw new Error(`Timed out waiting for ${taskId} to reach ${states.join("/")}`);
  }
  async function ingest(caseDir: string, slug: string, bytes: string) {
    const filename = path.join(f.dir, `${slug}.txt`);
    fs.writeFileSync(filename, bytes);
    const { envelope } = await run(["pkg", "ingest", slug, "--from", filename, "--case", caseDir, "--local-only"]);
    const source = IngestResultSchema.parse(envelope.data);
    const hex = source.manifest.outputs[0]!.sha256.slice(7);
    const rel = `sha256/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`;
    return { source, remote: `/wpkg-test/wpkg-blobs/${rel}`, cache: path.join(config.defaultRoot, ".wpkg-blobs", rel), out: path.join(source.storeDir, "out", `${slug}.txt`) };
  }
  async function close() {
    if (process.platform === "win32") {
      for (const name of new Bun.Glob("**/*").scanSync({ cwd: f.dir, dot: true, onlyFiles: true })) {
        try { fs.chmodSync(path.join(f.dir, name), 0o666); } catch { /* a worker may have removed it */ }
      }
    }
    await f.close();
  }
  return { ...f, config, run, status, waitForTask, ingest, close, env };
}

test.each(["Slot", "backfill"])("one detached round rechecks a %s added during readback", async protection => {
  const f = fixture();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    const caseDir = CaseNewResultSchema.parse((await f.run(["case", "new", "sources", "--project", "field"])).envelope.data).caseDir;
    const item = await f.ingest(caseDir, "survey", "12345678");
    f.objects.set(item.remote, async request => {
      if (request.method === "GET") {
        started.resolve();
        await release.promise;
      }
      return new Response(request.method === "HEAD" ? null : "12345678", { headers: { "content-length": "8" } });
    });
    expect(await f.status()).toMatchObject({ watermark: { reached: true, estimate: { potentialReclaimBytes: 8, potentialReadbackBytes: 8 } }, work: [] });
    expect(f.requests).toEqual([]);
    const first = receipt.parse((await f.run(CONFIRM)).envelope.data);
    const deadline = setTimeout(() => started.reject(new Error("Worker did not start readback")), 8_000);
    try { await started.promise; } finally { clearTimeout(deadline); }
    expect(first.reused).toBe(false);
    expect(receipt.parse((await f.run(CONFIRM)).envelope.data)).toMatchObject({ taskId: first.taskId, reused: true });
    expect((await f.status()).work).toMatchObject([{ taskId: first.taskId, state: "running", attempts: 1 }]);
    if (protection === "Slot") {
      expect((await f.run(["project", "slot", "set", "official", item.source.pkgId, "--project", "field", "--note", "Field baseline"])).envelope.ok).toBe(true);
    } else {
      expect((await f.run(["blob", "backfill", item.source.manifest.outputs[0]!.sha256, "--enqueue"])).envelope.ok).toBe(true);
    }
    release.resolve();
    const done = await f.waitForTask(first.taskId, ["completed"]);
    expect(done).toMatchObject({ retryable: false, result: { status: "partial", remainingBytes: 8, evictedBytes: 0, overBudgetBytes: 6 } });
    if (protection === "Slot") expect(done.result).toMatchObject({ protectedBytes: 8 });
    else {
      expect(done.result).toMatchObject({ advisories: [expect.stringContaining("needed by backfill")] });
      expect((await f.status()).work).toContainEqual(expect.objectContaining({ kind: "backfill", state: "pending", attempts: 0 }));
    }
    expect(fs.readFileSync(item.cache, "utf8")).toBe("12345678");
    expect(fs.readFileSync(item.out, "utf8")).toBe("12345678");
    expect(f.requests).toEqual([{ method: "HEAD", path: item.remote }, { method: "GET", path: item.remote }]);
  } finally {
    release.resolve();
    await f.close();
  }
}, 25_000);

test("an interrupted eviction resumes below high water without repeating bytes or expanding authorization", async () => {
  const f = fixture(8, 0);
  try {
    const caseDir = CaseNewResultSchema.parse((await f.run(["case", "new", "sources", "--project", "field"])).envelope.data).caseDir;
    const first = await f.ingest(caseDir, "first", "1234");
    const second = await f.ingest(caseDir, "second", "5678");
    fs.utimesSync(first.cache, new Date(0), new Date(0));
    f.setObject(first.remote, "1234");
    f.setObject(second.remote, "5678");
    const preload = path.join(f.dir, "interrupt.mjs");
    fs.writeFileSync(preload, `import fs from "node:fs";
      const rename = fs.renameSync;
      fs.renameSync = (source, target) => {
        const result = rename(source, target);
        if (target.endsWith(".retiring")) process.kill(process.pid, "SIGKILL");
        return result;
      };
    `);
    const confirmed = receipt.parse((await f.run(CONFIRM, { BUN_OPTIONS: `--preload=./${path.basename(preload)}` })).envelope.data);
    const deadline = Date.now() + 8_000;
    for (;;) {
      const status = await f.status();
      if (status.localBytes === 4) {
        expect(status).toMatchObject({ watermark: { reached: false }, work: [{ state: "running", result: { status: "unlinking", evictedBytes: 0 } }] });
        break;
      }
      if (Date.now() > deadline) throw new Error("Worker did not reach the interrupted unlink");
    }
    expect(fs.existsSync(first.cache)).toBe(false);
    expect(fs.existsSync(second.cache)).toBe(true);

    const newcomer = await f.ingest(caseDir, "newcomer", "90");
    f.setObject(newcomer.remote, "90");
    fs.writeFileSync(f.configPath, JSON.stringify({ ...f.config, blobCache: { budgetBytes: 8, lowWaterBytes: 1 } }));
    expect(receipt.parse((await f.run(CONFIRM)).envelope.data)).toMatchObject({ taskId: confirmed.taskId, reused: true });
    const done = await f.waitForTask(confirmed.taskId, ["completed"]);
    expect(done).toMatchObject({ attempts: 2, result: {
      status: "partial", initialBytes: 8, evictedBytes: 8, evictedBlobs: 2, budgetBytes: 0, remainingBytes: 2, overBudgetBytes: 2,
    } });
    expect(f.requests).toEqual([
      { method: "HEAD", path: first.remote }, { method: "GET", path: first.remote },
      { method: "HEAD", path: second.remote }, { method: "GET", path: second.remote },
    ]);
    expect(fs.existsSync(first.out)).toBe(false);
    expect(fs.existsSync(second.out)).toBe(false);
    expect(fs.readFileSync(newcomer.out, "utf8")).toBe("90");
    expect((await f.run(CONFIRM)).envelope.data).toMatchObject({ state: "below-high-water", localBytes: 2 });
    expect((await f.status()).work).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 25_000);

test("an admitted removable HDD can authorize background pruning with no blobRemote", async () => {
  const f = fixture();
  try {
    const hdd = createRemovableMirrorFixture(f.dir);
    fs.writeFileSync(f.configPath, JSON.stringify({
      defaultRoot: f.config.defaultRoot, blobCache: f.config.blobCache, mirrors: hdd.mirrors,
    }));
    const caseDir = CaseNewResultSchema.parse((await f.run(["case", "new", "sources", "--project", "field"])).envelope.data).caseDir;
    const item = await f.ingest(caseDir, "survey", "12345678");
    hdd.seed(item.source);
    const before = await f.status();
    expect(before.watermark.estimate).toMatchObject({ potentialReclaimBytes: 8, potentialReadbackBytes: 0, protectedBytes: 0 });
    const confirmed = receipt.parse((await f.run(CONFIRM, {
      ...hdd.options.env, BUN_OPTIONS: `--preload=./${path.basename(hdd.options.preload)}`,
    })).envelope.data);
    expect(await f.waitForTask(confirmed.taskId, ["completed"])).toMatchObject({
      target: null, sha256: null, result: { status: "pruned", budgetBytes: 2, evictedBytes: 8, remainingBytes: 0 },
    });
    expect(fs.existsSync(item.out)).toBe(false);
    expect(fs.readFileSync(path.join(hdd.mountRoot, item.remote.replace("/wpkg-test/wpkg-blobs/", "")), "utf8")).toBe("12345678");
    expect(f.requests).toEqual([]);
  } finally {
    await f.close();
  }
}, 15_000);

test.each(["manual reclamation", "root rebinding"])("a pending confirmation is rechecked after %s", async change => {
  const f = fixture(8, 0);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    started.resolve();
    await release.promise;
    return new Response("start");
  } });
  try {
    const caseDir = CaseNewResultSchema.parse((await f.run(["case", "new", "sources", "--project", "field"])).envelope.data).caseDir;
    const first = await f.ingest(caseDir, "first", "1234");
    const second = await f.ingest(caseDir, "second", "5678");
    f.setObject(first.remote, "1234");
    f.setObject(second.remote, "5678");
    expect((await f.run(["blob", "prune"])).envelope.data).toMatchObject({ budgetBytes: 0, initialBytes: 8, candidates: expect.any(Array) });
    expect(f.requests).toEqual([]);

    const preload = path.join(f.dir, "gate.mjs");
    const exitMarker = path.join(f.dir, "worker-exit.txt");
    fs.writeFileSync(preload, `import fs from "node:fs";
      if (process.argv.includes("work")) {
        process.once("exit", code => fs.writeFileSync(${JSON.stringify(exitMarker)}, String(code)));
        await fetch(${JSON.stringify(gate.url.href)});
      }
    `);
    const confirmed = receipt.parse((await f.run(CONFIRM, { BUN_OPTIONS: "--preload=./gate.mjs" })).envelope.data);
    await started.promise;
    expect((await f.status()).work).toMatchObject([{ state: "pending", attempts: 0 }]);
    if (change === "root rebinding") {
      const alternative = path.join(f.dir, "another-root");
      fs.mkdirSync(alternative);
      fs.writeFileSync(f.configPath, JSON.stringify({ ...f.config, defaultRoot: alternative }));
      release.resolve();
      const deadline = Date.now() + 8_000;
      while (!fs.existsSync(exitMarker) && Date.now() < deadline) await f.status();
      expect(fs.readFileSync(exitMarker, "utf8")).toBe("3");
      expect(fs.readdirSync(alternative)).toEqual([]);
      expect(f.requests).toEqual([]);
      expect(fs.readFileSync(first.out, "utf8")).toBe("1234");
      expect(fs.readFileSync(second.out, "utf8")).toBe("5678");
      fs.writeFileSync(f.configPath, JSON.stringify(f.config));
      expect((await f.status()).work).toMatchObject([{ taskId: confirmed.taskId, state: "pending", attempts: 0 }]);
      expect((await f.run(["blob", "work"])).envelope.data).toMatchObject({
        tasks: [{ taskId: confirmed.taskId, state: "completed", result: { evictedBytes: 8, remainingBytes: 0 } }],
      });
      return;
    }
    const manual = await f.run(["blob", "prune", "--budget", "4B"]);
    expect(manual.envelope.data).toMatchObject({ budgetBytes: 4, evictedBytes: 4, remainingBytes: 4 });
    release.resolve();

    const done = await f.waitForTask(confirmed.taskId, ["completed"]);
    expect(done).toMatchObject({ result: { status: "below-high-water", remainingBytes: 4, evictedBytes: 0 } });
    expect(f.requests.map(req => req.method)).toEqual(["HEAD", "GET"]);
    expect((await f.run(CONFIRM)).envelope.data).toMatchObject({ state: "below-high-water", localBytes: 4 });
    expect((await f.status()).work).toHaveLength(1);
  } finally {
    release.resolve();
    await gate.stop(true);
    await f.close();
  }
}, 20_000);
