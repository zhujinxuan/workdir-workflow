import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import type { z } from "zod";
import { BundleManifestSchema } from "../src/schemas/bundle.ts";
import { CaseNewResultSchema } from "../src/schemas/case.ts";
import { CliEnvelopeSchema, type CliEnvelope } from "../src/schemas/cli.ts";
import { SlotYamlSchema } from "../src/schemas/delivery.ts";
import { DraftCreateResultSchema, SealResultSchema, type SealResult } from "../src/schemas/draft.ts";
import { IngestResultSchema } from "../src/schemas/ingest.ts";
import { PackageManifestSchema, SpecYamlSchema } from "../src/schemas/package.ts";

const cli = path.resolve(import.meta.dir, "../src/cli/wpkg.ts");

type IngestResult = z.infer<typeof IngestResultSchema>;

interface BundleFixture {
  readonly call: (...tokens: string[]) => CliEnvelope;
  readonly callAt: (cwd: string, ...tokens: string[]) => CliEnvelope;
  readonly newCase: (slug: string) => string;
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
  const keep = path.join(root, "mirror-online");
  if (mirrored) fs.writeFileSync(keep, "");
  fs.writeFileSync(config, JSON.stringify({
    defaultRoot,
    ...(mirrored ? { mirrors: { rustfsRoot: path.join(root, "mirror"), rustfsKeepPath: keep } } : {}),
  }));
  const env = { ...process.env, WPKG_FORCE_JUNCTION: process.platform === "win32" ? "1" : "0" };
  function callAt(cwd: string, ...tokens: string[]) {
    const result = Bun.spawnSync(["bun", cli, ...tokens, "--config", config, "--json"], { cwd, env, stderr: "pipe", stdout: "pipe" });
    const envelope = CliEnvelopeSchema.parse(JSON.parse(result.stdout.toString()));
    expect(result.exitCode).toBe(envelope.exitCode);
    return envelope;
  }
  const call = (...tokens: string[]) => callAt(root, ...tokens);
  const newCase = (slug: string) => CaseNewResultSchema.parse(call("case", "new", slug, "--project", "demo").data).caseDir;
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

test("slot bundle Copy mode restores a dehydrated Source and installs nested outputs in a Current Slot", () => fixture(f => {
  const source = f.newCase("mapping");
  const target = f.newCase("baseline");
  const raw = f.ingest(source, "source", "source.txt", "source document");
  const build = f.seal({ caseDir: source, role: "build", pkgId: raw.pkgId, output: "layers/area.gpkg", content: "map bytes" });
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
