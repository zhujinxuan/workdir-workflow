import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { DeliverResultSchema, DeliveryYamlSchema, DispatchResultSchema, PackDeliveryResultSchema } from "../src/schemas/delivery.ts";
import { DraftCreateResultSchema, SealResultSchema } from "../src/schemas/draft.ts";
import { DispatchReportSchema } from "../src/schemas/dispatch.ts";
import { portableFixture } from "./fixtures/portable.ts";

const send = ["--channel", "email", "--operator", "Alice", "--recipient", "张工", "--subject", "East layout"];
const dispatch = ["project", "dispatch"];
const at = "2025-05-03T16:11:10+08:00";
const evidence = ["--sent-at", at, "--event", "account:msg-1"];
const reports = z.object({ nasAvailable: z.boolean(), problems: z.array(z.string()), reports: z.array(z.object({
  key: z.string(), digest: z.string(), storage: z.string(), safeToShutdownForReport: z.boolean(), report: DispatchReportSchema,
  problem: z.string().optional(), booking: z.object({ folderName: z.string(), dispatchId: z.string(), recordedAt: z.string() }).optional(),
})) });
const sha = (data: string | Buffer) => `sha256:${createHash("sha256").update(data).digest("hex")}`;
const subset = [{ path: "figures/one.txt", sha256: sha("one") }];
const checks = ["--writers-stopped", "--writeback-drained", "--direct-verified"];

function setup(resources: DisposableStack) {
  const f = resources.use(portableFixture({ hostId: "asus" }));
  const nas = path.join(f.tmp, "nas");
  const shared = { root: nas, authority: "asus" };
  fs.writeFileSync(f.config, JSON.stringify({ defaultRoot: f.root, hostId: "asus", projectSync: shared }));
  const dir = f.create("authority");
  const raw = f.ingest(dir);
  const draft = DraftCreateResultSchema.parse(f.run(dir, ["pkg", "draft", "new", "layout", "--role", "build", "--mode", "scripted"]).data);
  fs.writeFileSync(path.join(draft.draftDir, "scripts", "layout.mjs"), `import fs from 'node:fs';
    const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, 'utf8'));
    fs.appendFileSync(${JSON.stringify(f.audit)}, 'build\\n');
    fs.mkdirSync(ctx.out_dir + '/figures');
    fs.writeFileSync(ctx.out_dir + '/figures/one.txt', 'one');
    fs.writeFileSync(ctx.out_dir + '/two.txt', 'two');`);
  fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), JSON.stringify({ schema: "workdir-pkg-spec/v5", role: "build",
    inputs: { source: { pkg: raw.pkgId } }, params: {}, impl: { mode: "scripted", runtime: { kind: "system", name: "bun", version: Bun.version }, entrypoint: ["bun", "scripts/layout.mjs"] } }));
  const build = SealResultSchema.parse(f.run(dir, ["pkg", "seal", draft.draftId]).data);
  const delivery = DeliverResultSchema.parse(f.run(dir, ["project", "deliver", build.pkgId, "--slug", "east"]).data);
  const folder = delivery.folderName;
  const project = path.dirname(dir);
  const recordId = z.object({ recordId: z.string() }).parse(f.run(dir, ["pkg", "verify", `delivery:${folder}`, ...checks]).data).recordId;
  const buildArgs = ["--build", build.pkgId, "--record", recordId, "--origin", "asus"];
  const report = (id: string, ...more: string[]) => [...dispatch, "report", ...send, "--id", id, ...buildArgs, ...more];
  const existing = (id: string, ...more: string[]) => report(id, "--delivery", folder, "--files", JSON.stringify(subset), ...more);
  const ledger = (name = folder) => DeliveryYamlSchema.parse(YAML.parse(fs.readFileSync(path.join(project, "deliveries", name, "delivery.yaml"), "utf8")));
  const reconcile = (...args: string[]) => reports.parse(f.run(dir, [...dispatch, "reconcile", ...args]).data).reports;
  return { ...f, dir, project, nas, shared, build, recordId, folder, report, existing, ledger, reconcile, delivery };
}

test("offline original, independent NAS read before booking, dropped ledger reply and cross-host event retry", () => {
  using resources = new DisposableStack();
  const a = setup(resources);
  using e = portableFixture({ hostId: "e14", projectSync: a.shared });
  const dir = e.create("executor");
  const args = a.existing("r1", ...evidence);
  const saved = reports.parse(e.run(dir, args).data).reports[0]!;
  expect(saved).toMatchObject({ key: "e14:r1", storage: "local-only", safeToShutdownForReport: false,
    report: { project: "sample", delivery: a.folder, build: { pkgId: a.build.pkgId, recordId: a.recordId, hostId: "asus" },
      facts: { channel: "email", recipient: "张工", operator: "Alice", subject: "East layout", files: subset, sent_at: at, time_basis: "exact" } } });
  expect(reports.parse(e.run(dir, args).data).reports).toEqual([saved]);
  expect(reports.parse(e.run(dir, [...dispatch, "list"]).data).reports).toEqual([saved]);
  expect(fs.existsSync(a.nas)).toBe(false);
  expect(fs.existsSync(path.join(path.dirname(dir), "deliveries"))).toBe(false);
  fs.mkdirSync(a.nas);
  expect(reports.parse(e.run(dir, [...dispatch, "sync"]).data).reports[0]).toMatchObject({ storage: "nas-unconfirmed", safeToShutdownForReport: false });
  expect(reports.parse(a.run(a.dir, [...dispatch, "sync"]).data).reports[0]?.report).toEqual(saved.report);
  expect(reports.parse(e.run(dir, [...dispatch, "list"]).data).reports[0]).toMatchObject({ storage: "authority-read", safeToShutdownForReport: true });
  expect(a.ledger().dispatches).toEqual([]);
  const drop = path.join(a.tmp, "drop.mjs");
  fs.writeFileSync(drop, `import fs from 'node:fs'; const rename = fs.renameSync; fs.renameSync = (from, to) => {
    rename(from, to); if (String(to).endsWith('delivery.yaml')) throw Object.assign(new Error('lost reply'), { code: 'EIO' }); };`);
  const uncertain = reports.parse(a.run(a.dir, [...dispatch, "reconcile"], 0, drop).data);
  expect(uncertain.reports[0]?.problem).toContain("lost reply");
  expect(a.ledger().dispatches).toHaveLength(1);
  const retry = a.reconcile()[0]!;
  expect(retry.booking).toMatchObject({ dispatchId: "d01", folderName: a.folder });
  expect(reports.parse(e.run(dir, [...dispatch, "list"]).data).reports[0]?.booking).toEqual(retry.booking);
  expect(reports.parse(a.run(a.dir, [...dispatch, "list"]).data).reports[0]?.booking).toEqual(retry.booking);
  a.run(a.dir, a.existing("r2", ...evidence));
  expect(a.reconcile().map(item => item.booking)).toEqual([retry.booking, retry.booking]);
  expect(a.ledger().dispatches).toEqual([expect.objectContaining({ id: "d01", reports: [expect.objectContaining({ source: "e14", digest: saved.digest }),
    expect.objectContaining({ source: "asus", id: "r2" })], sent_at: at, reported_at: saved.report.facts.reported_at, recorded_at: retry.booking!.recordedAt, files: subset })]);
  a.run(a.dir, a.existing("r3", "--event", "account:msg-2", "--sent-at", at));
  a.reconcile();
  expect(a.ledger().dispatches.map(d => d.id)).toEqual(["d01", "d02"]);
  expect(fs.readFileSync(a.audit, "utf8")).toBe("build\n");
}, 30000);

test("mixed conflicts do not block verified new versions, attachment snapshots, or explicit attribution", () => {
  using resources = new DisposableStack();
  const a = setup(resources);
  const verify = a.seal(a.dir, "review", a.build.pkgId, "two.txt", "verify");
  const { recordId } = z.object({ recordId: z.string() }).parse(a.run(a.dir, ["pkg", "verify", verify.pkgId, ...checks]).data);
  const actual = [{ pkgId: verify.pkgId, recordId, hostId: "asus" }];
  const pack = PackDeliveryResultSchema.parse(a.run(a.dir, ["project", "deliver", "pack", a.folder]).data);
  expect(a.ledger().dispatches).toHaveLength(0);
  a.run(a.dir, a.report("changed", "--delivery", a.folder, "--confirmed", "--files", JSON.stringify([{ ...subset[0], sha256: sha("changed") }])));
  a.run(a.dir, a.report("guess", "--confirmed"));
  a.run(a.dir, a.existing("contradiction-a", "--event", "conflicting-event"));
  a.run(a.dir, a.existing("contradiction-b", "--event", "conflicting-event").map(value => value === "张工" ? "李工" : value));
  a.run(a.dir, a.report("unavailable", "--new-version", "wrong", "--confirmed").map(value => value === a.recordId ? sha("other") : value));
  a.run(a.dir, a.existing("mismatch", "--confirmed").map(value => value === a.recordId ? sha("fork") : value));
  a.run(a.dir, a.report("version", "--new-version", "west", "--confirmed", "--just-sent", "--bundle", pack.bundleAbsPath, "--verify", JSON.stringify(actual)));
  const result = a.reconcile();
  for (const id of ["changed", "guess", "unavailable", "mismatch", "contradiction-a", "contradiction-b"]) {
    expect(result.find(x => x.report.id === id)?.problem).toBeTruthy();
  }
  const version = result.find(x => x.report.id === "version")!;
  const folder = version.booking!.folderName;
  expect(folder).toEndWith("-west");
  expect(a.ledger(folder).build).toMatchObject({ pkg_id: a.build.pkgId, record_id: a.recordId });
  expect(a.ledger(folder).dispatches[0]).toMatchObject({ verify: actual, archive: { name: path.basename(pack.bundleAbsPath), sha256: sha(fs.readFileSync(pack.bundleAbsPath)) },
    time_basis: "approximate", sent_at: version.report.facts.reported_at });
  expect(a.ledger(folder).dispatches[0]?.files).toBeUndefined();
  expect(a.ledger().dispatches).toHaveLength(0);
  a.reconcile("--report", "asus:guess", "--delivery", a.folder, "--confirmed");
  const sent = a.ledger().dispatches;
  expect(sent).toEqual([expect.objectContaining({ sent_at: null, time_basis: "unknown" })]);
  expect(sent[0]?.verify).toBeUndefined();
  a.run(a.dir, ["project", "deliver", "attach-verify", a.folder, verify.pkgId]);
  a.reconcile();
  expect(a.ledger().dispatches).toEqual(sent);
  expect(a.ledger(folder).dispatches).toHaveLength(1);
  expect(fs.readdirSync(path.join(a.project, "deliveries")).sort()).toEqual([a.folder, folder].sort());
}, 30000);

test("shared direct registration requires proof and authority; legacy dates are never promoted to evidence", () => {
  using resources = new DisposableStack();
  const a = setup(resources);
  using e = portableFixture({ hostId: "e14", projectSync: a.shared });
  const dir = e.create("executor");
  const direct = [...dispatch, a.folder, ...send];
  expect(e.run(dir, [...direct, "--confirmed"], 3).error?.code).toBe("PROJECT_AUTHORITY_REQUIRED");
  expect(e.run(dir, [...dispatch, "reconcile"], 3).error?.code).toBe("PROJECT_AUTHORITY_REQUIRED");
  a.run(a.dir, direct, 2);
  e.run(dir, a.existing("unknown"), 2);
  e.run(dir, a.existing("internal", "--handoff"), 2);
  expect(reports.parse(e.run(dir, [...dispatch, "list"]).data).reports).toEqual([]);
  const old = { id: "d08", channel: "mail", recipient: "Reviewer", operator: "Bob", sent_at: "2026-10-11T12:00:00Z", included_verify: true };
  const historical = { ...a.ledger(), dispatches: [old] };
  delete historical.build.record_id;
  fs.writeFileSync(a.delivery.deliveryYamlPath, YAML.stringify(historical));
  const result = DispatchResultSchema.parse(a.run(a.dir, [...direct, ...evidence]).data);
  expect(result.dispatch.id).toBe("d09");
  a.run(a.dir, [...direct, ...evidence]);
  expect(a.ledger().dispatches).toEqual([old, result.dispatch]);
  expect(result.dispatch).toMatchObject({ sent_at: at, time_basis: "exact", event: "account:msg-1" });
  a.run(a.dir, [...direct, "--confirmed", "--files", JSON.stringify([{ path: "two.txt", sha256: sha("replacement") }])], 3);
  expect(a.ledger().dispatches).toHaveLength(2);
}, 30000);

test("similar facts are not merge authority; explicit merge retains both originals and a separately confirmed resend", () => {
  using resources = new DisposableStack();
  const a = setup(resources);
  fs.mkdirSync(a.nas);
  using e = portableFixture({ hostId: "e14", projectSync: a.shared });
  const dir = e.create("executor");
  const identical = ["--confirmed", "--sent-at", at];
  a.run(a.dir, a.existing("first", ...identical));
  a.reconcile();
  e.run(dir, a.existing("same", ...identical));
  expect(a.reconcile().find(x => x.key === "e14:same")?.problem).toContain("Possible cross-host duplicate");
  a.reconcile("--report", "e14:same", "--delivery", a.folder, "--merge", "d01", "--confirmed");
  expect(a.ledger().dispatches[0]?.reports?.map(link => link.id)).toEqual(["first", "same"]);
  e.run(dir, a.existing("resend", ...identical));
  a.reconcile("--report", "e14:resend", "--delivery", a.folder, "--confirmed");
  e.run(dir, a.existing("resend", "--confirmed", "--just-sent"));
  const conflicts = a.reconcile().filter(x => x.key === "e14:resend");
  expect(conflicts).toHaveLength(2);
  expect(conflicts.every(x => x.problem?.includes("Conflicting originals"))).toBe(true);
  expect(a.ledger().dispatches.map(d => d.id)).toEqual(["d01", "d02"]);
}, 30000);
