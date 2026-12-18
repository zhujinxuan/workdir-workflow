import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { BlobPruneResultSchema } from "../src/schemas/blob.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { startBlobRemoteFixture } from "./fixtures/blob-remote.ts";
import { createRemovableMirrorFixture } from "./fixtures/removable-mirror.ts";

const ENTRY = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");

const HEX = "8b3ab623e1009d5660b942fd9d1d3457c84c86fb3c1a0d7289d0ee33a6a30875";
const SHA256 = `sha256:${HEX}`;
const BYTES = "managed fixture bytes\n";
const BLOB_PATH = `sha256/8b/3a/${HEX}`;

function putFile(root: string, relative: string, contents: string): string {
  const filename = path.join(root, relative);
  mkdirSync(path.dirname(filename), { recursive: true });
  writeFileSync(filename, contents);
  return filename;
}

test("reads from the Source Blob Cache without any remote configuration", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    writeFileSync(fixture.configPath, JSON.stringify({ defaultRoot: fixture.config.defaultRoot }));
    const cached = putFile(path.join(fixture.config.defaultRoot, ".wpkg-blobs"), BLOB_PATH, BYTES);
    const result = await fixture.run(["blob", "read", HEX, "--size", "22", "--to", "received.bin"]);
    expect(result.envelope).toMatchObject({
      ok: true, command: "blob read", data: {
        sha256: SHA256, status: "verified", checkedAt: expect.any(String), size: 22,
        location: { kind: "cache", path: BLOB_PATH }, attempts: [],
        destination: path.join(fixture.dir, "received.bin"),
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(readFileSync(path.join(fixture.dir, "received.bin"), "utf8")).toBe(BYTES);
    expect(readFileSync(cached, "utf8")).toBe(BYTES);
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("tries registered paths only on the named host, preserving ordered failure reasons", async () => {
  const fixture = startBlobRemoteFixture();
  const imports = path.join(fixture.dir, "imports");
  const own = { kind: "host", host: hostname().toUpperCase(), root: "imports" };
  const candidates = [
    { ...own, host: `${hostname()}-not-this-host`, path: "good.bin" },
    { ...own, root: "not-configured", path: "good.bin" },
    { kind: "volume", host: `${hostname()}-not-this-host`, path: "good.bin",
      volume: { kind: "windows-volume-guid", id: "2eca078d-5cbc-43d3-aff8-7e8511f60d0e" } },
    { ...own, path: "missing.bin" },
    { ...own, path: "wrong.bin" },
    { ...own, path: "good.bin" },
    { ...own, path: "must-not-be-tried.bin" },
  ];
  try {
    putFile(imports, "wrong.bin", "damaged fixture bytes\n");
    putFile(imports, "good.bin", BYTES);
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config,
      blobRemote: { ...fixture.config.blobRemote, roots: { imports: "imports" }, locations: { [HEX]: candidates } },
    }));
    const result = await fixture.run(["blob", "read", SHA256, "--size", "22", "--to", "received.bin"]);
    expect(result.envelope).toMatchObject({
      ok: true, data: { location: candidates[5], attempts: [
        { location: candidates[0], status: "unavailable", reason: expect.stringMatching(/host/i) },
        { location: candidates[1], status: "invalid_location", reason: expect.stringMatching(/root/i) },
        { location: candidates[2], status: "invalid_location", reason: expect.stringContaining("not explicitly bound") },
        { location: candidates[3], status: "missing" },
        { location: candidates[4], status: "corrupt", reason: expect.stringContaining("SHA-256 mismatch") },
      ] },
    });
    expect(readFileSync(path.join(fixture.dir, "received.bin"), "utf8")).toBe(BYTES);
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("a byte-exact RustFS VFS hit cannot authorize root or Case prune when the remote object is missing", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const mount = path.join(fixture.dir, "rustfs-vfs");
    const mounted = putFile(mount, BLOB_PATH, BYTES);
    const sentinel = putFile(mount, ".keep", "");
    const input = putFile(fixture.dir, "input.bin", BYTES);
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config,
      mirrors: { rustfsRoot: mount, rustfsKeepPath: sentinel },
      blobRemote: { ...fixture.config.blobRemote, order: ["mirrors", "cache", "managed", "shared", "locations"] },
    }));
    const created = await fixture.run(["case", "new", "fixture", "--project", "isolated"]);
    const { caseDir } = CaseNewResultSchema.parse(created.envelope.data);
    const ingested = await fixture.run(["pkg", "ingest", "source", "--from", input, "--case", caseDir]);
    const { storeDir } = IngestResultSchema.parse(ingested.envelope.data);
    const output = path.join(storeDir, "out", "input.bin");
    const cached = path.join(fixture.config.defaultRoot, ".wpkg-blobs", BLOB_PATH);

    const read = await fixture.run(["blob", "read", HEX, "--size", "22", "--to", "from-mount.bin"]);
    expect(read.envelope).toMatchObject({ ok: true, data: {
      location: { kind: "mirror", mirror: "rustfs", path: BLOB_PATH }, status: "verified",
    } });
    expect(readFileSync(path.join(fixture.dir, "from-mount.bin"), "utf8")).toBe(BYTES);
    const direct = await fixture.run(["blob", "verify", HEX]);
    expect(direct.envelope).toMatchObject({ ok: false, error: { code: "BLOB_NOT_VERIFIED", details: {
      attempts: expect.arrayContaining([
        expect.objectContaining({ location: { kind: "store", store: "managed", path: BLOB_PATH }, status: "missing" }),
      ]),
    } } });
    expect(fixture.requests).toContainEqual({ method: "GET", path: `/wpkg-test/wpkg-blobs/${BLOB_PATH}` });
    const requestsBeforePrune = [...fixture.requests];

    for (const scope of [[], ["--case", caseDir]]) {
      const pruned = await fixture.run(["blob", "prune", "--budget", "1B", ...scope]);
      expect(pruned.envelope.ok).toBe(false);
      expect(pruned.envelope).toMatchObject({ exitCode: 3, error: {
        code: "PRUNE_UNMIRRORED_REFUSED", message: expect.stringMatching(/VFS.*independent/),
        details: { budgetBytes: 1, remainingBytes: 22, overBudgetBytes: 21, blockedUnmirroredCount: 1 },
      } });
      for (const file of [output, cached, mounted]) {
        expect(readFileSync(file, "utf8")).toBe(BYTES);
      }
    }
    expect(fixture.requests).toEqual(requestsBeforePrune);
  } finally {
    await fixture.close();
  }
});

async function ingestPruneSource(fixture: {
  dir: string;
  config: { defaultRoot: string };
  run: (args: readonly string[]) => Promise<{ exitCode: number | null; envelope: { data?: unknown } }>;
}) {
  const created = await fixture.run(["case", "new", "fixture", "--project", "isolated"]);
  expect(created.exitCode).toBe(0);
  const { caseDir } = CaseNewResultSchema.parse(created.envelope.data);
  const input = putFile(fixture.dir, "input.bin", BYTES);
  const ingested = await fixture.run(["pkg", "ingest", "source", "--from", input, "--case", caseDir]);
  expect(ingested.exitCode).toBe(0);
  const { pkgId, storeDir } = IngestResultSchema.parse(ingested.envelope.data);
  return {
    caseDir,
    pkgId,
    output: path.join(storeDir, "out", "input.bin"),
    cached: path.join(fixture.config.defaultRoot, ".wpkg-blobs", BLOB_PATH),
  };
}

test("prune can prove the managed bytes at a bucket subprefix independently of the mount process", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const mount = path.join(fixture.dir, "rustfs-vfs");
    const rustfsRoot = path.join(mount, "wpkg-blobs");
    const { endpoint, ...remote } = fixture.config.blobRemote;
    const objectPath = `/wpkg-test/site-a/wpkg-blobs/${BLOB_PATH}`;
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config,
      mirrors: { rustfsRoot },
      blobRemote: {
        ...remote,
        endpointEnv: "WPKG_TEST_S3_ENDPOINT",
        stores: { ...remote.stores, managed: { bucket: "wpkg-test", prefix: "site-a/wpkg-blobs" } },
        mountBinding: { root: mount, bucket: "wpkg-test", prefix: "site-a" },
      },
    }));
    const { caseDir, cached, output } = await ingestPruneSource(fixture);
    fixture.setObject(objectPath, BYTES);
    const audit = auditLocal(fixture.dir, mount, fixture.configPath);
    const args = ["blob", "prune", "--budget", "0B", "--case", caseDir];
    const unset = await audit.run(args, { WPKG_TEST_S3_ENDPOINT: undefined });
    expect(unset).toMatchObject({ ok: false, exitCode: 3, error: {
      code: "PRUNE_UNMIRRORED_REFUSED", message: expect.stringContaining("endpoint environment variable is not set"),
    } });
    expect(fixture.requests).toEqual([]);
    expect(readFileSync(output, "utf8")).toBe(BYTES);

    const pruned = await audit.run(args, { WPKG_TEST_S3_ENDPOINT: endpoint });
    expect(pruned).toMatchObject({ ok: true, data: {
      status: "pruned", remainingBytes: 0, evictedBlobs: 1, unlinkedHardlinks: 1,
    } });
    expect(existsSync(cached)).toBe(false);
    expect(existsSync(output)).toBe(false);
    expect(existsSync(mount)).toBe(false);
    expect(audit.events()).toEqual([]);
    expect(fixture.requests).toEqual([{ method: "HEAD", path: objectPath }, { method: "GET", path: objectPath }]);
  } finally {
    await fixture.close();
  }
});

test("prune rechecks the freeze boundary after the direct read", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const rustfsRoot = path.join(fixture.dir, "rustfs-vfs");
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config,
      mirrors: { rustfsRoot },
      blobRemote: {
        ...fixture.config.blobRemote,
        mountBinding: { root: rustfsRoot, bucket: "wpkg-test", prefix: "wpkg-blobs" },
      },
    }));
    const { caseDir, cached, output } = await ingestPruneSource(fixture);
    const objectPath = `/wpkg-test/wpkg-blobs/${BLOB_PATH}`;
    fixture.objects.set(objectPath, request => {
      if (request.method === "HEAD") return new Response(null);
      putFile(caseDir, "workdir-dag.yaml", "format: 4\n");
      return new Response(BYTES);
    });
    const pruned = await fixture.run(["blob", "prune", "--budget", "0B", "--case", caseDir]);
    expect(pruned.envelope).toMatchObject({ ok: false, exitCode: 2, error: { code: "FROZEN_V1_V4_WORKTREE" } });
    expect(readFileSync(output, "utf8")).toBe(BYTES);
    expect(readFileSync(cached, "utf8")).toBe(BYTES);
    expect(fixture.requests).toEqual([{ method: "HEAD", path: objectPath }, { method: "GET", path: objectPath }]);
  } finally {
    await fixture.close();
  }
});

test("a Current Slot published during the direct RustFS GET protects the verified Source from prune", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const rustfsRoot = path.join(fixture.dir, "rustfs-vfs");
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config,
      mirrors: { rustfsRoot },
      blobRemote: {
        ...fixture.config.blobRemote,
        mountBinding: { root: rustfsRoot, bucket: "wpkg-test", prefix: "wpkg-blobs" },
      },
    }));
    const { pkgId, cached, output } = await ingestPruneSource(fixture);
    const objectPath = `/wpkg-test/wpkg-blobs/${BLOB_PATH}`;
    fixture.objects.set(objectPath, async request => {
      if (request.method === "HEAD") return new Response(null);
      // The direct read cannot finish until a separate CLI has published the Slot.
      const promoted = await fixture.run(["project", "slot", "set", "official", pkgId,
        "--project", "isolated", "--note", "Approved while direct verification was pending"]);
      expect(promoted.envelope.ok).toBe(true);
      return new Response(BYTES);
    });

    const pruned = await fixture.run(["blob", "prune", "--budget", "0B"]);
    expect(pruned.exitCode).toBe(0);
    expect(BlobPruneResultSchema.parse(pruned.envelope.data)).toMatchObject({
      status: "partial", evictedBlobs: 0, unlinkedHardlinks: 0, blockedUnmirroredCount: 0,
      protectedBlobCount: 1, protectedBytes: 22, overBudgetBytes: 22,
    });
    expect(readFileSync(output, "utf8")).toBe(BYTES);
    expect(readFileSync(cached, "utf8")).toBe(BYTES);
    expect(existsSync(rustfsRoot)).toBe(false);
    expect(fixture.requests).toEqual([{ method: "HEAD", path: objectPath }, { method: "GET", path: objectPath }]);

    const pinned = await fixture.run(["blob", "prune", "--budget", "0B"]);
    expect(BlobPruneResultSchema.parse(pinned.envelope.data)).toMatchObject({ protectedBlobCount: 1, evictedBlobs: 0 });
    expect(fixture.requests).toHaveLength(2);
  } finally {
    await fixture.close();
  }
}, 15_000);

test("prune refuses other stores and distinguishes missing, unknown, and corrupt exact objects", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const mount = path.join(fixture.dir, "rustfs-vfs");
    const rustfsRoot = path.join(mount, "wpkg-blobs");
    const mounted = putFile(rustfsRoot, BLOB_PATH, BYTES);
    const sentinel = putFile(mount, ".keep", "");
    const config = {
      ...fixture.config,
      mirrors: { rustfsRoot, rustfsKeepPath: sentinel },
      blobRemote: {
        ...fixture.config.blobRemote,
        order: ["mirrors", "cache", "shared", "managed", "locations"],
        mountBinding: { root: mount, bucket: "wpkg-test" },
      },
    };
    const configure = (mountBinding: { root: string; bucket: string; prefix?: string }) =>
      writeFileSync(fixture.configPath, JSON.stringify({ ...config, blobRemote: { ...config.blobRemote, mountBinding } }));
    configure(config.blobRemote.mountBinding);
    const { cached, output } = await ingestPruneSource(fixture);
    const objectPath = `/wpkg-test/wpkg-blobs/${BLOB_PATH}`;
    fixture.setObject(objectPath, BYTES);
    fixture.setObject(`/other-bucket/wpkg-blobs/${BLOB_PATH}`, BYTES);
    fixture.setObject(`/wpkg-test/other-prefix/wpkg-blobs/${BLOB_PATH}`, BYTES);
    fixture.setObject(`/wpkg-test/wpkg-blobs/locations/sha256/${HEX}.json`, JSON.stringify({
      size: 22,
      locations: [{ kind: "store", store: "fsp-archive", path: "photo.bin" }],
    }));
    fixture.setObject("/wpkg-test/test-archive/photo.bin", BYTES);
    const expectRefused = async (reason: RegExp) => {
      const pruned = await fixture.run(["blob", "prune", "--budget", "0B"]);
      expect(pruned.envelope).toMatchObject({ ok: false, exitCode: 3, error: {
        code: "PRUNE_UNMIRRORED_REFUSED", message: expect.stringMatching(reason),
        details: { remainingBytes: 22, blockedUnmirroredCount: 1 },
      } });
      for (const file of [output, cached, mounted]) expect(readFileSync(file, "utf8")).toBe(BYTES);
    };

    configure({ root: mount, bucket: "other-bucket" });
    await expectRefused(/binding conflicts/);
    configure({ root: mount, bucket: "wpkg-test", prefix: "other-prefix" });
    await expectRefused(/binding conflicts/);
    configure({ root: path.join(fixture.dir, "not-the-mount"), bucket: "wpkg-test" });
    await expectRefused(/binding cannot resolve/);
    const read = await fixture.run(["blob", "read", HEX, "--to", "from-conflicting-mount.bin"]);
    expect(read.envelope).toMatchObject({ ok: true, data: { location: { kind: "mirror", mirror: "rustfs" } } });
    expect(fixture.requests).toEqual([]);

    configure(config.blobRemote.mountBinding);
    fixture.objects.delete(objectPath);
    await expectRefused(/\(missing\).*404/);
    fixture.objects.set(objectPath, () => new Response(null, { status: 403 }));
    await expectRefused(/\(forbidden\).*403/);
    fixture.objects.set(objectPath, () => new Response(null, { status: 503 }));
    await expectRefused(/\(unavailable\).*503/);
    fixture.setObject(objectPath, "damaged fixture bytes\n");
    await expectRefused(/SHA-256 mismatch/);
    fixture.setObject(objectPath, BYTES.slice(1));
    await expectRefused(/Size mismatch/);
    expect(fixture.requests).toEqual([
      { method: "HEAD", path: objectPath },
      { method: "HEAD", path: objectPath },
      { method: "HEAD", path: objectPath },
      { method: "HEAD", path: objectPath }, { method: "GET", path: objectPath },
      { method: "HEAD", path: objectPath }, { method: "GET", path: objectPath },
    ]);
    await fixture.disconnect();
    await expectRefused(/\(unavailable\).*Could not reach RustFS/);
  } finally {
    await fixture.close();
  }
});

test("reads the RustFS mount after an independent HDD authorizes dehydration", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const hdd = createRemovableMirrorFixture(fixture.dir);
    const mirror = path.join(fixture.dir, "legacy");
    const sentinel = putFile(mirror, ".keep", "");
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config, mirrors: { ...hdd.mirrors, rustfsRoot: mirror, rustfsKeepPath: sentinel }, blobCache: { budgetBytes: 1 },
      blobRemote: {
        ...fixture.config.blobRemote,
        mountBinding: { root: mirror, bucket: "wpkg-test", prefix: "wpkg-blobs" },
      },
    }));
    const input = putFile(fixture.dir, "input.bin", BYTES);
    const created = await fixture.run(["case", "new", "fixture", "--project", "isolated"]);
    expect(created.exitCode).toBe(0);
    const { caseDir } = CaseNewResultSchema.parse(created.envelope.data);
    const ingested = await fixture.run(["pkg", "ingest", "source", "--from", input, "--case", caseDir]);
    expect(ingested.exitCode).toBe(0);
    expect((await fixture.run(["blob", "push", caseDir], hdd.options.env, hdd.options.preload)).exitCode).toBe(0);
    const mirrored = putFile(mirror, BLOB_PATH, BYTES);
    const pruned = await fixture.run(["blob", "prune", "--case", caseDir, "--budget", "1B"], hdd.options.env, hdd.options.preload);
    expect(pruned.envelope).toMatchObject({ ok: true, data: {
      remainingBytes: 0, evictedBlobs: 1, unlinkedHardlinks: 1,
    } });
    const cached = path.join(fixture.config.defaultRoot, ".wpkg-blobs", BLOB_PATH);
    expect(existsSync(cached)).toBe(false);
    await fixture.disconnect();

    const audit = auditLocal(fixture.dir, mirror, fixture.configPath);
    const result = await audit.run(["blob", "read", HEX, "--size", "22", "--to", "received.bin"]);
    expect(result).toMatchObject({ ok: true, data: {
      location: { kind: "mirror", mirror: "rustfs", path: BLOB_PATH }, status: "verified",
    } });
    expect(readFileSync(path.join(fixture.dir, "received.bin"), "utf8")).toBe(BYTES);
    expect(readFileSync(mirrored, "utf8")).toBe(BYTES);
    expect(existsSync(cached)).toBe(false);
    expect(audit.events().filter(event => event.startsWith("body ") || event.startsWith("write "))).toEqual([`body ${BLOB_PATH}`]);
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("configured priority can stop at RustFS before opening already-present local bytes", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const cached = putFile(path.join(fixture.config.defaultRoot, ".wpkg-blobs"), BLOB_PATH, BYTES);
    const objectPath = `/wpkg-test/wpkg-blobs/${BLOB_PATH}`;
    fixture.setObject(objectPath, BYTES);
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config,
      blobRemote: { ...fixture.config.blobRemote, order: ["managed", "mirrors", "locations", "cache", "shared"] },
    }));
    const audit = auditLocal(fixture.dir, fixture.config.defaultRoot, fixture.configPath);
    const result = await audit.run(["blob", "read", HEX, "--to", "received.bin"]);
    expect(result).toMatchObject({ ok: true, data: {
      location: { kind: "store", store: "managed", path: BLOB_PATH }, attempts: [],
    } });
    // Delivery may check freeze sentinels before recording advisory usage, but
    // configured priority must not invoke the local byte provider or probe CAS.
    const readEvents = audit.events();
    expect(readEvents.filter(event => !/^inspect (?:\.wpkg-blobs\/)?workdir-dag\.yaml$/.test(event))).toEqual([]);
    const verified = await audit.run(["blob", "verify", HEX]);
    expect(verified).toMatchObject({ ok: true, data: {
      location: { kind: "store", store: "managed", path: BLOB_PATH }, attempts: [],
    } });
    expect(fixture.requests).toEqual([{ method: "GET", path: objectPath }, { method: "GET", path: objectPath }]);
    expect(audit.events()).toEqual(readEvents);
    expect(readFileSync(path.join(fixture.dir, "received.bin"), "utf8")).toBe(BYTES);
    expect(readFileSync(cached, "utf8")).toBe(BYTES);
  } finally {
    await fixture.close();
  }
});

function auditLocal(dir: string, root: string, configPath: string, denied?: string) {
  const log = path.join(dir, "storage.log");
  const preload = putFile(dir, "storage-audit.mjs", `
    import fsSync from "node:fs";
    import fs from "node:fs/promises";
    import path from "node:path";
    const root = ${JSON.stringify(root)};
    const log = ${JSON.stringify(log)};
    const denied = ${JSON.stringify(denied)};
    function record(action, filename) {
      if (typeof filename !== "string") return;
      const rel = path.relative(root, filename).split(path.sep).join("/");
      if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return;
      fsSync.appendFileSync(log, action + " " + (rel || ".") + "\\n");
    }
    const open = fs.open;
    fs.open = async (filename, flags, ...args) => {
      const writing = typeof flags === "number"
        ? flags & (fsSync.constants.O_WRONLY | fsSync.constants.O_RDWR | fsSync.constants.O_CREAT | fsSync.constants.O_TRUNC)
        : flags !== undefined && flags !== "r" && flags !== "rs";
      record(writing ? "write" : "open", filename);
      if (denied && path.relative(filename, denied) === "") throw Object.assign(new Error("Fixture denied read access"), { code: "EACCES" });
      const file = await open(filename, flags, ...args);
      const createReadStream = file.createReadStream.bind(file);
      file.createReadStream = (...options) => {
        record("body", filename);
        return createReadStream(...options);
      };
      return file;
    };
    for (const method of ["realpath", "lstat", "stat"]) {
      const original = fs[method];
      fs[method] = (...args) => {
        record("inspect", args[0]);
        return original(...args);
      };
    }
    for (const method of ["existsSync", "statSync"]) {
      const original = fsSync[method];
      fsSync[method] = (...args) => {
        record("inspect", args[0]);
        return original(...args);
      };
    }
    for (const method of ["unlink", "rename", "writeFile", "rm", "mkdir", "chmod", "copyFile", "link"]) {
      const original = fs[method];
      fs[method] = (...args) => {
        record("write", args[0]);
        if (["rename", "copyFile", "link"].includes(method)) record("write", args[1]);
        return original(...args);
      };
    }
  `);
  return {
    async run(args: readonly string[], envOverrides: Record<string, string | undefined> = {}) {
      const child = Bun.spawn([process.execPath, "--preload", preload, ENTRY, ...args, "--json", "--config", configPath], {
        cwd: dir,
        env: { ...process.env, WPKG_CONFIG: undefined, WPKG_TEST_S3_ACCESS: "test-access", WPKG_TEST_S3_SECRET: "test-secret",
          WPKG_MIRROR_SCAN_DIRS: "", ...envOverrides },
        stdout: "pipe", stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect(stderr).toBe("");
      const envelope = CliEnvelopeSchema.parse(JSON.parse(stdout));
      expect(exitCode).toBe(envelope.exitCode);
      return envelope;
    },
    events() {
      return existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];
    },
  };
}

test("unsafe paths are rejected without reading their bytes; denied files and directory links get diagnostics", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const imports = path.join(fixture.dir, "imports");
    const outside = putFile(fixture.dir, "outside/item.bin", BYTES);
    const denied = putFile(imports, "denied.bin", BYTES);
    putFile(imports, "safe/nested file.bin", BYTES);
    symlinkSync(path.dirname(outside), path.join(imports, "escape"), process.platform === "win32" ? "junction" : "dir");
    const location = { kind: "host", host: hostname(), root: "imports" };
    const unsafe = [
      outside, "/outside/item.bin", "../outside/item.bin", "safe/../../outside/item.bin",
      "C:item.bin", "C:/outside/item.bin", "denied.bin:stream", "\\\\server\\share\\item.bin",
      "safe/.. /item.bin", "NUL.txt", "escape/item.bin", "safe",
    ];
    const paths = [...unsafe, "denied.bin", "safe/nested file.bin", "must-not-be-inspected.bin"];
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config,
      blobRemote: { ...fixture.config.blobRemote, roots: { imports }, locations: {
        [HEX]: paths.map(relative => ({ ...location, path: relative })),
      } },
    }));
    const audit = auditLocal(fixture.dir, fixture.dir, fixture.configPath, denied);
    const read = await audit.run(["blob", "read", HEX, "--to", "received.bin"]);
    expect(read).toMatchObject({ ok: true, data: {
      location: { ...location, path: "safe/nested file.bin" },
      attempts: [
        ...unsafe.map(relative => ({ location: { ...location, path: relative }, status: "invalid_location" })),
        { location: { ...location, path: "denied.bin" }, status: "forbidden" },
      ],
    } });
    expect(audit.events().filter(event => event.startsWith("open ") && !event.includes(".wpkg-blob-read-"))).toEqual([
      "open imports/denied.bin", "open imports/safe/nested file.bin",
    ]);
    expect(audit.events().filter(event => event.startsWith("body "))).toEqual(["body imports/safe/nested file.bin"]);
    expect(audit.events().some(event => event.includes("must-not-be-inspected"))).toBe(false);
    expect(audit.events().some(event => event.startsWith("write imports/") || event.startsWith("write outside/"))).toBe(false);
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test("local hits never verify offline RustFS or authorize an over-budget prune", async () => {
  const fixture = startBlobRemoteFixture();
  const cached = path.join(fixture.config.defaultRoot, ".wpkg-blobs", BLOB_PATH);
  let materialized: string | undefined;
  try {
    const mirror = path.join(fixture.dir, "offline-mirror");
    const stale = putFile(mirror, BLOB_PATH, BYTES); // Exact bytes, but no online sentinel.
    const input = putFile(fixture.dir, "registered/input.bin", BYTES);
    const location = { kind: "host", host: hostname(), root: "registered", path: "input.bin" };
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config, blobCache: { budgetBytes: 1 },
      mirrors: { rustfsRoot: mirror, rustfsKeepPath: path.join(mirror, ".keep") },
      blobRemote: { ...fixture.config.blobRemote, roots: { registered: path.dirname(input) }, locations: { [HEX]: [location] } },
    }));
    const created = await fixture.run(["case", "new", "fixture", "--project", "isolated"]);
    const { caseDir } = CaseNewResultSchema.parse(created.envelope.data);
    const ingested = await fixture.run(["pkg", "ingest", "source", "--from", input, "--case", caseDir]);
    materialized = path.join(IngestResultSchema.parse(ingested.envelope.data).storeDir, "out", "input.bin");
    const objectPath = `/wpkg-test/wpkg-blobs/${BLOB_PATH}`;
    fixture.setObject(objectPath, BYTES);
    expect((await fixture.run(["blob", "verify", HEX])).exitCode).toBe(0);
    await fixture.disconnect();

    const audit = auditLocal(fixture.dir, fixture.dir, fixture.configPath);
    const verify = await audit.run(["blob", "verify", HEX]);
    expect(verify).toMatchObject({ ok: false, exitCode: 3, error: {
      code: "BLOB_NOT_VERIFIED", details: { status: "not_verified", attempts: expect.arrayContaining([
        { location: { kind: "store", store: "managed", path: BLOB_PATH }, status: "unavailable", reason: expect.any(String) },
      ]) },
    } });
    expect(audit.events().filter(event => event !== "inspect workdir-dag.yaml")).toEqual([]);

    const prune = await fixture.run(["blob", "prune", "--budget", "1B"]);
    expect(prune.envelope).toMatchObject({ ok: false, exitCode: 3, error: {
      code: "PRUNE_UNMIRRORED_REFUSED", details: { budgetBytes: 1, initialBytes: 22, blockedUnmirroredCount: 1 },
    } });
    expect(fixture.requests.every(({ method }) => method === "GET")).toBe(true);
    expect(readFileSync(cached, "utf8")).toBe(BYTES);
    expect(readFileSync(materialized, "utf8")).toBe(BYTES);
    expect(readFileSync(stale, "utf8")).toBe(BYTES);
    expect(readFileSync(input, "utf8")).toBe(BYTES);
  } finally {
    if (process.platform === "win32") {
      for (const file of [cached, materialized]) if (file !== undefined && existsSync(file)) chmodSync(file, 0o666);
    }
    await fixture.close();
  }
});

test("an offline legacy mirror is skipped even if stale bytes remain at the address", async () => {
  const fixture = startBlobRemoteFixture();
  try {
    const mirror = path.join(fixture.dir, "legacy-offline");
    const stale = putFile(mirror, BLOB_PATH, BYTES);
    writeFileSync(fixture.configPath, JSON.stringify({
      ...fixture.config, mirrors: { rustfsRoot: mirror, rustfsKeepPath: path.join(mirror, ".keep") },
    }));
    const audit = auditLocal(fixture.dir, mirror, fixture.configPath);
    const result = await audit.run(["blob", "read", HEX, "--to", "not-published.bin"]);
    expect(result).toMatchObject({ ok: false, exitCode: 3, error: {
      code: "BLOB_NOT_VERIFIED", details: { status: "not_verified", attempts: expect.arrayContaining([
        { location: { kind: "mirror", mirror: "rustfs", path: BLOB_PATH }, status: "unavailable", reason: expect.stringMatching(/offline/i) },
        { location: { kind: "store", store: "managed", path: BLOB_PATH }, status: "missing", reason: expect.any(String) },
      ]) },
    } });
    expect(audit.events()).toEqual(["inspect .keep"]);
    expect(existsSync(path.join(fixture.dir, "not-published.bin"))).toBe(false);
    expect(readFileSync(stale, "utf8")).toBe(BYTES);
    expect(fixture.requests.every(({ method }) => method === "GET")).toBe(true);
  } finally {
    await fixture.close();
  }
});
