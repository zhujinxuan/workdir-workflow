import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import type { z } from "zod";
import { BlobPruneResultSchema } from "../src/schemas/blob.ts";
import { BundleManifestSchema } from "../src/schemas/bundle.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema, type CliEnvelope } from "../src/schemas/cli.ts";
import { SlotCheckResultSchema, SlotYamlSchema } from "../src/schemas/delivery.ts";
import { DraftCreateResultSchema, SealResultSchema, type SealResult } from "../src/schemas/draft.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { PackageManifestSchema, SpecYamlSchema } from "../src/schemas/package.ts";
import { createRemovableMirrorFixture } from "./fixtures/removable-mirror.ts";

const cli = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");

type IngestResult = z.infer<typeof IngestResultSchema>;

interface BundleFixture {
  readonly call: (...tokens: string[]) => CliEnvelope;
  readonly callAt: (cwd: string, ...tokens: string[]) => CliEnvelope;
  readonly newCase: (slug: string, project?: string) => string;
  readonly ingest: (caseDir: string, slug: string, filename: string, contents: string) => IngestResult;
  readonly seal: (options: { caseDir: string; role: "build" | "verify"; pkgId: string; output: string; content: string }) => SealResult;
  readonly projectDir: string;
}

function fixture(run: (f: BundleFixture) => void, mirrored = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-slot-bundle-"));
  try {
    run(createFixture(root, mirrored));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function createFixture(root: string, mirrored: boolean): BundleFixture {
  const defaultRoot = path.join(root, "workdirs");
  const config = path.join(root, "config.json");
  const hdd = mirrored ? createRemovableMirrorFixture(root) : undefined;
  fs.writeFileSync(config, JSON.stringify({
    defaultRoot,
    ...(hdd === undefined ? {} : { mirrors: hdd.mirrors }),
  }));
  const preload = hdd === undefined ? [] : ["--preload", hdd.options.preload];
  const env = { ...process.env, WPKG_MIRROR_SCAN_DIRS: "", ...hdd?.options.env, WPKG_FORCE_JUNCTION: process.platform === "win32" ? "1" : "0" };
  function callAt(cwd: string, ...tokens: string[]) {
    const result = Bun.spawnSync(["bun", ...preload, cli, ...tokens, "--config", config, "--json"], { cwd, env, stderr: "pipe", stdout: "pipe" });
    const envelope = CliEnvelopeSchema.parse(JSON.parse(result.stdout.toString()));
    expect(result.exitCode).toBe(envelope.exitCode);
    return envelope;
  }
  const call = (...tokens: string[]) => callAt(root, ...tokens);
  const newCase = (slug: string, project = "demo") => CaseNewResultSchema.parse(call("case", "new", slug, "--project", project).data).caseDir;
  function ingest(caseDir: string, slug: string, filename: string, contents: string) {
    const file = path.join(root, filename);
    fs.writeFileSync(file, contents);
    return IngestResultSchema.parse(call("pkg", "ingest", slug, "--case", caseDir, "--from", file).data);
  }
  function seal({ caseDir, role, pkgId, output, content }: Parameters<BundleFixture["seal"]>[0]) {
    const draft = DraftCreateResultSchema.parse(call("pkg", "draft", "new", `${role}-member`, "--case", caseDir,
      "--mode", "scripted", "--role", role, "--title", "Mapped area").data);
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify({
      schema: "workdir-pkg-spec/v5", role, inputs: { previous: { pkg: pkgId } }, params: {},
      impl: { mode: "scripted", runtime: { kind: "system", name: "bun" }, entrypoint: "scripts/run.js" },
    }));
    fs.writeFileSync(path.join(draft.draftDir, "scripts", "run.js"), `
      import fs from "node:fs";
      import path from "node:path";
      const { out_dir } = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, "utf8"));
      const dest = path.join(out_dir, ${JSON.stringify(output)});
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, ${JSON.stringify(content)});
    `);
    return SealResultSchema.parse(call("pkg", "seal", draft.draftId, "--case", caseDir).data);
  }
  return { call, callAt, newCase, ingest, seal, projectDir: path.join(defaultRoot, "demo") };
}

test("slot bundle seals only a manifest in Thin mode and Closure-Copies its inputs into the target Case", () => fixture(f => {
  const mapping = f.newCase("mapping");
  const field = f.newCase("field");
  const target = f.newCase("baseline");
  const raw = f.ingest(mapping, "raw", "survey.csv", "x,y\n0,0\n");
  const area = f.seal({ caseDir: mapping, role: "build", pkgId: raw.pkgId, output: "area.gpkg", content: "spatial bytes" });
  const notes = f.ingest(field, "notes", "notes.txt", "technical notes");
  const result = f.call("project", "slot", "bundle", "--case", target, "--slug", "current-baseline",
    "--member", `area=${area.pkgId}`, "--member", `notes=${notes.pkgId}`);
  expect(result.error).toBeUndefined();
  const plan = f.call("blob", "prune", "--plan");
  expect(plan.data).toMatchObject({ candidates: expect.arrayContaining([
    expect.objectContaining({ sha256: notes.manifest.outputs[0]!.sha256, usesInLast30Days: 0, lastUsedSource: "mtime" }),
  ]) });
  const store = path.join(target, "store");
  expect(fs.readdirSync(store)).toContain(path.basename(area.storeDir));
  expect(fs.readdirSync(store)).toContain(path.basename(notes.storeDir));
  expect(fs.readdirSync(store)).toContain(path.basename(raw.storeDir));
  const bundleName = fs.readdirSync(store).find(name => fs.existsSync(path.join(store, name, "out", "bundle.yaml")));
  if (bundleName === undefined) throw new Error("Bundle output was not installed in the target Store");
  const bundleOut = path.join(store, bundleName, "out");
  expect(fs.readdirSync(bundleOut)).toEqual(["bundle.yaml"]);
  const bundle = BundleManifestSchema.parse(YAML.parse(fs.readFileSync(path.join(bundleOut, "bundle.yaml"), "utf8")));
  expect(bundle).toMatchObject({
    schema: "workdir-baseline-bundle/v5",
    mode: "manifest",
    members: [
      { name: "area", pkg_id: area.pkgId, role: "build", title: "Mapped area", slug: "build-member",
        origin_case: path.basename(mapping), outputs: [{ path: "area.gpkg", size: 13, spatial: true,
          sha256: `sha256:${createHash("sha256").update("spatial bytes").digest("hex")}` }] },
      { name: "notes", pkg_id: notes.pkgId, role: "source", title: "notes", slug: "notes", origin_case: path.basename(field),
        outputs: [{ path: "notes.txt", size: 15, sha256: `sha256:${createHash("sha256").update("technical notes").digest("hex")}` }] },
    ],
  });
  const bundleDir = path.join(store, bundleName);
  const spec = SpecYamlSchema.parse(YAML.parse(fs.readFileSync(path.join(bundleDir, "spec.yaml"), "utf8")));
  expect(spec.role).toBe("build");
  expect(spec.inputs).toEqual({ area: { pkg: area.pkgId }, notes: { pkg: notes.pkgId } });
  const manifest = PackageManifestSchema.parse(JSON.parse(fs.readFileSync(path.join(bundleDir, "manifest.json"), "utf8")));
  expect(manifest.identity.role).toBe("build");
  expect(manifest.identity.inputs).toEqual(spec.inputs);
  expect(manifest.identity.out_tree).toEqual(manifest.outputs);
  expect(manifest.outputs.map(output => output.path)).toEqual(["bundle.yaml"]);
  expect(fs.readdirSync(path.join(target, "drafts"))).toEqual([]);
  expect(f.call("case", "doctor", "--case", target).ok).toBe(true);
  expect(f.call("project", "doctor", "--project", "demo").ok).toBe(true);
}));

test("the active Baseline Bundle protects all upstream Source bytes across Projects and Cases", () => fixture(f => {
  const mapping = f.newCase("mapping");
  const review = f.newCase("review");
  const baseline = f.newCase("baseline");
  const elsewhere = f.newCase("elsewhere", "other-project");
  const raw = f.ingest(mapping, "raw", "survey.csv", "survey bytes");
  const area = f.seal({ caseDir: mapping, role: "build", pkgId: raw.pkgId, output: "area.gpkg", content: "map bytes" });
  const notes = f.ingest(review, "notes", "notes.txt", "internal notes");
  const shared = f.ingest(elsewhere, "other-input", "different-path.csv", "survey bytes");
  const ordinary = f.ingest(elsewhere, "scratch-input", "scratch.csv", "unused bytes");
  expect(f.call("blob", "push").ok).toBe(true);
  expect(shared.pkgId).not.toBe(raw.pkgId);
  expect(f.call("project", "slot", "bundle", "--case", baseline, "--slug", "current-baseline",
    "--member", `area=${area.pkgId}`, "--member", `notes=${notes.pkgId}`,
    "--slot", "official", "--note", "Accepted baseline").ok).toBe(true);
  // The Bundle carries an immutable ID. Its member can also resolve from the original Case.
  fs.renameSync(path.join(baseline, "store", area.dirName), path.join(baseline, "retained-build-copy"));

  const prune = (...scope: string[]) =>
    BlobPruneResultSchema.parse(f.call("blob", "prune", "--budget", "0B", ...scope).data);
  expect(prune("--case", elsewhere)).toMatchObject({
    status: "partial", evictedBlobs: 1, unlinkedHardlinks: 1, remainingBytes: 12,
    protectedBlobCount: 1, protectedBytes: 12, overBudgetBytes: 12,
  });
  expect(fs.existsSync(path.join(ordinary.storeDir, "out", "scratch.csv"))).toBe(false);
  const global = prune();
  expect(global).toMatchObject({
    status: "partial", evictedBlobs: 0, unlinkedHardlinks: 0, remainingBytes: 26,
    protectedBlobCount: 2, protectedBytes: 26, overBudgetBytes: 26,
  });
  expect(global.advisories.join(" ")).toContain("Current Slot");
  for (const [pkgDir, file, bytes] of [
    [raw.storeDir, "survey.csv", "survey bytes"],
    [path.join(baseline, "store", raw.dirName), "survey.csv", "survey bytes"],
    [shared.storeDir, "different-path.csv", "survey bytes"],
    [notes.storeDir, "notes.txt", "internal notes"],
    [path.join(baseline, "store", notes.dirName), "notes.txt", "internal notes"],
  ] as const) {
    expect(fs.readFileSync(path.join(pkgDir, "out", file), "utf8")).toBe(bytes);
    const hex = createHash("sha256").update(bytes).digest("hex");
    expect(fs.readFileSync(path.join(path.dirname(f.projectDir), ".wpkg-blobs", "sha256",
      hex.slice(0, 2), hex.slice(2, 4), hex), "utf8")).toBe(bytes);
  }
}, true));

test.each(["missing", "ambiguous", "corrupt", "invalid-manifest"])("prune fails closed for a %s active Input Package", (problem) => fixture(f => {
  const caseDir = f.newCase("mapping");
  const unrelatedCase = f.newCase("scratch", "elsewhere");
  const raw = f.ingest(caseDir, "raw", "survey.csv", "survey bytes");
  const unrelated = f.ingest(unrelatedCase, "unused", "unused.csv", "unrelated bytes");
  expect(f.call("blob", "push").ok).toBe(true);
  const area = f.seal({ caseDir, role: "build", pkgId: raw.pkgId, output: "area.gpkg", content: "map bytes" });
  expect(f.call("project", "slot", "set", "official", area.pkgId, "--project", "demo", "--note", "Approved").ok).toBe(true);
  const manifestPath = path.join(raw.storeDir, "manifest.json");
  if (problem === "missing") fs.renameSync(manifestPath, path.join(raw.storeDir, "missing.json"));
  else if (problem === "ambiguous") {
    const duplicate = path.join(caseDir, "store", `duplicate-${raw.pkgId.slice(7, 15)}`);
    fs.mkdirSync(duplicate);
    fs.writeFileSync(path.join(duplicate, "manifest.json"), JSON.stringify({
      ...raw.manifest, meta: { ...raw.manifest.meta, slug: "duplicate" },
    }));
  } else if (problem === "invalid-manifest") {
    fs.writeFileSync(manifestPath, "{");
  } else {
    fs.writeFileSync(manifestPath, JSON.stringify({
      ...raw.manifest, outputs: unrelated.manifest.outputs,
    }));
  }
  for (const scope of [[], ["--case", unrelatedCase]]) {
    const outcome = BlobPruneResultSchema.parse(f.call("blob", "prune", "--budget", "0B", ...scope).data);
    expect(outcome).toMatchObject({ status: "partial", evictedBlobs: 0, unlinkedHardlinks: 0 });
    expect(outcome.overBudgetBytes).toBe(scope.length === 0 ? 27 : 15);
    expect(outcome.advisories.join(" ")).toContain("Current Slot protection could not be established");
    expect(fs.readFileSync(path.join(unrelated.storeDir, "out", "unused.csv"), "utf8")).toBe("unrelated bytes");
  }
}, true));

test("slot bundle Copy mode restores a dehydrated Source and installs nested outputs in a Current Slot", () => fixture(f => {
  const source = f.newCase("mapping");
  const target = f.newCase("baseline");
  const raw = f.ingest(source, "source", "source.txt", "source document");
  const build = f.seal({ caseDir: source, role: "build", pkgId: raw.pkgId, output: "layers/area.gpkg", content: "map bytes" });
  expect(f.call("blob", "push", source).ok).toBe(true);
  expect(f.call("blob", "prune", "--case", source, "--budget", "0B").ok).toBe(true);
  expect(fs.existsSync(path.join(raw.storeDir, "out", "source.txt"))).toBe(false);
  const result = f.callAt(path.join(target, "drafts"), "project", "slot", "bundle", "--project", "demo",
    "--slug", "assembled", "--member", `map=${build.pkgId}`, "--member", `notes=${raw.pkgId}`,
    "--copy", "--title", "Official Baseline", "--slot", "official", "--note", "Approved for engineering");
  expect(result.error).toBeUndefined();
  const slotDir = path.join(f.projectDir, "registry", "current", "official");
  const slot = SlotYamlSchema.parse(YAML.parse(fs.readFileSync(path.join(slotDir, "slot.yaml"), "utf8")));
  expect(slot.note).toBe("Approved for engineering");
  const out = path.join(slotDir, "out");
  expect(fs.readdirSync(out).sort()).toEqual(["bundle.yaml", "map", "notes"]);
  expect(fs.readFileSync(path.join(out, "map", "layers", "area.gpkg"), "utf8")).toBe("map bytes");
  expect(fs.readFileSync(path.join(out, "notes", "source.txt"), "utf8")).toBe("source document");
  const manifest = BundleManifestSchema.parse(YAML.parse(fs.readFileSync(path.join(out, "bundle.yaml"), "utf8")));
  expect(manifest.mode).toBe("copy");
  expect(fs.readFileSync(path.join(slotDir, slot.pkg_relpath, "..", "README.md"), "utf8")).toBe("# Official Baseline\n");
  expect(f.call("project", "doctor", "--project", "demo").ok).toBe(true);
}, true));

test("slot bundle blocks member and cross-Slot divergence before any Closure Copy, and records explicit acceptance", () => fixture(f => {
  const source = f.newCase("mapping");
  const target = f.newCase("baseline");
  const old = f.ingest(source, "area", "area.gpkg", "old");
  const newer = f.ingest(source, "area", "area.gpkg", "new");
  expect(f.call("project", "slot", "set", "existing", old.pkgId, "--project", "demo", "--note", "Current area").ok).toBe(true);
  const args = ["project", "slot", "bundle", "--case", target, "--slug", "mixed", "--member", `newer=${newer.pkgId}`];
  const promotion = ["--slot", "candidate", "--note", "Compare both versions"];
  for (const extra of [["--member", `older=${old.pkgId}`], promotion]) {
    const refused = f.call(...args, ...extra);
    expect(refused.exitCode).toBe(3);
    expect(refused.error).toMatchObject({
      code: "SLOT_DIVERGENCE",
      details: { findings: [{ signals: ["origin_case_slug"], outputsEqual: false, diffSummary: { modified: ["area.gpkg"] } }] },
    });
    expect(fs.readdirSync(path.join(target, "store"))).toEqual([]);
    expect(fs.readdirSync(path.join(target, "drafts"))).toEqual([]);
  }
  expect(f.call(...args, ...promotion, "--allow-divergence").exitCode).toBe(2);
  expect(fs.readdirSync(path.join(target, "store"))).toEqual([]);
  expect(f.call(...args, ...promotion, "--allow-divergence", "--reason", "Comparison is intentional").ok).toBe(true);
  const slotDir = path.join(f.projectDir, "registry", "current", "candidate");
  const slot = SlotYamlSchema.parse(YAML.parse(fs.readFileSync(path.join(slotDir, "slot.yaml"), "utf8")));
  expect(slot.divergence_override).toMatchObject({ finding_count: 1, reason: "Comparison is intentional" });
}));

test("slot bundle checks the prospective bundle against active Slots before sealing", () => fixture(f => {
  const target = f.newCase("baseline");
  const first = f.ingest(target, "initial", "first.txt", "initial approved data");
  const second = f.ingest(target, "updated", "second.txt", "different approved data");
  const args = ["project", "slot", "bundle", "--case", target, "--slug", "baseline"];
  const active = f.call(...args, "--member", `data=${first.pkgId}`, "--slot", "official", "--note", "Approved baseline");
  expect(active.ok).toBe(true);
  const activeId = SealResultSchema.passthrough().parse(active.data).pkgId;
  const store = path.join(target, "store");
  const previousStore = fs.readdirSync(store).sort();
  const promotion = [...args, "--member", `data=${second.pkgId}`, "--slot", "next", "--note", "Proposed baseline"];
  const slotDir = path.join(f.projectDir, "registry", "current", "next");

  const refused = f.call(...promotion);
  expect(refused.exitCode).toBe(3);
  expect(refused.error?.code).toBe("SLOT_DIVERGENCE");
  const { findings } = SlotCheckResultSchema.parse(refused.error?.details);
  const [conflict] = findings;
  expect(findings).toHaveLength(1);
  expect(conflict).toMatchObject({
    signals: ["origin_case_slug"], outputsEqual: false,
    diffSummary: { onlyInLeft: [], onlyInRight: [], modified: ["bundle.yaml"] },
  });
  expect([conflict?.left, conflict?.right]).toContainEqual({ pkgId: activeId, roots: ["official"] });
  expect(fs.readdirSync(store).sort()).toEqual(previousStore);
  expect(fs.readdirSync(path.join(target, "drafts"))).toEqual([]);
  expect(fs.existsSync(path.join(slotDir, "slot.yaml"))).toBe(false);

  const promoted = f.call(...promotion, "--allow-divergence", "--reason", "Review both baselines");
  expect(promoted.ok).toBe(true);
  const accepted = SealResultSchema.passthrough().parse(promoted.data);
  expect(accepted.consistencyIssues).toEqual([{
    ...conflict,
    left: accepted.pkgId < activeId ? { pkgId: accepted.pkgId, roots: ["next"] } : { pkgId: activeId, roots: ["official"] },
    right: accepted.pkgId < activeId ? { pkgId: activeId, roots: ["official"] } : { pkgId: accepted.pkgId, roots: ["next"] },
  }]);
  const slot = SlotYamlSchema.parse(YAML.parse(fs.readFileSync(path.join(slotDir, "slot.yaml"), "utf8")));
  expect(slot.pkg_id).toBe(accepted.pkgId);
  expect(slot.divergence_override).toMatchObject({ finding_count: 1, reason: "Review both baselines" });
  const manifest = BundleManifestSchema.parse(YAML.parse(fs.readFileSync(path.join(slotDir, "out", "bundle.yaml"), "utf8")));
  expect(manifest.members.map(member => member.pkg_id)).toEqual([second.pkgId]);
}));

test("a reseeded slot bundle replays its original output independently of mutable config", () => fixture(f => {
  const target = f.newCase("baseline");
  const raw = f.ingest(target, "data", "data.txt", "reviewed source");
  const build = f.seal({ caseDir: target, role: "build", pkgId: raw.pkgId, output: "map.txt", content: "reviewed map" });
  const started = Date.now();
  const result = f.call("project", "slot", "bundle", "--case", target, "--slug", "baseline", "--member", `map=${build.pkgId}`, "--copy");
  const sealed = SealResultSchema.passthrough().parse(result.data);
  const original = fs.readFileSync(path.join(sealed.storeDir, "out", "bundle.yaml"), "utf8");
  const recorded = BundleManifestSchema.parse(YAML.parse(original));
  expect(new Date(recorded.created_at).getTime()).toBeGreaterThanOrEqual(started);
  expect(new Date(recorded.created_at).getTime()).toBeLessThanOrEqual(Date.now());
  expect(recorded.members[0]?.title).toBe("Mapped area");

  const draft = DraftCreateResultSchema.parse(f.call("pkg", "draft", "new", "baseline", "--case", target, "--from", sealed.pkgId).data);
  const config = path.join(draft.draftDir, "config", "bundle.yaml");
  fs.writeFileSync(config, YAML.stringify({
    ...recorded,
    created_at: "2000-01-01T00:00:00.000Z",
    members: recorded.members.map(member => ({ ...member, title: "unreviewed replacement" })),
  }));
  expect(f.call("pkg", "draft", "run", draft.draftId, "--case", target).ok).toBe(true);
  expect(fs.readFileSync(path.join(draft.draftDir, "out", "bundle.yaml"), "utf8")).toBe(original);
  expect(fs.readFileSync(path.join(draft.draftDir, "out", "map", "map.txt"), "utf8")).toBe("reviewed map");

  fs.unlinkSync(config);
  const replay = SealResultSchema.parse(f.call("pkg", "seal", draft.draftId, "--case", target).data);
  expect(replay.pkgId).toBe(sealed.pkgId);
  expect(replay.status).toBe("reused");
}));

test("a reseeded slot bundle refuses narrowed Input Slots in both modes", () => fixture(f => {
  const target = f.newCase("baseline");
  const files = path.resolve(f.projectDir, "../..", "source-files");
  fs.mkdirSync(files);
  fs.writeFileSync(path.join(files, "allowed.txt"), "allowed");
  fs.writeFileSync(path.join(files, "outside.txt"), "outside the Input Slot");
  const raw = IngestResultSchema.parse(f.call("pkg", "ingest", "data", "--case", target, "--from", files).data);

  for (const mode of [[], ["--copy"]]) {
    const result = f.call("project", "slot", "bundle", "--case", target, "--slug", "baseline", "--member", `data=${raw.pkgId}`, ...mode);
    const sealed = SealResultSchema.passthrough().parse(result.data);
    const draft = DraftCreateResultSchema.parse(f.call("pkg", "draft", "new", "baseline", "--case", target, "--from", sealed.pkgId).data);
    const specPath = path.join(draft.draftDir, "spec.yaml");
    const spec = SpecYamlSchema.parse(YAML.parse(fs.readFileSync(specPath, "utf8")));
    fs.writeFileSync(specPath, YAML.stringify({ ...spec, inputs: { data: { pkg: raw.pkgId, path: "allowed.txt" } } }));

    const refused = f.call("pkg", "draft", "run", draft.draftId, "--case", target);
    expect(refused.error?.code).toBe("RECIPE_EXECUTION_FAILED");
    expect(fs.readdirSync(path.join(draft.draftDir, "out"))).toEqual([]);
  }
}));

test("slot bundle refuses Verify, missing Case, and invalid promotion arguments without writing", () => fixture(f => {
  const source = f.newCase("mapping");
  const target = f.newCase("baseline");
  const raw = f.ingest(source, "source", "value.txt", "source bytes");
  const review = f.seal({ caseDir: source, role: "verify", pkgId: raw.pkgId, output: "review.txt", content: "verified" });
  const args = ["project", "slot", "bundle", "--slug", "refused"];
  const sourceArg = ["--member", `source=${raw.pkgId}`];
  expect(f.call(...args, ...sourceArg, "--project", "demo").error?.code).toBe("CASE_NOT_FOUND");
  expect(f.call(...args, "--case", target, "--member", `review=${review.pkgId}`).error?.code).toBe("VERIFY_TERMINAL_LEAF_VIOLATION");
  expect(f.call(...args, "--case", target, ...sourceArg, "--slot", "official").error?.code).toBe("BUNDLE_SLOT_NOTE_REQUIRED");
  expect(f.call(...args, "--case", target, ...sourceArg, "--note", "Unpaired").error?.code).toBe("BUNDLE_SLOT_NOTE_REQUIRED");
  expect(f.call(...args, "--case", target, ...sourceArg, "--slot", "../escape", "--note", "Invalid slot").exitCode).toBe(2);
  expect(f.call(...args, "--case", target, ...sourceArg, "--slot", "official", "--note", " ").exitCode).toBe(2);
  expect(fs.readdirSync(path.join(target, "store"))).toEqual([]);
  expect(fs.readdirSync(path.join(target, "drafts"))).toEqual([]);
  expect(fs.existsSync(path.join(f.projectDir, "registry", "current", "official"))).toBe(false);
}));
