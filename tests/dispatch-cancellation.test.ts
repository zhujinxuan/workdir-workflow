import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { DeliverResultSchema, DeliveryYamlSchema, PackDeliveryResultSchema } from "../src/schemas/delivery.ts";
import { portableFixture } from "./fixtures/portable.ts";

const dispatch = ["project", "dispatch"];
const send = ["--channel", "email", "--recipient", "Review group", "--operator", "Alice", "--subject", "Layout", "--confirmed"];
const verified = ["--writers-stopped", "--writeback-drained", "--direct-verified"];
const result = z.object({ reports: z.array(z.object({
  key: z.string(), digest: z.string(), problem: z.string().optional(),
  cancellation: z.object({ originalDelivery: z.string(), markedAt: z.string(), chronology: z.string(), authorizationGranted: z.boolean() }).optional(),
  booking: z.object({ folderName: z.string(), dispatchId: z.string() }).optional(),
})) });

function isolated(resources: DisposableStack) {
  const f = resources.use(portableFixture());
  const nas = path.join(f.tmp, "nas");
  const projectSync = { authority: "asus", root: nas };
  fs.writeFileSync(f.config, JSON.stringify({ defaultRoot: f.root, projectSync, hostId: "asus" }));
  const dir = f.create("review");
  const build = f.seal(dir, "report", f.ingest(dir).pkgId, "wind.csv");
  const create = (slug: string) => DeliverResultSchema.parse(f.run(dir, ["project", "deliver", build.pkgId, "--slug", slug]).data);
  const delivery = create("original");
  const folder = delivery.folderName;
  const ledger = (name = folder) => DeliveryYamlSchema.parse(YAML.parse(fs.readFileSync(path.join(delivery.projectDir, "deliveries", name, "delivery.yaml"), "utf8")));
  const recordId = z.object({ recordId: z.string() }).parse(f.run(dir, ["pkg", "verify", `delivery:${folder}`, ...verified]).data).recordId;
  const binding = ["--build", build.pkgId, "--record", recordId, "--origin", "asus"];
  const executor = resources.use(portableFixture({ hostId: "e14", projectSync }));
  const remote = executor.create("reviewer");
  const cancel = ["project", "deliver", "cancel", folder, "--reason", "Withdrawn by user", "--confirmed-unsent"];
  const report = (id: string, ...args: string[]) => executor.run(remote, [...dispatch, "report", ...send, ...binding, "--id", id, ...args]);
  const reconcile = (...args: string[]) => result.parse(f.run(dir, [...dispatch, "reconcile", ...args]).data).reports;
  return { f, dir, build, nas, delivery, create, folder, ledger, recordId, binding, executor, remote, cancel, report, reconcile };
}

test("shared cancellation checks user intent, NAS, unresolved attribution and already sent records", () => {
  using resources = new DisposableStack();
  const { f, dir, nas, cancel, folder, ledger, executor, remote, report, reconcile } = isolated(resources);
  const before = ledger();
  expect(executor.run(remote, cancel, 3).error?.code).toBe("PROJECT_AUTHORITY_REQUIRED");
  expect(f.run(dir, cancel.slice(0, -1), 2).error?.code).toBe("INVALID_USAGE");
  expect(f.run(dir, cancel, 3).error?.code).toBe("CANCEL_SYNC_INCOMPLETE");
  expect(fs.existsSync(nas)).toBe(false);
  expect(ledger()).toEqual(before);
  fs.mkdirSync(nas);
  report("ambiguous");
  expect(f.run(dir, cancel, 3).error).toMatchObject({ code: "CANCEL_PENDING_DISPATCH", details: { report: "e14:ambiguous" } });
  expect(ledger()).toEqual(before);
  expect(reconcile("--report", "e14:ambiguous", "--delivery", folder, "--confirmed")[0]?.booking?.folderName).toBe(folder);
  expect(f.run(dir, cancel, 3).error?.code).toBe("DELIVERY_ALREADY_DISPATCHED");
  expect(ledger().do_not_send).toBeUndefined();
  expect(ledger().dispatches).toHaveLength(1);
}, 30000);

test("late reports retain both chronologies; user-confirmed retries never reopen or duplicate Delivery", () => {
  using resources = new DisposableStack();
  const { f, dir, nas, cancel, delivery, folder, ledger, recordId, build, report, reconcile } = isolated(resources);
  fs.mkdirSync(nas);
  f.run(dir, cancel);
  const cancelled = ledger();
  const marked = cancelled.do_not_send!.marked_at;
  const before = new Date(Date.parse(marked) - 60000).toISOString();
  const after = new Date(Date.parse(marked) + 1).toISOString();
  const originalBytes = fs.readFileSync(delivery.deliveryYamlPath);
  const denied = () => {
    expect(f.run(dir, ["project", "deliver", "pack", folder], 3).error?.code).toBe("DELIVERY_DO_NOT_SEND");
    expect(f.run(dir, [...dispatch, folder, ...send], 3).error?.code).toBe("DELIVERY_DO_NOT_SEND");
    expect(fs.existsSync(path.join(delivery.deliveryDir, "outbound"))).toBe(false);
  };
  denied();
  report("before", "--delivery", folder, "--sent-at", before, "--event", "account:one");
  report("after", "--delivery", folder, "--sent-at", after, "--event", "account:two");
  report("unsure", "--delivery", folder);
  const pending = reconcile();
  for (const [id, order] of [["before", "sent-before-cancellation"], ["after", "sent-after-cancellation"], ["unsure", "unknown"]]) {
    const item = pending.find(x => x.key === `e14:${id}`)!;
    expect(item.cancellation).toMatchObject({ originalDelivery: folder, markedAt: marked, chronology: order, authorizationGranted: false });
    expect(item.booking).toBeUndefined();
    expect(item.problem).toContain("do-not-send");
  }
  const decide = (key: string) => ["--report", `e14:${key}`, "--confirmed", "--new-version", `late-${key}`, "--reason", "User verified channel evidence"];
  expect(reconcile(...decide("unsure")).find(x => x.key === "e14:unsure")?.problem).toContain("--sent-at");
  expect(reconcile(...decide("after").slice(0, -2)).find(x => x.key === "e14:after")?.booking).toBeUndefined();
  const replacement = new Set<string>();
  for (const [id, time] of [["before", before], ["after", after], ["unsure", before]] as const) {
    const args = [...decide(id), ...(id === "unsure" ? ["--sent-at", before] : [])];
    const booked = reconcile(...args).find(x => x.key === `e14:${id}`)!;
    const name = booked.booking!.folderName;
    expect(name).not.toBe(folder);
    replacement.add(name);
    const separate = ledger(name);
    expect(separate.build).toEqual(cancelled.build);
    expect(separate.late_report).toMatchObject({ original_delivery: folder, marked_at: marked, cancellation_reason: "Withdrawn by user",
      report_digest: booked.digest, reason: "User verified channel evidence", authorization_granted: false,
      chronology: id === "after" ? "sent-after-cancellation" : "sent-before-cancellation" });
    expect(separate.dispatches).toEqual([expect.objectContaining({ id: "d01", sent_at: time,
      build: { pkgId: build.pkgId, recordId, hostId: "asus" }, reports: [expect.objectContaining({ digest: booked.digest })] })]);
    expect(reconcile(...args).find(x => x.key === `e14:${id}`)?.booking).toEqual(booked.booking);
    expect(ledger(name)).toEqual(separate);
  }
  expect(replacement.size).toBe(3);
  expect(fs.readdirSync(path.dirname(delivery.deliveryDir)).sort()).toEqual([folder, ...replacement].sort());
  expect(reconcile().every(item => item.booking !== undefined)).toBe(true);
  denied();
  expect(fs.readFileSync(delivery.deliveryYamlPath)).toEqual(originalBytes);
}, 40000);

test("recorded Build and Verify ID drift blocks onboarding, repair and packaging before publishing evidence", () => {
  using resources = new DisposableStack();
  const { f, dir, folder, ledger, delivery, build } = isolated(resources);
  const verify = f.seal(dir, "review", build.pkgId, "value.txt", "verify");
  f.run(dir, ["project", "deliver", "attach-verify", folder, verify.pkgId, "--name", "qa"]);
  const original = ledger();
  const wrongId = `sha256:${"0".repeat(64)}`;
  const check = ["pkg", "verify", `delivery:${folder}`, ...verified];
  const pack = ["project", "deliver", "pack", folder, "--include-verify"];
  fs.writeFileSync(delivery.deliveryYamlPath, YAML.stringify({ ...original, build: { ...original.build, record_id: wrongId } }));
  expect(f.run(dir, check, 3).error?.code).toBe("RECORD_BINDING_DRIFT");
  expect(f.run(dir, pack, 3).error?.code).toBe("RECORD_BINDING_DRIFT");
  fs.writeFileSync(delivery.deliveryYamlPath, YAML.stringify({ ...original, verifications: [{ ...original.verifications[0], record_id: wrongId }] }));
  expect(f.run(dir, check).data).toMatchObject({ issues: [expect.objectContaining({ code: "RECORD_BINDING_DRIFT" })] });
  const link = path.join(delivery.deliveryDir, "verification", "qa");
  if (process.platform === "win32") fs.rmdirSync(link);
  else fs.unlinkSync(link);
  expect(f.run(dir, ["project", "repair-links"], 3).error?.code).toBe("RECORD_BINDING_DRIFT");
  expect(fs.existsSync(link)).toBe(false);
  expect(f.run(dir, pack, 3).error?.code).toBe("RECORD_BINDING_DRIFT");
  expect(fs.existsSync(path.join(delivery.deliveryDir, "outbound"))).toBe(false);
  fs.writeFileSync(delivery.deliveryYamlPath, YAML.stringify(original));
  f.run(dir, ["project", "repair-links"]);
  expect(fs.readFileSync(path.join(link, "value.txt"), "utf8")).toBe("42\n");
}, 30000);

test("Verify suggestions and conflicting titles remain proposals; attachments and retitles cannot rewrite a send", () => {
  using resources = new DisposableStack();
  const { f, dir, nas, folder, ledger, binding, build, executor, remote, recordId } = isolated(resources);
  fs.mkdirSync(nas);
  const verify = f.seal(dir, "first", build.pkgId, "value.txt", "verify");
  const review = f.seal(dir, "later", build.pkgId, "value.txt", "verify");
  const reviewId = z.object({ recordId: z.string() }).parse(f.run(dir, ["pkg", "verify", verify.pkgId, ...verified]).data).recordId;
  const attach = (ref: string, name: string) => ["project", "deliver", "attach-verify", folder, ref, "--name", name];
  f.run(dir, attach(verify.pkgId, "qa"));
  const archive = PackDeliveryResultSchema.parse(f.run(dir, ["project", "deliver", "pack", folder, "--include-verify"]).data);
  const actual = [{ hostId: "asus", pkgId: verify.pkgId, recordId: reviewId }];
  const files = [{ path: "value.txt", sha256: `sha256:${createHash("sha256").update("42\n").digest("hex")}` }];
  f.run(dir, [...dispatch, folder, ...send, "--bundle", archive.bundleAbsPath, "--verify", JSON.stringify(actual), "--files", JSON.stringify(files)]);
  const snapshot = ledger();
  expect(snapshot.dispatches[0]).toMatchObject({ files, verify: actual, archive: { sha256: archive.bundleSha256 } });
  for (const args of [attach(verify.pkgId, "remote"), ["project", "retitle", `delivery:${folder}`, "Wrong title"], ["project", "retitle", build.pkgId, "Wrong title"]]) {
    expect(executor.run(remote, args, 3).error?.code).toBe("PROJECT_AUTHORITY_REQUIRED");
  }
  const eBuild = executor.seal(remote, "other", executor.ingest(remote).pkgId, "wind.csv");
  const suggestion = executor.seal(remote, "suggestion", eBuild.pkgId, "value.txt", "verify");
  const offer = ["project", "deliver", "suggest-verify", folder, suggestion.pkgId, ...binding, "--name", "qa", "--observed-title", "Prior title"];
  expect(executor.run(remote, offer).data).toMatchObject({ storage: "nas", suggestion: { source: "e14", verify: { pkgId: suggestion.pkgId } } });
  expect(fs.existsSync(path.join(path.dirname(remote), "deliveries"))).toBe(false);
  f.run(dir, attach(review.pkgId, "later"));
  f.run(dir, ["project", "retitle", `delivery:${folder}`, "Approved title"]);
  f.run(dir, ["project", "retitle", build.pkgId, "Current label"]);
  const sync = f.run(dir, [...dispatch, "sync"]).data;
  expect(sync).toMatchObject({ reports: [], suggestions: [expect.objectContaining({ currentTitle: "Approved title",
    existingVerify: { pkgId: verify.pkgId, recordId: reviewId }, conflicts: ["Different Delivery title", "Different or unconfirmed Verify already attached under this name"] })] });
  expect(ledger().title).toBe("Approved title");
  expect(ledger().verifications.map(v => v.name)).toEqual(["qa", "later"]);
  expect(ledger().dispatches).toEqual(snapshot.dispatches);
  expect(ledger().build).toEqual(snapshot.build);
  expect(f.run(dir, ["pkg", "verify", `delivery:${folder}`, ...verified]).data).toMatchObject({ recordId, pkgId: build.pkgId });
}, 45000);
