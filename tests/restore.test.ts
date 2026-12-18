import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { CliEnvelopeSchema, type WpkgExitCode } from "../src/schemas/cli.ts";
import { DraftCreateResultSchema, SealResultSchema } from "../src/schemas/draft.ts";
import { publicationFixture, managed } from "./fixtures/publication.ts";
import { snapshot, type PortableCli } from "./fixtures/portable.ts";

const cli = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");
const project = "风场 试算";
const name = "2026-12-18-restore";
const restore = ["case", "restore", name, "--project", project];
const opened = z.object({ caseDir: z.string(), status: z.string(), records: z.array(z.object({
  pkgId: z.string(), recordId: z.string(), role: z.string(), dirName: z.string(),
  origin: z.object({ hostId: z.string(), project: z.string(), case: z.string(), dirName: z.string() }),
  inputs: z.array(z.object({ slot: z.string(), pkgId: z.string(), recordId: z.string(), hostId: z.string(), path: z.string().optional() })),
})) });

interface Machine {
  tmp: string;
  config: string;
  env: Record<string, string | undefined>;
}

/** Preload instruments OS-facing actions in the CLI child; no Package implementation is imported. */
async function instrumented(machine: Machine, args: string[], preload: string, exit: WpkgExitCode | "interrupted" = 0) {
  const hook = path.join(machine.tmp, "observe.mjs");
  fs.writeFileSync(hook, `import fs from 'node:fs'; import path from 'node:path';\n${preload}`);
  const child = Bun.spawn([process.execPath, "--preload", hook, cli, ...args, "--config", machine.config, "--json"], {
    cwd: machine.tmp, env: machine.env, stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(stdout + stderr).not.toMatch(/fixture-(read|write)-(key|secret)|Credential=|Signature=/);
  expect(code, `${args.join(" ")}\n${stdout}\n${stderr}`).toBe(exit === "interrupted" ? 87 : exit);
  if (exit === "interrupted") return;
  const result = CliEnvelopeSchema.parse(JSON.parse(stdout));
  expect(result.exitCode).toBe(exit);
  return result;
}

function draft(machine: PortableCli, dir: string, slug: string, input: string, file: string, script: string, role = "build") {
  const created = DraftCreateResultSchema.parse(machine.run(dir, ["pkg", "draft", "new", slug, "--role", role, "--mode", "scripted"]).data);
  fs.writeFileSync(path.join(created.draftDir, "scripts", `${slug}.mjs`), `import fs from 'node:fs';
    const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, 'utf8'));
    const value = Number(fs.readFileSync(ctx.inputs.selected.resolved_path, 'utf8'));
    ${script}`);
  fs.writeFileSync(path.join(created.draftDir, "spec.yaml"), JSON.stringify({ schema: "workdir-pkg-spec/v5", role,
    inputs: { selected: { pkg: input, path: file } }, params: {}, impl: { mode: "scripted",
      runtime: { kind: "system", name: "bun", version: Bun.version }, externals: [{ name: "bun", assumed: "pure" }],
      entrypoint: ["bun", `scripts/${slug}.mjs`] } }));
  return created;
}

function originalFiles(dir: string) {
  const bytes = new Map<string, Buffer>();
  for (const name of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const file = path.join(dir, name);
    if (fs.statSync(file).isFile()) bytes.set(name, fs.readFileSync(file));
  }
  return bytes;
}

test("cold cross-host recovery verifies every selected and indirect byte, executes only the new downstream, and survives a lost opening reply", async () => {
  using s3 = await publicationFixture();
  using origin = s3.machine("asus", true);
  using worker = s3.machine("e14", true);
  using receiver = s3.machine("mini", false);
  const sourceDir = origin.create("weather");
  const input = "气象 资料/风速.txt";
  const source = origin.ingest(sourceDir, "raw", { [input]: "40\n", "notes.txt": "unselected\r\n", "README.md": "# Output\n" });
  const sourceRef = origin.pin(sourceDir, source.pkgId);
  await origin.runRemote(sourceDir, ["pkg", "push", source.pkgId]);
  const work = opened.parse((await worker.runRemote(worker.tmp, [...restore, "--record", sourceRef.join(",")])).data).caseDir;
  const marker = path.join(receiver.tmp, "old-execution");
  const stop = `${marker}.stop`;
  const guard = `if (fs.existsSync(${JSON.stringify(stop)})) { fs.appendFileSync(${JSON.stringify(marker)}, 'old'); process.exit(77); }`;
  const buildDraft = draft(worker, work, "historical", source.pkgId, input, `${guard}
    const delta = Number(fs.readFileSync(ctx.config_dir + '/offset', 'utf8'));
    fs.writeFileSync(ctx.out_dir + '/answer.txt', String(value + delta));
    fs.writeFileSync(ctx.out_dir + '/副本.txt', String(value + delta));
    fs.writeFileSync(ctx.out_dir + '/other.txt', 'unselected\\r\\n');`);
  fs.writeFileSync(path.join(buildDraft.draftDir, "config", "offset"), "2");
  fs.writeFileSync(path.join(buildDraft.draftDir, "README.md"), "Original body\r\n```md\r\n# Example\r\n```\r\n");
  const build = SealResultSchema.parse(worker.run(work, ["pkg", "seal", buildDraft.draftId]).data);
  const reviewDraft = draft(worker, work, "review", build.pkgId, "answer.txt", `${guard}
    fs.writeFileSync(ctx.out_dir + '/review.txt', value === 42 ? 'pass' : 'fail');`, "verify");
  const review = SealResultSchema.parse(worker.run(work, ["pkg", "seal", reviewDraft.draftId]).data);
  const buildRef = worker.pin(work, build.pkgId);
  const reviewRef = worker.pin(work, review.pkgId);
  await worker.runRemote(work, ["pkg", "push", review.pkgId]);
  const expected = new Map([source, build, review].map(item => [item.pkgId, originalFiles(item.storeDir)]));
  fs.renameSync(origin.root, path.join(origin.tmp, "offline"));
  fs.renameSync(worker.root, path.join(worker.tmp, "offline"));
  fs.writeFileSync(stop, "do not replay");
  const trace = path.join(receiver.tmp, "processes.jsonl");
  const audit = `for (const key of ['spawn','spawnSync']) {
    const original = Bun[key];
    Bun[key] = (command, ...args) => {
      fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(command.cmd ?? command) + '\\n');
      return original(command, ...args);
    };
  }`;
  const args = [...restore, "--record", ["e14", ...reviewRef].join(","), "--record", buildRef.join(",")];
  const target = path.join(receiver.root, project, name);
  expect(fs.existsSync(receiver.root)).toBe(false);
  s3.requests.length = 0;
  const observed: boolean[] = [];
  s3.faults.intercept = () => { observed.push(fs.existsSync(target)); return undefined; };
  const result = opened.parse((await instrumented(receiver, args, audit))?.data);
  expect(result.status).toBe("opened");
  expect(result.caseDir).toBe(target);
  expect(observed.length).toBeGreaterThan(0);
  expect(observed.every(exists => !exists)).toBe(true);
  expect(s3.requests.every(req => req.identity === "reader" && ["HEAD", "GET"].includes(req.method))).toBe(true);
  expect(fs.existsSync(trace)).toBe(false);
  expect(fs.existsSync(marker)).toBe(false);
  expect(result.records.map(row => row.recordId).sort()).toEqual([sourceRef[1], buildRef[1], reviewRef[1]].sort());
  for (const row of result.records) {
    expect(originalFiles(path.join(target, "store", row.dirName))).toEqual(expected.get(row.pkgId)!);
    const parent = row.role === "build" ? sourceRef : buildRef;
    expect(row.origin.hostId).toBe(row.role === "source" ? "asus" : "e14");
    expect(row.inputs).toEqual(row.role === "source" ? [] : [{ slot: "selected", hostId: row.role === "build" ? "asus" : "e14",
      pkgId: parent[0], recordId: parent[1], path: row.role === "build" ? input : "answer.txt" }]);
  }
  s3.disconnect();
  const before = snapshot(target);
  expect(opened.parse(receiver.run(receiver.tmp, args, 0).data).status).toBe("already_open");
  expect(snapshot(target)).toEqual(before);
  receiver.run(target, ["case", "doctor"]);
  const bad = draft(receiver, target, "invalid", review.pkgId, "review.txt", "process.exit(90);");
  expect(receiver.run(target, ["pkg", "seal", bad.draftId], 2).error?.code).toBe("VERIFY_TERMINAL_LEAF_VIOLATION");
  const fresh = draft(receiver, target, "fresh", build.pkgId, "answer.txt", `fs.writeFileSync(ctx.out_dir + '/new.txt', String(value * 3));`);
  const hook = path.join(receiver.tmp, "observe.mjs");
  const next = SealResultSchema.parse(receiver.run(target, ["pkg", "seal", fresh.draftId], 0, hook).data);
  expect(fs.readFileSync(path.join(next.storeDir, "out", "new.txt"), "utf8")).toBe("126");
  expect(fs.readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([["bun", "scripts/fresh.mjs"]]);
  expect(fs.existsSync(marker)).toBe(false);
  const dir = path.join(target, "store", build.dirName, "out");
  const first = path.join(dir, "answer.txt"), other = path.join(dir, "副本.txt");
  for (const file of [first, other]) {
    expect(fs.statSync(file).nlink).toBe(1);
    expect(fs.statSync(file).mode & 0o222).toBe(0);
  }
  fs.chmodSync(other, 0o644);
  fs.writeFileSync(other, "00");
  expect(fs.readFileSync(first, "utf8")).toBe("42");
  expect(fs.statSync(first).mode & 0o222).toBe(0);
  const damaged = receiver.run(receiver.tmp, args, 4).error;
  expect(damaged?.code).toBe("RECORD_INVALID_PACKAGE");
  expect(JSON.stringify(damaged?.details)).toContain("副本.txt");
  expect(fs.readFileSync(other, "utf8")).toBe("00");
}, 60_000);

test.skipIf(!Bun.which("python"))("preserve original self-check script and recorded stdout without rerunning it", async () => {
  using s3 = await publicationFixture();
  using writer = s3.machine("asus", true);
  using reader = s3.machine("e14", false);
  const dir = writer.create("checked");
  const source = writer.ingest(dir, "one", { "x.txt": "4" });
  const created = draft(writer, dir, "checked", source.pkgId, "x.txt", "fs.writeFileSync(ctx.out_dir + '/v.txt', '4');");
  const trap = path.join(reader.tmp, "check-count");
  fs.writeFileSync(path.join(created.draftDir, "check.py"), `from pathlib import Path\np = Path(${JSON.stringify(trap)})\np.open('x').write('once')\nprint('measured four')\n`);
  const build = SealResultSchema.parse(writer.run(dir, ["pkg", "seal", created.draftId]).data);
  expect(build.manifest.self_check?.stdout_tail).toContain("measured four");
  const pair = writer.pin(dir, build.pkgId);
  await writer.runRemote(dir, ["pkg", "push", build.pkgId]);
  const result = opened.parse((await reader.runRemote(reader.tmp, [...restore, "--record", pair.join(",")])).data);
  expect(originalFiles(path.join(result.caseDir, "store", build.dirName))).toEqual(originalFiles(build.storeDir));
  expect(fs.readFileSync(trap, "utf8")).toBe("once");
}, 30_000);

test("missing, denied, offline and wrong bytes remain distinct; a partial download stays private and can be reused only after rehashing", async () => {
  using s3 = await publicationFixture();
  using writer = s3.machine("asus", true);
  using reader = s3.machine("e14", false);
  const dir = writer.create("partial");
  const source = writer.ingest(dir, "raw", { "a.txt": "first", "b.txt": "second" });
  const pair = writer.pin(dir, source.pkgId);
  await writer.runRemote(dir, ["pkg", "push", source.pkgId]);
  const args = [...restore, "--record", ["asus", ...pair].join(",")];
  const target = path.join(reader.root, project, name);
  const keys = [...s3.objects.keys()].filter(k => k.startsWith(`${managed}/`));
  const firstKey = keys.find(k => s3.objects.get(k)!.toString() === "first")!;
  const lastKey = keys.find(k => s3.objects.get(k)!.toString() === "second")!;
  const bytes = s3.objects.get(lastKey)!;
  s3.requests.length = 0;
  const hook = `const get = globalThis.fetch;
    globalThis.fetch = (request, ...rest) => {
      if ((request.url ?? request).endsWith(${JSON.stringify(lastKey)})) process.exit(87);
      return get(request, ...rest);
    };`;
  await instrumented(reader, args, hook, "interrupted");
  expect(fs.existsSync(target)).toBe(false);
  for (const [status, reason] of [[403, "forbidden"], [503, "unavailable"], [404, "missing"]] as const) {
    s3.faults.intercept = req => req.path === lastKey ? status : undefined;
    const failed = await reader.runRemote(reader.tmp, args, 3);
    expect(JSON.stringify(failed.error?.details)).toContain(`"status":"${reason}"`);
    expect(JSON.stringify(failed.error?.details)).toContain("b.txt");
    expect(fs.existsSync(target)).toBe(false);
  }
  delete s3.faults.intercept;
  s3.objects.set(lastKey, Buffer.from("xxxxxx"));
  const corrupt = await reader.runRemote(reader.tmp, args, 4);
  expect(JSON.stringify(corrupt.error?.details)).toContain('"status":"corrupt"');
  const stage = z.object({ stage: z.string() }).parse(corrupt.error?.details).stage;
  expect(path.relative(reader.root, stage).startsWith("..")).toBe(true);
  expect(fs.existsSync(target)).toBe(false);
  const first = fs.readdirSync(stage).map(p => path.join(stage, p)).find(p =>
    fs.statSync(p).isFile() && fs.readFileSync(p, "utf8") === "first")!;
  fs.writeFileSync(first, "other");
  s3.objects.set(lastKey, bytes);
  expect((await reader.runRemote(reader.tmp, args, 3)).error?.message).toContain("Staged bytes");
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.readFileSync(first, "utf8")).toBe("other");
  fs.renameSync(first, path.join(stage, "quarantined"));
  const result = opened.parse((await reader.runRemote(reader.tmp, args)).data);
  expect(originalFiles(path.join(result.caseDir, "store", source.dirName))).toEqual(originalFiles(source.storeDir));
  expect(fs.readFileSync(path.join(stage, "quarantined"), "utf8")).toBe("other");
  expect(s3.requests.filter(req => req.path === firstKey && req.method === "GET")).toHaveLength(2);
  expect(s3.requests.every(req => req.identity === "reader")).toBe(true);
}, 30_000);

test("verification interruption, ENOSPC and a racing empty directory leave existing Cases and occupants untouched", async () => {
  using s3 = await publicationFixture();
  using writer = s3.machine("asus", true);
  using reader = s3.machine("e14", false);
  const dir = writer.create("restore");
  const source = writer.ingest(dir);
  const ref = writer.pin(dir, source.pkgId);
  await writer.runRemote(dir, ["pkg", "push", source.pkgId]);
  const args = [...restore, "--record", ref.join(",")];
  const other = reader.create("unrelated", project);
  const before = snapshot(other);
  const target = path.join(reader.root, project, name);
  await instrumented(reader, args, `const read = fs.readFileSync;
    fs.readFileSync = (file, ...rest) => {
      if (typeof file === 'string' && path.basename(file) === 'spec.yaml') process.exit(87);
      return read(file, ...rest);
    };`, "interrupted");
  expect(fs.existsSync(target)).toBe(false);
  const failed = await instrumented(reader, args, `const write = fs.writeFileSync;
    fs.writeFileSync = (file, ...rest) => {
      if (typeof file === 'string' && path.basename(file) === 'spec.yaml') throw Object.assign(new Error('disk full'), {code:'ENOSPC'});
      return write(file, ...rest);
    };`, 4);
  expect(failed?.error?.details?.reason).toBe("ENOSPC");
  expect(fs.existsSync(target)).toBe(false);
  const conflict = await instrumented(reader, args, `const mkdir = fs.mkdirSync;
    fs.mkdirSync = (dir, ...rest) => {
      const result = mkdir(dir, ...rest);
      if (dir === ${JSON.stringify(path.dirname(target))}) mkdir(${JSON.stringify(target)});
      return result;
    };`, 3);
  expect(conflict?.error?.message).toContain("occupied");
  expect(fs.readdirSync(target)).toEqual([]);
  fs.writeFileSync(path.join(target, "keep"), "not yours");
  const occupied = snapshot(target);
  await reader.runRemote(reader.tmp, args, 3);
  expect(snapshot(target)).toEqual(occupied);
  fs.renameSync(target, path.join(reader.tmp, "preserved"));
  await instrumented(reader, args, `process.stdout.write = () => {
    if (fs.existsSync(${JSON.stringify(target)})) process.exit(87);
    process.exit(88);
  };`, "interrupted");
  const afterOpen = snapshot(target);
  const resumed = opened.parse((await reader.runRemote(reader.tmp, args)).data);
  expect(resumed.status).toBe("already_open");
  expect(snapshot(target)).toEqual(afterOpen);
  expect(resumed.caseDir).toBe(target);
  expect(originalFiles(path.join(target, "store", source.dirName))).toEqual(originalFiles(source.storeDir));
  expect(snapshot(other)).toEqual(before);
}, 30_000);

test("reject an illegal destination or directory alias before transfer, and preserve both chains on a same-ID fork", async () => {
  using s3 = await publicationFixture();
  using writer = s3.machine("asus", true);
  using reader = s3.machine("e14", false);
  const one = writer.create("left"), two = writer.create("right");
  const source = writer.ingest(one, "a", { "x": "7" });
  const build = writer.seal(one, "result", source.pkgId, "x");
  const left = writer.pin(one, build.pkgId);
  const rightSource = writer.ingest(two, "b", { "x": "7" });
  const right = writer.pin(two, rightSource.pkgId);
  expect(rightSource.pkgId).toBe(source.pkgId);
  await writer.runRemote(one, ["pkg", "push", build.pkgId]);
  await writer.runRemote(two, ["pkg", "push", rightSource.pkgId]);
  const args = [...restore, "--record", left.join(","), "--record", right.join(",")];
  s3.requests.length = 0;
  await reader.runRemote(reader.tmp, args.map(v => v === project ? "../escape" : v), 2);
  await reader.runRemote(reader.tmp, args.map(v => v === name ? "2026-02-31-task" : v), 2);
  await reader.runRemote(reader.tmp, [...restore, "--record", left[0]], 2);
  const outside = fs.mkdtempSync(path.join(reader.tmp, "outside-"));
  fs.mkdirSync(reader.root);
  const linked = path.join(reader.root, project);
  fs.symlinkSync(outside, linked, process.platform === "win32" ? "junction" : "dir");
  await reader.runRemote(reader.tmp, args, 3);
  expect(fs.readdirSync(outside)).toEqual([]);
  expect(s3.requests).toEqual([]);
  fs.unlinkSync(linked);
  const conflict = await reader.runRemote(reader.tmp, args, 3);
  const detail = JSON.stringify(conflict.error?.details);
  for (const token of [left[1], "selected", right[1], source.pkgId]) expect(detail).toContain(token);
  expect(fs.existsSync(path.join(linked, name))).toBe(false);
  expect(s3.requests.some(req => req.path.startsWith(`${managed}/`))).toBe(false);
  await reader.runRemote(reader.tmp, [...restore, "--record", right.join(",")], 3);
  expect(fs.existsSync(path.join(linked, name))).toBe(false);
}, 30_000);

test("a shared input does not collapse divergent Build outputs into one Case", async () => {
  using s3 = await publicationFixture();
  using writer = s3.machine("asus", true);
  using reader = s3.machine("e14", false);
  const first = writer.create("a");
  const second = writer.create("b");
  const source = writer.ingest(first, "common", { "seed": "1" });
  writer.run(second, ["case", "copy", source.pkgId, "--from-case", first]);
  const choice = path.join(writer.tmp, "choice");
  const refs = [];
  for (const [dir, value] of [[first, "a"], [second, "b"]] as const) {
    fs.writeFileSync(choice, value);
    const build = draft(writer, dir, "variant", source.pkgId, "seed", `
      fs.writeFileSync(ctx.out_dir + '/common.txt', 'same');
      fs.copyFileSync(${JSON.stringify(choice)}, ctx.out_dir + '/other.txt');`);
    const result = SealResultSchema.parse(writer.run(dir, ["pkg", "seal", build.draftId]).data);
    refs.push(writer.pin(dir, result.pkgId));
    await writer.runRemote(dir, ["pkg", "push", result.pkgId]);
  }
  expect(refs[0]![0]).toBe(refs[1]![0]);
  const conflict = await reader.runRemote(reader.tmp, [...restore, ...refs.flatMap(ref => ["--record", ref.join(",")])], 3);
  expect(conflict.error?.code).toBe("PACKAGE_RESULT_CONFLICT");
  expect(conflict.error?.message).toContain("other.txt");
  for (const [, recordId] of refs) expect(conflict.error?.message).toContain(recordId);
  expect(fs.existsSync(path.join(reader.root, project, name))).toBe(false);
}, 30_000);

test.skipIf(process.platform !== "linux")("case-insensitive parent collisions are rejected even on a case-sensitive native volume", async () => {
  using s3 = await publicationFixture();
  using writer = s3.machine("asus", true);
  using reader = s3.machine("e14", false);
  const dir = writer.create("collision");
  const source = writer.ingest(dir, "raw", { "Data/a": "first", "data/b": "second" });
  const pair = writer.pin(dir, source.pkgId);
  await writer.runRemote(dir, ["pkg", "push", source.pkgId]);
  const failed = await reader.runRemote(reader.tmp, [...restore, "--record", pair.join(",")], 3);
  expect(failed.error?.message).toContain("colliding");
  expect(fs.existsSync(path.join(reader.root, project, name))).toBe(false);
}, 20_000);

const secondVolume = process.env.WPKG_TEST_SECOND_VOLUME ?? (process.platform === "linux" ? "/dev/shm" : "");
test.skipIf(!path.isAbsolute(secondVolume) || !fs.existsSync(secondVolume) ||
  fs.statSync(secondVolume).dev === fs.statSync(os.tmpdir()).dev)("native cross-device receiver obtains independent files on its own volume", async () => {
  using s3 = await publicationFixture();
  using writer = s3.machine("asus", true);
  using reader = s3.machine("e14", false);
  const dir = writer.create("volume");
  const source = writer.ingest(dir, "raw", { "中文 a.txt": "same", "中文 b.txt": "same" });
  const pair = writer.pin(dir, source.pkgId);
  await writer.runRemote(dir, ["pkg", "push", source.pkgId]);
  const temp = fs.mkdtempSync(path.join(secondVolume, "wpkg-restore-"));
  try {
    const root = path.join(temp, "工作 根");
    fs.writeFileSync(reader.config, JSON.stringify({ ...reader.options, defaultRoot: root }));
    const data = opened.parse((await reader.runRemote(reader.tmp, [...restore, "--record", pair.join(",")])).data);
    expect(data.caseDir).toBe(path.join(root, project, name));
    const target = path.join(data.caseDir, "store", source.dirName);
    expect(originalFiles(target)).toEqual(originalFiles(source.storeDir));
    for (const name of ["中文 a.txt", "中文 b.txt"]) {
      const stat = fs.statSync(path.join(target, "out", name));
      expect(stat.dev).not.toBe(fs.statSync(source.storeDir).dev);
      expect(stat.nlink).toBe(1);
      expect(stat.mode & 0o222).toBe(0);
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}, 20_000);
