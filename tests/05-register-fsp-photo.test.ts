import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { conditionalBlobLock } from "./fixtures/blob-remote.ts";

const ENTRY = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");
const PHOTO = "abc";
const HEX = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const B3 = "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85";
const REL_PATH = "drone-pano/wt3m/测试 # %2F.jpg";
const PHOTO_KEY = "/wpkg-test/field-survey-photos/drone-pano/wt3m/%E6%B5%8B%E8%AF%95%20%23%20%252F.jpg";
const RECORD_KEY = `/wpkg-test/wpkg-blobs/locations/sha256/${HEX}.json`;
const LOCK_KEY = `/wpkg-test/wpkg-blobs/locks/sha256/${HEX}`;
const MANAGED_KEY = `/wpkg-test/wpkg-blobs/sha256/ba/78/${HEX}`;
const CHECK_REGISTRATION = [`GET ${PHOTO_KEY}`, `PUT ${LOCK_KEY}`, `GET ${RECORD_KEY}`];
const CHECK_MANAGED = `HEAD ${MANAGED_KEY}`;
const RELEASE_LOCK = `DELETE ${LOCK_KEY}`;
const REGISTER_WRITE = [...CHECK_REGISTRATION, CHECK_MANAGED, `PUT ${RECORD_KEY}`, RELEASE_LOCK];
const LOCATION = { kind: "store", store: "fsp-archive", path: REL_PATH };
const RECORD = { size: 3, locations: [LOCATION] };
const args = ["blob", "register", "--backend", "rustfs", "--rel-path", REL_PATH] as const;

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wpkg-fsp-register-"));
  const receiveDir = path.join(dir, "receiver");
  mkdirSync(receiveDir);
  const requests: string[] = [];
  const objects = new Map([[PHOTO_KEY, PHOTO]]);
  const locks = new Map<string, string>();
  const getFailures = new Map<string, number>();
  let concurrentRecord: string | undefined;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      const key = new URL(request.url).pathname;
      requests.push(`${request.method} ${key}`);
      const auth = request.headers.get("authorization") ?? "";
      if (!/^AWS4-HMAC-SHA256 Credential=test-(sender|receiver)\//.test(auth) || !/Signature=[0-9a-f]{64}$/.test(auth)) {
        return new Response(null, { status: 403 });
      }
      if (key === LOCK_KEY && auth.includes("Credential=test-sender/")) return conditionalBlobLock(locks, request);
      if (request.method === "HEAD" && key === MANAGED_KEY) {
        return new Response(null, { status: getFailures.get(key) ?? (objects.has(key) ? 200 : 404) });
      }
      if (request.method === "PUT") {
        if (!auth.includes("Credential=test-sender/") || key !== RECORD_KEY ||
            request.headers.get("if-none-match") !== "*" || !/SignedHeaders=[^,]*\bif-none-match\b/.test(auth) ||
            request.headers.get("content-type") !== "application/json") return new Response(null, { status: 403 });
        const body = await request.text();
        if (concurrentRecord !== undefined) {
          objects.set(key, concurrentRecord);
          concurrentRecord = undefined;
        }
        if (objects.has(key)) return new Response(null, { status: 412 });
        if (JSON.stringify(JSON.parse(body)) !== JSON.stringify(RECORD)) return new Response(null, { status: 400 });
        objects.set(key, body);
        return new Response(null);
      }
      if (request.method !== "GET") return new Response(null, { status: 405 });
      const bytes = objects.get(key);
      const failure = getFailures.get(key);
      if (failure !== undefined) return new Response(null, { status: failure });
      if (bytes === undefined) return new Response(null, { status: 404 });
      if (key !== PHOTO_KEY) return new Response(bytes);
      return new Response(new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(bytes.slice(0, 1)));
          controller.enqueue(encoder.encode(bytes.slice(1)));
          controller.close();
        },
      }));
    },
  });
  const blobRemote = {
    endpoint: server.url.origin,
    credentials: { accessKeyIdEnv: "WPKG_TEST_S3_ACCESS", secretAccessKeyEnv: "WPKG_TEST_S3_SECRET" },
    managedStore: "managed",
    stores: {
      managed: { bucket: "wpkg-test", prefix: "wpkg-blobs" },
      "fsp-archive": { bucket: "wpkg-test", prefix: "field-survey-photos" },
    },
  };
  const sender = { defaultRoot: path.join(dir, "workdirs"), blobRemote: { ...blobRemote, fspBackends: { rustfs: "fsp-archive" } } };
  const senderConfig = path.join(dir, "wpkg.config.json");
  writeFileSync(senderConfig, JSON.stringify(sender));
  writeFileSync(path.join(receiveDir, "wpkg.config.json"), JSON.stringify({ defaultRoot: path.join(receiveDir, "workdirs"), blobRemote }));
  return {
    dir, receiveDir, requests, objects, sender, senderConfig,
    getFailures,
    createDuringNextPut(record: string) { concurrentRecord = record; },
    async run(command: readonly string[], receiver = false, env: Record<string, string> = {}) {
      const cwd = receiver ? receiveDir : dir;
      const proc = Bun.spawn([process.execPath, ENTRY, ...command, "--config", path.join(cwd, "wpkg.config.json"), "--json"], {
        cwd,
        env: {
          ...process.env, WPKG_MIRROR_SCAN_DIRS: "", WPKG_TEST_S3_ACCESS: receiver ? "test-receiver" : "test-sender", WPKG_TEST_S3_SECRET: "test-secret",
          ...env,
        },
        stdout: "pipe", stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      const result = CliEnvelopeSchema.parse(JSON.parse(stdout));
      expect(code, `${stdout}\n${stderr}`).toBe(result.exitCode);
      return result;
    },
    async close() {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("explicit registration lets a digest-only receiver read the sole archive photo", async () => {
  const f = fixture();
  try {
    const { caseDir } = CaseNewResultSchema.parse((await f.run(["case", "new", "archive", "--project", "photos"])).data);
    const manifests = [];
    for (const name of ["one.jpg", "two.jpg"]) {
      writeFileSync(path.join(f.dir, name), PHOTO);
      const command = ["pkg", "ingest", "photos", "--from", name, "--case", caseDir, "--local-only"];
      const result = IngestResultSchema.parse((await f.run(command)).data);
      expect(result.manifest.outputs).toEqual([{ path: name, sha256: `sha256:${HEX}`, size: 3 }]);
      expect(IngestResultSchema.parse((await f.run(command)).data).pkgId).toBe(result.pkgId);
      const manifest = path.join(result.storeDir, "manifest.json");
      manifests.push([manifest, readFileSync(manifest, "utf8")] as const);
    }
    expect(f.requests).toEqual([]);

    expect(await f.run([...args, "--blake3", B3, "--sha256", HEX])).toMatchObject({
      ok: true, data: { status: "registered", sha256: `sha256:${HEX}`, blake3: B3, size: 3, location: LOCATION },
    });
    expect(JSON.parse(f.objects.get(RECORD_KEY)!)).toEqual(RECORD);
    expect([...f.objects.keys()]).toEqual([PHOTO_KEY, RECORD_KEY]);
    expect(f.requests).toEqual(REGISTER_WRITE);
    for (const [manifest, before] of manifests) expect(readFileSync(manifest, "utf8")).toBe(before);

    expect(await f.run(["blob", "read", HEX, "--to", "received.jpg"], true)).toMatchObject({
      ok: true, data: { status: "verified", sha256: `sha256:${HEX}`, size: 3, location: LOCATION },
    });
    expect(readFileSync(path.join(f.receiveDir, "received.jpg"), "utf8")).toBe(PHOTO);
    expect(f.requests.slice(REGISTER_WRITE.length)).toEqual([`GET ${RECORD_KEY}`, `GET ${PHOTO_KEY}`]);
  } finally {
    await f.close();
  }
});

test("register --ingest seals a local Source using the same verified archive stream", async () => {
  const f = fixture();
  try {
    const { caseDir } = CaseNewResultSchema.parse((await f.run(["case", "new", "archive", "--project", "photos"])).data);
    const command = [...args, "--ingest", "pano", "--case", caseDir, "--blake3", B3];
    const result = await f.run(command);
    expect(result).toMatchObject({ ok: true, data: { status: "registered" } });
    const { ingest: raw } = result.data as { ingest: unknown };
    const ingest = IngestResultSchema.parse(raw);
    const output = "测试 # %2F.jpg";
    expect(ingest.manifest.outputs).toEqual([{ path: output, sha256: `sha256:${HEX}`, size: 3 }]);
    expect(ingest.manifest.meta.ingested_from).toBe(`rustfs:fsp-archive:${REL_PATH}`);
    expect(readFileSync(path.join(ingest.storeDir, "out", output), "utf8")).toBe(PHOTO);
    expect(f.requests).toEqual(REGISTER_WRITE);

    const manifestPath = path.join(ingest.storeDir, "manifest.json");
    const before = readFileSync(manifestPath, "utf8");
    const reused = await f.run(command);
    expect(reused).toMatchObject({
      ok: true, data: { status: "already_registered", ingest: { status: "reused", pkgId: ingest.pkgId, newBlobCount: 0 } },
    });
    expect(readFileSync(manifestPath, "utf8")).toBe(before);
    expect(f.requests.slice(REGISTER_WRITE.length)).toEqual([...CHECK_REGISTRATION, CHECK_MANAGED, RELEASE_LOCK]);
  } finally {
    await f.close();
  }
});

test.skipIf(process.platform !== "win32")("a Windows-invalid archive basename is a usage error before any archive read", async () => {
  const f = fixture();
  try {
    const { caseDir } = CaseNewResultSchema.parse((await f.run(["case", "new", "archive", "--project", "photos"])).data);
    const relPath = "drone-pano/photo?.jpg";
    expect(await f.run(["blob", "register", "--backend", "rustfs", "--rel-path", relPath, "--ingest", "pano", "--case", caseDir])).toMatchObject({
      ok: false, exitCode: 2, error: { code: "INVALID_SOURCE_PATH", details: { fromPath: `rustfs:fsp-archive:${relPath}` } },
    });
    expect(f.requests).toEqual([]);
    expect(readdirSync(path.join(caseDir, "store"))).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a frozen cache destination for a known digest is refused before creating registration scratch", async () => {
  const f = fixture();
  try {
    const { caseDir } = CaseNewResultSchema.parse((await f.run(["case", "new", "archive", "--project", "photos"])).data);
    const frozen = path.join(f.dir, "frozen");
    mkdirSync(frozen);
    writeFileSync(path.join(frozen, "workdir-dag.yaml"), "format: 4\n");
    const cache = path.join(f.sender.defaultRoot, ".wpkg-blobs");
    mkdirSync(path.join(cache, "sha256"), { recursive: true });
    symlinkSync(frozen, path.join(cache, "sha256", "ba"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(path.join(f.dir, "guard-cache.mjs"), `
      import fs from "node:fs";
      import path from "node:path";
      const mkdtemp = fs.mkdtempSync;
      fs.mkdtempSync = (prefix, ...args) => {
        if (path.relative(${JSON.stringify(cache)}, path.dirname(prefix)) === "") {
          throw new Error("Attempted to stage registration before checking the known destination");
        }
        return mkdtemp(prefix, ...args);
      };
    `);
    expect(await f.run([...args, "--ingest", "pano", "--case", caseDir, "--sha256", HEX], false, {
      BUN_OPTIONS: "--preload ./guard-cache.mjs",
    })).toMatchObject({ ok: false, exitCode: 2, error: { code: "FROZEN_V1_V4_WORKTREE" } });
    expect(f.requests).toEqual([]);
    expect(readdirSync(path.join(caseDir, "store"))).toEqual([]);
    expect(readdirSync(frozen)).toEqual(["workdir-dag.yaml"]);
  } finally {
    await f.close();
  }
});

test.each([
  [["--backend", "f-mirror", "--rel-path", REL_PATH], "UNMAPPED_FSP_BACKEND"],
  [["--backend", "fsp-archive", "--rel-path", REL_PATH], "UNMAPPED_FSP_BACKEND"],
  [["--backend", "rustfs", "--rel-path", "drone-pano/../other.jpg"], "INVALID_FSP_PATH"],
  [["--backend", "rustfs", "--rel-path", "F:/field-survey-photos/drone-pano/photo.jpg"], "INVALID_FSP_PATH"],
  [["--backend", "rustfs", "--rel-path", "https://unauthorized.invalid/photo.jpg"], "INVALID_FSP_PATH"],
  [[...args.slice(2), "--blake3", "6437b3"], "INVALID_FSP_BLAKE3"],
  [[...args.slice(2), "--sha256", "ba7816"], "INVALID_BLOB_DIGEST"],
] as const)("invalid backend, source path or digest cannot contact RustFS: %o", async (flags, code) => {
  const f = fixture();
  try {
    expect(await f.run(["blob", "register", ...flags])).toMatchObject({ ok: false, exitCode: 2, error: { code } });
    expect(f.requests).toEqual([]);
  } finally {
    await f.close();
  }
});

test("a RustFS backend mapping cannot route into the managed store", async () => {
  const f = fixture();
  try {
    f.sender.blobRemote.stores["fsp-archive"].prefix = "wpkg-blobs/archive";
    writeFileSync(f.senderConfig, JSON.stringify(f.sender));
    expect(await f.run(args)).toMatchObject({ ok: false, exitCode: 2 });
    expect(f.requests).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each(["blake3", "sha256"])("a mismatched %s neither registers nor seals a Source", async digest => {
  const f = fixture();
  try {
    const { caseDir } = CaseNewResultSchema.parse((await f.run(["case", "new", "archive", "--project", "photos"])).data);
    expect(await f.run([...args, "--ingest", "pano", "--case", caseDir, `--${digest}`, "0".repeat(64)])).toMatchObject({
      ok: false, exitCode: 4, error: { code: "FSP_PHOTO_DIGEST_MISMATCH" },
    });
    expect(readdirSync(path.join(caseDir, "store"))).toEqual([]);
    expect(f.requests).toEqual([`GET ${PHOTO_KEY}`]);
    expect([...f.objects.keys()]).toEqual([PHOTO_KEY]);
  } finally {
    await f.close();
  }
});

test.each([403, 404, 503])("an unreadable photo (HTTP %i) never registers a location", async status => {
  const f = fixture();
  try {
    f.getFailures.set(PHOTO_KEY, status);
    expect(await f.run(args)).toMatchObject({
      ok: false, exitCode: 4, error: { code: "FSP_PHOTO_UNREADABLE", message: expect.stringContaining(`HTTP ${status}`) },
    });
    expect(f.requests).toEqual([`GET ${PHOTO_KEY}`]);
    expect([...f.objects.keys()]).toEqual([PHOTO_KEY]);
  } finally {
    await f.close();
  }
});

const OTHER_RECORD = JSON.stringify({ size: 3, locations: [{ ...LOCATION, path: "different.jpg" }] });
test.each([
  [OTHER_RECORD, "FSP_REGISTRATION_CONFLICT"],
  ["{", "FSP_REGISTRATION_LOOKUP_FAILED"],
] as const)("a pre-existing different or malformed location record is untouched", async (existing, code) => {
  const f = fixture();
  try {
    f.objects.set(RECORD_KEY, existing);
    expect(await f.run(args)).toMatchObject({ ok: false, error: { code } });
    expect(f.requests).toEqual([...CHECK_REGISTRATION, RELEASE_LOCK]);
    expect(f.objects.get(RECORD_KEY)).toBe(existing);
  } finally {
    await f.close();
  }
});

test("an inaccessible location record does not authorize a PUT", async () => {
  const f = fixture();
  try {
    f.getFailures.set(RECORD_KEY, 403);
    expect(await f.run(args)).toMatchObject({ ok: false, error: { code: "FSP_REGISTRATION_LOOKUP_FAILED" } });
    expect(f.requests).toEqual([...CHECK_REGISTRATION, RELEASE_LOCK]);
    expect([...f.objects.keys()]).toEqual([PHOTO_KEY]);
  } finally {
    await f.close();
  }
});

test.each([
  [OTHER_RECORD, { ok: false, error: { code: "FSP_REGISTRATION_CONFLICT" } }],
  [JSON.stringify(RECORD, null, 2), { ok: true, data: { status: "already_registered" } }],
] as const)("a conditional registration leaves a concurrent writer's record intact", async (winner, outcome) => {
  const f = fixture();
  try {
    f.createDuringNextPut(winner);
    expect(await f.run(args)).toMatchObject(outcome);
    expect(f.requests).toEqual([...CHECK_REGISTRATION, CHECK_MANAGED, `PUT ${RECORD_KEY}`, `GET ${RECORD_KEY}`, RELEASE_LOCK]);
    expect(f.objects.get(RECORD_KEY)).toBe(winner);
    expect([...f.objects.keys()]).toEqual([PHOTO_KEY, RECORD_KEY]);
  } finally {
    await f.close();
  }
});
