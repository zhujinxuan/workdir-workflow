import { expect, test } from "bun:test";
import { constants, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { z } from "zod";
import { CliEnvelopeSchema, type CliEnvelope } from "../src/schemas/cli.ts";
import { startBlobRemoteFixture } from "./fixtures/blob-remote.ts";

const ENTRY = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");
const HEX = "8b3ab623e1009d5660b942fd9d1d3457c84c86fb3c1a0d7289d0ee33a6a30875";
const BYTES = "managed fixture bytes\n";
const RELATIVE = "field-survey-photos/pano.jpg";
const VOLUME_ID = "2eca078d-5cbc-43d3-aff8-7e8511f60d0e";
const MANAGED_OBJECT = `/wpkg-test/wpkg-blobs/sha256/8b/3a/${HEX}`;
const OTHER_ID = "c7ca078d-5cbc-43d3-aff8-7e8511f60d0e";
const onSupportedOs = test.skipIf(process.platform !== "win32" && process.platform !== "linux");
const kind = process.platform === "win32" ? "windows-volume-guid" : "linux-filesystem-uuid";
const volume = { kind, id: VOLUME_ID };
const otherKind = kind === "windows-volume-guid" ? "linux-filesystem-uuid" : "windows-volume-guid";
const location = { kind: "volume", host: hostname().toUpperCase(), volume, path: RELATIVE };

function volumeFixture() {
  const remote = startBlobRemoteFixture();
  const { dir, config, configPath } = remote;
  const preload = path.join(dir, "probe.mjs");
  const table = path.join(dir, "mounts.json");
  const log = path.join(dir, "volume.log");
  writeFileSync(preload, `
    import fs from "node:fs/promises";
    import { appendFileSync, readFileSync } from "node:fs";
    import path from "node:path";
    const open = fs.open;
    fs.open = (file, flags, ...args) => {
      if (!String(file).includes(".wpkg-blob-read-")) {
        appendFileSync(${JSON.stringify(log)}, "open " + JSON.stringify([file, flags]) + "\\n");
      }
      if (typeof file === "string" && path.basename(file) === "denied.jpg") {
        throw Object.assign(new Error("fixture denied read"), { code: "EACCES" });
      }
      return open(file, flags, ...args);
    };
    const spawn = Bun.spawnSync;
    Bun.spawnSync = (command, options) => {
      const program = command[0];
      if (program !== "mountvol.exe" && program !== "findmnt") return spawn(command, options);
      appendFileSync(${JSON.stringify(log)}, program + "\\n");
      const mounts = JSON.parse(readFileSync(${JSON.stringify(table)}, "utf8"));
      const stdout = program === "mountvol.exe"
        ? mounts.map(({ mountRoot, uuid }) => ["\\\\\\\\?\\\\Volume{" + uuid + "}\\\\", "    " + mountRoot].join("\\r\\n")).join("\\r\\n\\r\\n")
        : JSON.stringify({ filesystems: mounts.map(({ mountRoot, uuid }) => ({ target: mountRoot, uuid })) });
      return { exitCode: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
    };
  `);
  const configure = (locations: readonly unknown[], volumeBindings: readonly unknown[] = []) => {
    writeFileSync(configPath, JSON.stringify({
      ...config, blobRemote: { ...config.blobRemote, locations: { [HEX]: locations }, volumeBindings },
    }));
  };
  const mount = (name: string, bytes: string) => {
    const mountRoot = path.join(dir, name);
    const file = path.join(mountRoot, RELATIVE);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    return mountRoot;
  };
  const mountTable = (mounts: readonly (readonly [string, string | null])[]) => {
    writeFileSync(table, JSON.stringify(mounts.map(([mountRoot, uuid]) => ({ mountRoot, uuid }))));
  };
  async function run(...args: string[]) {
    const proc = Bun.spawn([process.execPath, "--preload", preload, ENTRY, ...args, "--config", configPath, "--json"], {
      cwd: dir, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, WPKG_MIRROR_SCAN_DIRS: "", WPKG_TEST_S3_ACCESS: "test-access", WPKG_TEST_S3_SECRET: "test-secret" },
    });
    const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    if (!stdout) throw new Error(stderr);
    return { exitCode, envelope: CliEnvelopeSchema.parse(JSON.parse(stdout)) };
  }
  return { ...remote, configure, mount, mountTable, log, run };
}

function readAudit(log: string): unknown[][] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").filter(line => line.startsWith("open "))
    .map(line => JSON.parse(line.slice("open ".length)));
}

function openedSourcePaths(log: string, root: string) {
  return readAudit(log).filter(([file]) => {
    if (typeof file !== "string") return false;
    const relative = path.relative(root, file);
    return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
  });
}

const AttemptDiagnostics = z.object({
  attempts: z.array(z.object({ location: z.object({ kind: z.string() }).passthrough() }).passthrough()),
});

function attemptsOfKind(envelope: CliEnvelope, kind: string) {
  const value = envelope.ok ? envelope.data : envelope.error.details;
  return AttemptDiagnostics.parse(value).attempts.filter(attempt => attempt.location.kind === kind);
}

onSupportedOs("read follows the registered system volume after a remap instead of reading the old mount", async () => {
  const fixture = volumeFixture();
  try {
    fixture.configure([location]);
    const oldMount = fixture.mount("old-mount", BYTES);
    fixture.mountTable([[oldMount, VOLUME_ID.toUpperCase()]]);
    const first = await fixture.run("blob", "read", HEX, "--to", "first", "--size", "22");
    expect(first.exitCode).toBe(0);
    expect(first.envelope.data).toMatchObject({ status: "verified", location, size: 22, attempts: [] });
    expect(readFileSync(path.join(fixture.dir, "first"), "utf8")).toBe(BYTES);

    const newMount = fixture.mount("new-mount", BYTES);
    const oldFile = path.join(oldMount, RELATIVE);
    writeFileSync(oldFile, "not the requested blob");
    fixture.mountTable([[oldMount, OTHER_ID], [newMount, VOLUME_ID]]);
    const remapped = await fixture.run("blob", "read", HEX, "--to", "second");
    expect(remapped.exitCode).toBe(0);
    expect(remapped.envelope.data).toMatchObject({ status: "verified", location, attempts: [] });
    expect(readFileSync(fixture.log, "utf8").match(/^(?:mountvol\.exe|findmnt)$/gm)).toHaveLength(2);
    expect(openedSourcePaths(fixture.log, oldMount)).toEqual([[path.join(oldMount, RELATIVE), expect.any(Number)]]);
    expect(openedSourcePaths(fixture.log, newMount)).toEqual([[path.join(newMount, RELATIVE), expect.any(Number)]]);
    const writeFlags = constants.O_WRONLY | constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC | constants.O_APPEND;
    expect(readAudit(fixture.log).every(([, flags]) => typeof flags === "number" && (flags & writeFlags) === 0)).toBe(true);
    for (const root of [oldMount, newMount]) expect(readdirSync(root)).toEqual(["field-survey-photos"]);
    expect(readFileSync(oldFile, "utf8")).toBe("not the requested blob");
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});

onSupportedOs("only a typed binding for the registering host permits a foreign location; verify still reads only RustFS", async () => {
  const fixture = volumeFixture();
  try {
    const foreign = { ...location, host: "original-photo-host.example.test" };
    const mount = fixture.mount("photos", BYTES);
    fixture.mountTable([[mount, VOLUME_ID]]);
    fixture.configure([foreign], [{ host: foreign.host, volume: { ...volume, kind: otherKind } }]);
    const unbound = await fixture.run("blob", "read", HEX, "--to", "unbound");
    expect(unbound.exitCode).toBe(3);
    expect(attemptsOfKind(unbound.envelope, "volume")).toMatchObject([
      { location: foreign, status: "invalid_location", reason: expect.stringContaining("not explicitly bound") },
    ]);
    expect(existsSync(path.join(fixture.dir, "unbound"))).toBe(false);
    expect(existsSync(fixture.log)).toBe(false);

    fixture.configure([foreign], [{ host: foreign.host.toUpperCase(), volume }]);
    const bound = await fixture.run("blob", "read", HEX, "--to", "bound");
    expect(bound.exitCode).toBe(0);
    expect(bound.envelope.data).toMatchObject({ status: "verified", location: foreign });
    expect(readFileSync(path.join(fixture.dir, "bound"), "utf8")).toBe(BYTES);
    const volumeLog = readFileSync(fixture.log, "utf8");
    const requestsBeforeVerify = fixture.requests.length;

    const verify = await fixture.run("blob", "verify", HEX);
    expect(verify.exitCode).toBe(3);
    expect(verify.envelope.error?.details).toMatchObject({ status: "not_verified" });
    expect(attemptsOfKind(verify.envelope, "volume")).toEqual([]);
    expect(attemptsOfKind(verify.envelope, "store")).toMatchObject([{ status: "missing" }]);
    expect(readFileSync(fixture.log, "utf8")).toBe(volumeLog);
    expect(fixture.requests.slice(requestsBeforeVerify)).toContainEqual({ method: "GET", path: MANAGED_OBJECT });
    expect(fixture.requests.every(request => request.method === "GET")).toBe(true);
  } finally {
    await fixture.close();
  }
});

onSupportedOs("fails closed for a foreign volume type, a replaced drive, and ambiguous current mounts", async () => {
  const fixture = volumeFixture();
  try {
    const noVolume = { ...location, volume: { ...volume, id: OTHER_ID } };
    const wrongType = { ...location, volume: { ...volume, kind: otherKind } };
    const firstMount = fixture.mount("first-drive", BYTES);
    const secondMount = fixture.mount("second-drive", BYTES);
    fixture.configure([wrongType, noVolume, location]);
    fixture.mountTable([[firstMount, VOLUME_ID], [secondMount, VOLUME_ID]]);
    const result = await fixture.run("blob", "read", HEX, "--to", "not-created");
    expect(result.exitCode).toBe(3);
    expect(attemptsOfKind(result.envelope, "volume")).toMatchObject([
      { location: wrongType, status: "unavailable", reason: expect.stringContaining("cannot be resolved") },
      { location: noVolume, status: "unavailable", reason: expect.stringContaining("No mounted volume matches") },
      { location, status: "invalid_location", reason: expect.stringContaining("ambiguous") },
    ]);
    expect(existsSync(path.join(fixture.dir, "not-created"))).toBe(false);
    expect(openedSourcePaths(fixture.log, firstMount)).toEqual([]);
    expect(openedSourcePaths(fixture.log, secondMount)).toEqual([]);
  } finally {
    await fixture.close();
  }
});

test.skipIf(process.platform !== "linux")("a Linux overmount without a UUID makes the registered mount unavailable even if it has matching bytes", async () => {
  const fixture = volumeFixture();
  try {
    const linuxLocation = { ...location, volume: { kind: "linux-filesystem-uuid", id: VOLUME_ID } };
    fixture.configure([linuxLocation]);
    const root = fixture.mount("overmounted", BYTES);
    fixture.mountTable([[root, VOLUME_ID], [root, null]]);
    fixture.setObject(MANAGED_OBJECT, BYTES);
    const result = await fixture.run("blob", "read", HEX, "--to", "received");
    expect(result.envelope).toMatchObject({ ok: true, data: { status: "verified", location: { kind: "store", store: "managed" } } });
    expect(attemptsOfKind(result.envelope, "volume")).toMatchObject([
      { location: linuxLocation, status: "invalid_location", reason: expect.stringContaining("ambiguous") },
    ]);
    expect(openedSourcePaths(fixture.log, root)).toEqual([]);
    expect(readFileSync(path.join(fixture.dir, "received"), "utf8")).toBe(BYTES);
  } finally {
    await fixture.close();
  }
});

onSupportedOs("reports unsafe paths without opening them, checks bytes in order, and stops on the first verified location", async () => {
  const fixture = volumeFixture();
  try {
    const mount = fixture.mount("photos", BYTES);
    const outside = fixture.mount("outside", BYTES);
    const good = path.join(mount, RELATIVE);
    const wrong = path.join(mount, "wrong.jpg");
    const denied = path.join(mount, "denied.jpg");
    const tooSmall = path.join(mount, "too-small.jpg");
    writeFileSync(wrong, "x".repeat(22));
    writeFileSync(denied, BYTES);
    writeFileSync(tooSmall, "short");
    writeFileSync(path.join(mount, "never.jpg"), BYTES);
    symlinkSync(outside, path.join(mount, "escape"), process.platform === "win32" ? "junction" : "dir");
    const unsafe = [
      path.join(outside, RELATIVE), "../outside/" + RELATIVE, "C:relative.jpg",
      RELATIVE + ":stream", "\\\\server\\share\\pano.jpg", "escape/" + RELATIVE,
    ].map(path => ({ ...location, path }));
    const corrupt = { ...location, path: "wrong.jpg" };
    const permissionDenied = { ...location, path: "denied.jpg" };
    const missing = { ...location, path: "missing.jpg" };
    const wrongSize = { ...location, path: "too-small.jpg" };
    fixture.configure([...unsafe, permissionDenied, missing, wrongSize, corrupt, location, { ...location, path: "never.jpg" }]);
    fixture.mountTable([[mount, VOLUME_ID]]);

    const result = await fixture.run("blob", "read", HEX, "--to", "selected", "--size", "22");
    expect(result.exitCode).toBe(0);
    expect(result.envelope.data).toMatchObject({ location, size: 22 });
    expect(attemptsOfKind(result.envelope, "volume")).toMatchObject([
      ...unsafe.map(location => ({ location, status: "invalid_location" })),
      { location: permissionDenied, status: "forbidden", reason: expect.stringContaining("fixture denied read") },
      { location: missing, status: "missing" },
      { location: wrongSize, status: "corrupt", reason: expect.stringContaining("Size mismatch") },
      { location: corrupt, status: "corrupt", reason: expect.stringContaining("SHA-256 mismatch") },
    ]);
    expect(readFileSync(path.join(fixture.dir, "selected"), "utf8")).toBe(BYTES);
    expect(openedSourcePaths(fixture.log, mount).map(([file]) => file)).toEqual([denied, tooSmall, wrong, good]);
    expect(openedSourcePaths(fixture.log, outside)).toEqual([]);
    expect(fixture.requests).toEqual([]);
  } finally {
    await fixture.close();
  }
});
