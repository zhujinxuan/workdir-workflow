import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { CliEnvelopeSchema, type WpkgExitCode } from "../src/schemas/cli.ts";
import { portableFixture, snapshot } from "./fixtures/portable.ts";
import { base, managed, packages, publicationFixture } from "./fixtures/publication.ts";
import { createRemovableMirrorFixture, mountOptions } from "./fixtures/removable-mirror.ts";

const cli = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");
const proof = z.object({ path: z.string() });
const result = z.object({ backupId: z.string(), records: z.array(z.object({ archive: proof, commit: proof.optional(), repairs: z.array(proof) })) });
function attach(machine: { config: string; tmp: string; env: Record<string, string | undefined> }) {
  const disk = createRemovableMirrorFixture(machine.tmp);
  const uuid = disk.mirrors.removableHdds[0]!.mirror_uuid;
  const config = JSON.parse(fs.readFileSync(machine.config, "utf8"));
  fs.writeFileSync(machine.config, JSON.stringify({ ...config, mirrors: disk.mirrors }));
  async function run(args: string[], exit: WpkgExitCode = 0, options = disk.options) {
    const proc = Bun.spawn([process.execPath, "--preload", options.preload, cli, ...args, "--config", machine.config, "--json"],
      { cwd: machine.tmp, env: { ...machine.env, ...options.env }, stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(out + err).not.toMatch(/fixture-(read|write)-(key|secret)|Signature=/);
    expect(code, `${args.join(" ")}\n${out}\n${err}`).toBe(exit);
    const response = CliEnvelopeSchema.parse(JSON.parse(out));
    expect(response.exitCode).toBe(exit);
    return response;
  }
  return { ...disk, uuid, run, backup: (dir: string, id: string) => ["pkg", "backup", id, "--case", dir, "--mirror", uuid],
    verify: (id: string) => ["pkg", "backup", id, "--verify-only", "--mirror", uuid],
    metadata: (entry: { path: string }) => path.join(disk.mountRoot, "wpkg-packages", entry.path) };
}
function blob(root: string, digest: string) {
  const hex = digest.slice(7);
  return path.join(root, "sha256", hex.slice(0, 2), hex.slice(2, 4), hex);
}

test("offline Source: only the named OS volume and marker qualify, no queued writes; immutable union and conflict retention", async () => {
  using machine = portableFixture({ hostId: "asus" });
  const dir = machine.create("field");
  const source = machine.ingest(dir, "weather", { "wind.csv": "8.2\n" });
  const disk = attach(machine);
  const args = disk.backup(dir, source.pkgId);
  const before = snapshot(machine.root);
  const empty = snapshot(disk.mountRoot);
  await disk.run(args.slice(0, -2), 2);
  for (const mounts of [[], [{ mountRoot: disk.mountRoot, uuid: crypto.randomUUID() }]]) {
    const absent = await disk.run(args, 3, mountOptions(machine.tmp, mounts));
    expect(absent.error).toMatchObject({ code: "BACKUP_DISK_UNAVAILABLE", details: { status: "incomplete", mirror: disk.uuid,
      unfinished: [expect.objectContaining({ pkgId: source.pkgId })] } });
  }
  expect(snapshot(disk.mountRoot)).toEqual(empty);
  const marker = path.join(disk.mountRoot, ".wpkg-mirror.json");
  const original = fs.readFileSync(marker);
  fs.writeFileSync(marker, JSON.stringify({ mirror_uuid: crypto.randomUUID() }));
  await disk.run(args, 3);
  expect(fs.readdirSync(disk.mountRoot)).toEqual([".wpkg-mirror.json"]);
  fs.writeFileSync(marker, original);
  expect(snapshot(machine.root)).toEqual(before);
  const initial = await disk.run(args);
  expect(initial.data).toMatchObject({ status: "verified", unfinished: [], mirror: disk.uuid });
  const { backupId } = result.parse(initial.data);
  const file = blob(disk.mountRoot, source.manifest.outputs[0]!.sha256);
  expect(fs.readFileSync(file, "utf8")).toBe("8.2\n");
  const first = snapshot(disk.mountRoot);
  expect((await disk.run(args)).data).toMatchObject({ backupId, copied: 0 });
  expect(snapshot(disk.mountRoot)).toEqual(first);
  expect(snapshot(machine.root)).toEqual(before);
  const other = machine.ingest(dir, "sea", { "extra": "other" });
  await disk.run(disk.backup(dir, other.pkgId));
  await disk.run(disk.verify(backupId));
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, "8.3\n");
  const conflict = snapshot(disk.mountRoot);
  for (const cmd of [args, disk.verify(backupId)]) {
    expect((await disk.run(cmd, 4)).error?.details).toMatchObject({ status: "incomplete", reason: "BACKUP_CONFLICT" });
    expect(snapshot(disk.mountRoot)).toEqual(conflict);
  }
  expect(fs.readFileSync(path.join(source.storeDir, "out", "wind.csv"), "utf8")).toBe("8.2\n");
}, 20000);

test("a pulled disk never redirects writes to a replacement; retry preserves the already copied original", async () => {
  using s3 = await publicationFixture();
  using machine = s3.machine("asus", true);
  const dir = machine.create("retry");
  const input = machine.ingest(dir, "raw", { a: "one", b: "two" });
  const disk = attach(machine);
  const args = disk.backup(dir, input.pkgId);
  const first = input.manifest.outputs[0]!.sha256;
  const pulled = path.join(machine.tmp, "pulled");
  s3.faults.intercept = request => {
    if (request.prefix?.includes(input.manifest.outputs[1]!.sha256.slice(7))) {
      fs.renameSync(disk.mountRoot, pulled);
      fs.mkdirSync(disk.mountRoot);
      fs.writeFileSync(path.join(disk.mountRoot, ".wpkg-mirror.json"), JSON.stringify({ mirror_uuid: crypto.randomUUID() }));
    }
    return undefined;
  };
  const failure = await disk.run(args, 3);
  expect(failure.error?.details).toMatchObject({ status: "incomplete", unfinished: [expect.objectContaining({ pkgId: input.pkgId })] });
  expect(fs.readdirSync(disk.mountRoot)).toEqual([".wpkg-mirror.json"]);
  const copied = fs.statSync(blob(pulled, first), { bigint: true });
  delete s3.faults.intercept;
  fs.renameSync(disk.mountRoot, path.join(machine.tmp, "wrong"));
  fs.renameSync(pulled, disk.mountRoot);
  await disk.run(args);
  expect(fs.statSync(blob(disk.mountRoot, first), { bigint: true }).ino).toBe(copied.ino);
  expect(fs.readFileSync(path.join(input.storeDir, "out", "b"), "utf8")).toBe("two");
  expect(s3.requests.every(item => item.identity === "reader" && item.method === "GET")).toBe(true);
}, 15000);

test("cold disk verifies exact Source, Build and Verify, including original publication and both repair records", async () => {
  using s3 = await publicationFixture();
  using machine = s3.machine("asus", true);
  const dir = machine.create("repair");
  const raw = machine.ingest(dir, "raw", { "a.txt": "raw", "omitted.txt": "whole package" });
  const source = machine.pin(dir, raw.pkgId);
  const build = machine.pin(dir, machine.seal(dir, "summary", source[0], "a.txt").pkgId);
  const review = machine.pin(dir, machine.seal(dir, "audit", build[0], "value.txt", "verify").pkgId);
  fs.writeFileSync(machine.audit + ".stop", "");
  const disk = attach(machine);
  const before = snapshot(disk.mountRoot);
  await disk.run(["pkg", "push", review[0], "--case", dir]);
  expect(snapshot(disk.mountRoot)).toEqual(before);
  const hex = source[1].slice(7);
  const key = `${packages}/asus/records/${hex.slice(0, 2)}/${hex}.tar.zst`;
  const original = s3.objects.get(key)!;
  const file = path.join(machine.tmp, "archive.tar.zst");
  fs.writeFileSync(file, original);
  s3.objects.set(key, Buffer.from("bad archive"));
  const repair = ["pkg", "repair", ...source, "--host", "asus", "--authorize"];
  await machine.runRemote(dir, [...repair, "--archive", "--from", file]);
  const digest = raw.manifest.outputs[0]!.sha256;
  const managedKey = [...s3.objects.keys()].find(k => k.startsWith(`${managed}/sha256/`) && k.endsWith(digest.slice(7)))!;
  s3.objects.set(managedKey, Buffer.from("bad"));
  await machine.runRemote(dir, [...repair, "--sha256", digest, "--from", path.join(raw.storeDir, "out", "a.txt")]);
  s3.requests.length = 0;
  const backup = await disk.run(disk.backup(dir, review[0]));
  const { backupId, records } = result.parse(backup.data);
  expect(s3.requests.every(request => request.identity === "reader" && request.method === "GET")).toBe(true);
  expect(fs.readFileSync(disk.metadata(records[0]!.archive)).equals(original)).toBe(true);
  const saved = records.flatMap(record => [...record.repairs, record.commit!]).map(entry => fs.readFileSync(disk.metadata(entry)));
  const permanent = [...s3.objects].filter(([key]) => key.includes("/publications/") || (key.includes("/repairs/") && key.endsWith(".json")));
  expect(permanent).toHaveLength(5);
  for (const [, bytes] of permanent) expect(saved.some(file => file.equals(bytes))).toBe(true);
  expect(fs.readFileSync(blob(disk.mountRoot, raw.manifest.outputs[1]!.sha256), "utf8")).toBe("whole package");
  expect(fs.readFileSync(machine.audit, "utf8")).toBe("summary\naudit\n");
  fs.renameSync(machine.root, path.join(machine.tmp, "isolated"));
  fs.writeFileSync(machine.config, JSON.stringify({ defaultRoot: machine.root, mirrors: disk.mirrors }));
  s3.disconnect();
  const offline = await disk.run(disk.verify(backupId));
  expect(offline.data).toMatchObject({ backupId, status: "verified", copied: 0, blobs: 3, records: [
    expect.objectContaining({ recordId: source[1] }),
    expect.objectContaining({ recordId: build[1], inputs: [expect.objectContaining({ slot: "selected", path: "a.txt", recordId: source[1] })] }),
    expect.objectContaining({ recordId: review[1], inputs: [expect.objectContaining({ recordId: build[1] })] }),
  ] });
  expect(fs.existsSync(machine.root)).toBe(false);
  fs.unlinkSync(disk.metadata(records[0]!.repairs[0]!));
  await disk.run(disk.verify(backupId), 4);
}, 30000);

test("an archive pointer alone cannot be backed up when the only original is unreadable", async () => {
  using s3 = await publicationFixture();
  using machine = s3.machine("asus", true);
  const dir = machine.create("archive");
  const photo = `${base}/photos/field.jpg`;
  const source = machine.ingest(dir, "photos", { "field.jpg": "field photo" });
  const digest = source.manifest.outputs[0]!.sha256;
  s3.objects.set(photo, Buffer.from("field photo"));
  await machine.runRemote(dir, ["blob", "register", "--backend", "rustfs", "--rel-path", "field.jpg", "--sha256", digest]);
  await machine.runRemote(dir, ["pkg", "push", source.pkgId]);
  fs.renameSync(path.join(source.storeDir, "out", "field.jpg"), path.join(machine.tmp, "old-photo"));
  fs.renameSync(blob(path.join(machine.root, ".wpkg-blobs"), digest), path.join(machine.tmp, "old-cache"));
  const disk = attach(machine);
  const cmd = disk.backup(dir, source.pkgId);
  s3.requests.length = 0;
  s3.faults.intercept = request => request.path === photo ? 403 : undefined;
  const failed = await disk.run(cmd, 3);
  expect(failed.error?.details).toMatchObject({ status: "incomplete", reason: "BLOB_NOT_VERIFIED" });
  expect(fs.existsSync(blob(disk.mountRoot, digest))).toBe(false);
  delete s3.faults.intercept;
  const { backupId } = result.parse((await disk.run(cmd)).data);
  s3.objects.delete(photo);
  await disk.run(disk.verify(backupId));
  expect(fs.readFileSync(blob(disk.mountRoot, digest), "utf8")).toBe("field photo");
  expect(s3.requests.every(request => request.identity === "reader" && request.method === "GET")).toBe(true);
}, 20000);
