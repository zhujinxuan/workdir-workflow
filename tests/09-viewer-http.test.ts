import { expect, test } from "bun:test";
import fs from "node:fs";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { runWpkgCli } from "../src/cli/wpkg.ts";
import type { SlotConsistencyFinding } from "../src/core/slot-consistency.ts";
import { CliEnvelopeSchema } from "../src/schemas/cli.ts";
import { PackageManifestSchema, type PackageRole } from "../src/schemas/package.ts";
import { StarMapSchema, TimelineSchema, ViewerArtifactSchema, ViewerProjectsSchema, ViewerSessionSchema } from "../src/schemas/viewer.ts";
import { startViewer, type ViewerLaunch } from "../src/viewer/server.ts";

const id = (hex: string) => `sha256:${hex.repeat(64)}`;
const stamp = "2026-11-30T08:00:00.000Z";
const one = "2026-11-27-reference";
const two = "2026-11-30-production";

function write(root: string, relative: string, text: string) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function addPackage(project: string, options: {
  caseName: string; hex: string; slug: string; role: PackageRole; title?: string; origin?: string;
  previous?: string; input?: string; inputs?: Record<string, string>; files?: Record<string, string>; dehydrated?: boolean;
}) {
  const { caseName, hex, slug, role, title, origin, previous, input, inputs = input ? { upstream: input } : {}, files = {} } = options;
  const directory = `${caseName}/store/${slug}-${hex.repeat(8)}`;
  const outputs = Object.entries(files).map(([name, bytes]) => ({
    path: name, size: Buffer.byteLength(bytes), sha256: `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`,
  }));
  const manifest = PackageManifestSchema.parse({
    schema: "workdir-pkg-manifest/v5", pkg_id: id(hex),
    identity: {
      schema: "workdir-pkg-spec/v5", role,
      inputs: Object.fromEntries(Object.entries(inputs).map(([name, hex]) => [name, { pkg: id(hex) }])),
      params: {}, config_tree: [], ...(role === "source" ? { source_tree: outputs, out_tree: outputs } : {}),
      impl: { mode: "hosted", runtime: { kind: "system", name: "bun", version: "1" } },
    },
    hashes: { inputs: id("0"), spec: id("0"), impl: id("0") },
    meta: {
      slug, created_at: stamp, created_host: "fixture", origin_workdirs_root: project,
      origin_case: origin ?? caseName, hermeticity: role === "build" ? "assumed-pure" : "pure",
      ...(previous ? { revised_from: id(previous) } : {}),
    },
    outputs,
  });
  fs.mkdirSync(path.join(project, caseName, "drafts"), { recursive: true });
  fs.mkdirSync(path.join(project, directory, "out"), { recursive: true });
  write(project, `${directory}/manifest.json`, JSON.stringify(manifest));
  if (title !== undefined) write(project, `${directory}/README.md`, title);
  for (const [name, bytes] of Object.entries(files)) {
    if (!options.dehydrated) write(project, `${directory}/out/${name}`, bytes);
  }
  return directory;
}

function linkDirectory(project: string, relative: string, target: string) {
  const link = path.join(project, relative);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

function treeSnapshot(dir: string, root = dir): unknown[] {
  return fs.readdirSync(dir).sort().map((name) => {
    const absolute = path.join(dir, name);
    const relative = path.relative(root, absolute);
    const stat = fs.lstatSync(absolute);
    const common = [relative, stat.mtimeMs, stat.mode];
    if (stat.isSymbolicLink()) return [...common, fs.readlinkSync(absolute)];
    if (stat.isDirectory()) return [...common, treeSnapshot(absolute, root)];
    return [...common, new Bun.CryptoHasher("sha256").update(fs.readFileSync(absolute)).digest("hex")];
  });
}

function projectApi(entryUrl: URL, route: string): URL {
  return new URL(`/api${entryUrl.pathname}${route}`, entryUrl);
}

function artifactUrl(entryUrl: URL, path: string, route = "artifact/raw"): URL {
  const url = projectApi(entryUrl, route);
  url.searchParams.set("path", path);
  return url;
}

async function getJson(url: URL): Promise<unknown> {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  return response.json();
}

async function getProjectNames(entryUrl: URL): Promise<string[]> {
  return ViewerProjectsSchema.parse(await getJson(new URL("/api/projects", entryUrl))).projects;
}

function launchViewerCli(args: string[], cwd: string, env: Readonly<Record<string, string | undefined>> = {}) {
  let stdout = "";
  let stderr = "";
  const ready = Promise.withResolvers<void>();
  const execution = runWpkgCli([...args, "--json"], {
    cwd, env, streams: {
      stdout: { write: (line) => { stdout += line; ready.resolve(); } },
      stderr: { write: (line) => { stderr += line; } },
    },
  });
  return {
    execution,
    ready: Promise.race([ready.promise, execution]),
    output: () => ({ envelope: CliEnvelopeSchema.parse(JSON.parse(stdout)), stderr }),
  };
}

test("derives current Timeline and merged Star-Map from a mixed Project without writing", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-viewer-"));
  try {
    const both = { hex: "a", slug: "source", role: "source", files: { "raw.csv": "x\n1\n" } } as const;
    addPackage(project, { ...both, caseName: one, title: "\uFEFF# From the origin\r\n", dehydrated: true });
    addPackage(project, { ...both, caseName: two, origin: one, title: "# Not the origin" });
    const middleOptions = { hex: "2", slug: "middle", role: "build", origin: "another-project-case", input: "1" } as const;
    const middle = addPackage(project, { ...middleOptions, caseName: one, title: "# Newest outside focus" });
    const focusedMiddle = addPackage(project, { ...middleOptions, caseName: two, title: "Delivery Case\n=============\n" });
    fs.utimesSync(path.join(project, middle, "README.md"), new Date("2026-12-02"), new Date("2026-12-02"));
    fs.utimesSync(path.join(project, focusedMiddle, "README.md"), new Date("2026-12-01"), new Date("2026-12-01"));
    addPackage(project, { caseName: two, hex: "1", slug: "base", role: "build", input: "a", title: "```md\n# Not a title\n```" });
    addPackage(project, { caseName: two, hex: "3", slug: "layer3", role: "build", input: "2" });
    addPackage(project, { caseName: two, hex: "4", slug: "layer4", role: "build", input: "3" });
    addPackage(project, { caseName: two, hex: "0", slug: "trial", role: "build", input: "4" });
    const baseline = addPackage(project, { caseName: two, hex: "e", slug: "oldest", role: "build", input: "4", previous: "0" });
    const archived = addPackage(project, { caseName: two, hex: "d", slug: "archived", role: "build", input: "4", previous: "e" });
    const result = addPackage(project, { caseName: two, hex: "5", slug: "result", role: "build", input: "4", previous: "d" });
    const verify = addPackage(project, {
      caseName: two, hex: "b", slug: "check", role: "verify", input: "5", title: "# QA",
      files: { "a.html": "alternate", "index.html": "preferred", "aa.png": "image", "report.md": "notes" },
    });
    const verifyAlt = addPackage(project, {
      caseName: two, hex: "f", slug: "check-alt", role: "verify", input: "5",
      files: { "z.html": "not first", "a/nested.html": "first", "report.md": "notes" },
    });
    const verifyImage = addPackage(project, {
      caseName: two, hex: "6", slug: "check-image", role: "verify", input: "5",
      files: { "chart.svg": "image", "report.md": "notes" },
    });
    const verifyReport = addPackage(project, {
      caseName: two, hex: "7", slug: "check-report", role: "verify", input: "5", title: "# QA",
      files: { "report.md": "notes" },
    });
    const verifyReadme = addPackage(project, {
      caseName: two, hex: "8", slug: "check-readme", role: "verify", input: "5", title: "# QA",
    });
    addPackage(project, { caseName: "2026-11-01-frozen", hex: "c", role: "source", slug: "frozen" });
    write(project, "2026-11-01-frozen/workdir-dag.yaml", "schema: frozen");
    addPackage(project, { caseName: two, hex: "9", role: "build", slug: "frozen-package" });
    write(project, `${two}/store/frozen-package-99999999/workdir-dag.yaml`, "schema: frozen");

    const delivered = "2026-11-30-result";
    const earlier = "2026-11-27-reference";
    const delivery = `deliveries/${delivered}`;
    const slot = "registry/current/official";
    const outPath = (packagePath: string) => `../../${packagePath}/out`;
    write(project, `${delivery}/delivery.yaml`, YAML.stringify({
      schema: "workdir-delivery/v5", title: "Production result", created_at: stamp,
      build: { pkg_id: id("5"), relpath: outPath(result) },
      verifications: [
        { name: "QA", pkg_id: id("b"), relpath: outPath(verify), attached_at: stamp },
        { name: "Alternate QA", pkg_id: id("f"), relpath: outPath(verifyAlt), attached_at: stamp },
        { name: "Image QA", pkg_id: id("6"), relpath: outPath(verifyImage), attached_at: stamp },
        { name: "Report QA", pkg_id: id("7"), relpath: outPath(verifyReport), attached_at: stamp },
        { name: "README QA", pkg_id: id("8"), relpath: outPath(verifyReadme), attached_at: stamp },
      ],
      dispatches: [
        { id: "d01", sent_at: stamp, recipient: "Reviewer", channel: "mail", operator: "Engineer", bundle_file: "outbound/live.zip" },
        { id: "d02", sent_at: stamp, recipient: "Team", channel: "mail", operator: "Engineer", bundle_file: "outbound/pruned.zip" },
      ],
    }));
    write(project, `deliveries/${earlier}/delivery.yaml`, YAML.stringify({
      schema: "workdir-delivery/v5", created_at: "2026-11-27T08:00:00.000Z",
      build: { pkg_id: id("2"), relpath: outPath(middle) }, verifications: [], dispatches: [],
    }));
    const archiveFolder = "2026-11-26-archived";
    write(project, `deliveries/${archiveFolder}/delivery.yaml`, YAML.stringify({
      schema: "workdir-delivery/v5", created_at: "2026-11-26T08:00:00.000Z",
      build: { pkg_id: id("d"), relpath: outPath(archived) }, verifications: [], dispatches: [],
      do_not_send: { marked_at: stamp, reason: "Keep for reference only" },
    }));
    linkDirectory(project, `${delivery}/deliverable`, path.join(project, result, "out"));
    write(project, `${delivery}/outbound/live.zip`, "archive");
    write(project, "registry/timeline.md", `\uFEFF## 2026-11 — Background\n\n[See the delivery](../deliveries/${delivered})\n\n## 2026-11-30 — Decision\n\n[delivery:${earlier}]\n`);
    write(project, `${slot}/slot.yaml`, YAML.stringify({
      schema: "workdir-current-slot/v5", slot: "official", pkg_id: id("e"),
      pkg_relpath: `../../../${baseline}/out`, note: "Official baseline", updated_at: stamp,
    }));
    linkDirectory(project, `${slot}/out`, path.join(project, baseline, "out"));
    const before = treeSnapshot(project);
    const { server, entryUrl } = startViewer({ projectDir: project, port: 0 });
    try {
      const timeline = TimelineSchema.parse(await getJson(projectApi(entryUrl, "timeline")));
      expect(timeline.focus).toBe(delivered);
      expect(timeline.deliveries.map(({ folder, caseName }) => [folder, caseName])).toEqual([[delivered, two], [earlier, one], [archiveFolder, two]]);
      expect(timeline.deliveries.map(({ doNotSend }) => doNotSend)).toEqual([
        null, null, { markedAt: stamp, reason: "Keep for reference only" },
      ]);
      expect(timeline.deliveries[0]?.dispatches.map(({ pruned, explorerPath }) => [pruned, explorerPath])).toEqual([
        [false, `${delivery}/outbound/live.zip`], [true, `${delivery}/deliverable`],
      ]);
      expect(timeline.deliveries[0]?.chapterLines).toEqual([1]);
      expect(timeline.chapters.map(({ headingDate, deliveryRefs }) => [headingDate, deliveryRefs])).toEqual([
        ["2026-11", [delivered]], ["2026-11-30", [earlier]],
      ]);
      expect(timeline.slots).toMatchObject([{ slot: "official", pkg_id: id("e"), linkHealthy: true }]);
      const graph = StarMapSchema.parse(await getJson(projectApi(entryUrl, "star-map")));
      expect(graph).not.toHaveProperty("focusedSlot");
      const find = (hex: string) => graph.nodes.find(({ pkgId }) => pkgId === id(hex));
      expect(graph.nodes.filter(({ pkgId }) => pkgId === id("a"))).toHaveLength(1);
      expect(find("a")).toMatchObject({ title: "From the origin", cases: [one, two], dehydrated: true, depth: 0, deliveryFolders: [delivered, earlier, archiveFolder] });
      expect(find("2")?.title).toBe("Delivery Case");
      expect(find("1")?.title).toBe("base");
      expect(find("5")).toMatchObject({
        depth: 5, deep: true, hermeticity: "assumed-pure", trialPkgIds: [id("0")], foldedTrialCount: 1,
        verifications: [
          { pkgId: id("b"), preview: { path: `${verify}/out/index.html`, size: 9 } },
          { pkgId: id("f"), preview: { path: `${verifyAlt}/out/a/nested.html`, size: 5 } },
          { pkgId: id("6"), preview: { path: `${verifyImage}/out/chart.svg` } },
          { pkgId: id("7"), preview: { path: `${verifyReport}/out/report.md` } },
          { pkgId: id("8"), preview: { path: `${verifyReadme}/README.md` } },
        ],
      });
      expect(find("c")).toBeUndefined();
      expect(find("9")).toBeUndefined();
      expect(graph.edges).toContainEqual({ from: id("4"), to: id("5"), kind: "input", slot: "upstream" });
      expect(find("d")?.deliveryFolders).toEqual([archiveFolder]);
      expect(find("e")?.deliveryFolders).toEqual([]);
      expect(graph.edges).toContainEqual({ from: id("d"), to: id("5"), kind: "revised_from" });
      const refocused = StarMapSchema.parse(await getJson(projectApi(entryUrl, `star-map?focus=${earlier}`)));
      expect(refocused.focus).toBe(earlier);
      const alias = StarMapSchema.parse(await getJson(projectApi(entryUrl, `star-map?focus=delivery:${earlier}`)));
      expect(alias).toEqual(refocused);
      expect(refocused.nodes.find(({ pkgId }) => pkgId === id("2"))?.title).toBe("Newest outside focus");
      expect(refocused.nodes.find(({ pkgId }) => pkgId === id("5"))).toMatchObject({ trialPkgIds: [id("0")], foldedTrialCount: 1 });
      const latest = StarMapSchema.parse(await getJson(projectApi(entryUrl, "star-map?focus=")));
      expect(latest.nodes.find(({ pkgId }) => pkgId === id("2"))?.title).toBe("Newest outside focus");
      expect((await fetch(projectApi(entryUrl, "star-map?focus=..%2Foutside"))).status).toBe(400);
      expect((await fetch(projectApi(entryUrl, "star-map?focus=not-a-delivery"))).status).toBe(404);
    } finally {
      await server.stop(true);
    }
    expect(treeSnapshot(project)).toEqual(before);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test("focused Star-Map returns the repointed Slot target and members rather than the earlier Timeline card", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-viewer-slot-"));
  try {
    addPackage(project, { caseName: one, hex: "a", role: "source", slug: "survey" });
    const baseline = addPackage(project, { caseName: one, hex: "b", role: "build", slug: "baseline", input: "a" });
    addPackage(project, { caseName: two, hex: "c", role: "source", slug: "final-survey", title: "# Final survey" });
    const replacement = addPackage(project, {
      caseName: two, hex: "d", role: "build", slug: "new-baseline", title: "# New baseline", inputs: { final: "c" },
    });
    const slot = "registry/current/official";
    write(project, `${slot}/slot.yaml`, YAML.stringify({
      schema: "workdir-current-slot/v5", slot: "official", pkg_id: id("b"),
      pkg_relpath: `../../../${baseline}/out`, note: "Internal baseline", updated_at: stamp,
    }));
    linkDirectory(project, `${slot}/out`, path.join(project, baseline, "out"));

    const { server, entryUrl } = startViewer({ projectDir: project, port: 0 });
    try {
      const earlier = TimelineSchema.parse(await getJson(projectApi(entryUrl, "timeline")));
      expect(earlier.focus).toBeNull();
      expect(earlier.slots[0]).toMatchObject({ pkg_id: id("b"), members: [{ pkgId: id("a") }] });

      write(project, `${slot}/slot.yaml`, YAML.stringify({
        schema: "workdir-current-slot/v5", slot: "official", pkg_id: id("d"),
        pkg_relpath: `../../../${replacement}/out`, note: "New baseline accepted", updated_at: stamp,
      }));
      fs.unlinkSync(path.join(project, slot, "out"));
      linkDirectory(project, `${slot}/out`, path.join(project, replacement, "out"));
      const before = treeSnapshot(project);
      const graph = StarMapSchema.parse(await getJson(projectApi(entryUrl, "star-map?focus=slot:official")));
      expect(graph.focus).toBe("slot:official");
      expect(graph).toMatchObject({
        focusedSlot: {
          slot: "official", pkg_id: id("d"), note: "New baseline accepted", updated_at: stamp,
          outPath: `${slot}/out`, linkHealthy: true, targetCase: two, targetTitle: "New baseline",
          targetRole: "build", divergenceOverride: null, consistencyIssues: [],
          members: [{ name: "final", pkgId: id("c"), title: "Final survey", role: "source", dispatchedDeliveries: [] }],
        },
      });
      expect(graph.edges).toContainEqual({ from: id("c"), to: id("d"), kind: "input", slot: "final" });
      expect(graph.nodes.find(({ pkgId }) => pkgId === id("b"))?.deliveryFolders).toEqual([]);
      expect(graph.edges).toContainEqual({ from: id("a"), to: id("b"), kind: "input", slot: "upstream" });
      expect((await fetch(projectApi(entryUrl, "star-map?focus=slot:unknown"))).status).toBe(404);
      for (const query of ["focus=slot:", "focus=slot:Official", "focus=slot:..%2Fofficial", "focus=delivery:", "focus=slot:official&focus=other"]) {
        expect((await fetch(projectApi(entryUrl, `star-map?${query}`))).status).toBe(400);
      }
      expect(treeSnapshot(project)).toEqual(before);
    } finally {
      await server.stop(true);
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test("Current Slot members and dispatches retain divergence when a same-ID copy lacks provenance", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-viewer-members-"));
  try {
    addPackage(project, { caseName: one, hex: "a", role: "source", slug: "survey", title: "# Internal survey", files: { "survey.gpkg": "old" } });
    const localSurvey = addPackage(project, {
      caseName: two, hex: "a", role: "source", slug: "survey", origin: one,
      title: "# Local survey", files: { "survey.gpkg": "old" },
    });
    const revision = addPackage(project, {
      caseName: one, hex: "b", role: "source", slug: "survey", title: "# Revised survey", previous: "a", files: { "survey.gpkg": "new" },
    });
    addPackage(project, {
      caseName: one, hex: "b", role: "source", slug: "alias", origin: "external-origin",
      files: { "survey.gpkg": "new" },
    });
    const product = { hex: "c", role: "build", slug: "result", origin: "external-origin", input: "a" } as const;
    const delivered = addPackage(project, { ...product, caseName: one, title: "# Title in Delivery Case" });
    const current = addPackage(project, { ...product, caseName: two, title: "# Title in Slot Case" });
    fs.utimesSync(path.join(project, delivered, "README.md"), new Date("2026-12-02"), new Date("2026-12-02"));
    fs.utimesSync(path.join(project, current, "README.md"), new Date("2026-12-01"), new Date("2026-12-01"));
    const baseline = addPackage(project, {
      caseName: two, hex: "d", role: "build", slug: "baseline", title: "# Official baseline",
      inputs: { internal: "a", product: "c", revision: "b", unavailable: "f" },
    });
    const unrelated = addPackage(project, { caseName: two, hex: "e", role: "source", slug: "unrelated" });
    const ineligible = "2026-11-02-ineligible";
    const unavailable = addPackage(project, { caseName: ineligible, hex: "f", role: "source", slug: "private", title: "# Ineligible metadata" });
    fs.rmdirSync(path.join(project, ineligible, "drafts"));

    write(project, "deliveries/sent/delivery.yaml", YAML.stringify({
      schema: "workdir-delivery/v5", title: "Sent result", created_at: stamp,
      build: { pkg_id: id("c"), relpath: `../../${delivered}/out` }, verifications: [],
      dispatches: [
        { id: "d01", sent_at: stamp, recipient: "Reviewer", channel: "mail", operator: "Engineer" },
        { id: "d02", sent_at: stamp, recipient: "Team", channel: "mail", operator: "Engineer" },
      ],
    }));
    write(project, "deliveries/pending/delivery.yaml", YAML.stringify({
      schema: "workdir-delivery/v5", title: "Pending result", created_at: stamp,
      build: { pkg_id: id("c"), relpath: `../../${current}/out` }, verifications: [], dispatches: [],
    }));
    const override = { acknowledged_at: stamp, reason: "Compare both survey variants", finding_count: 1 };
    for (const [slug, hex, target] of [
      ["official", "d", baseline], ["plans", "b", revision], ["reference", "e", unrelated], ["missing", "f", unavailable],
    ] as const) {
      const slot = `registry/current/${slug}`;
      write(project, `${slot}/slot.yaml`, YAML.stringify({
        schema: "workdir-current-slot/v5", slot: slug, pkg_id: id(hex),
        pkg_relpath: `../../../${target}/out`, note: "An explicit baseline", updated_at: stamp,
        ...(slug === "official" ? { divergence_override: override } : {}),
      }));
      if (slug !== "missing") linkDirectory(project, `${slot}/out`, path.join(project, target, "out"));
    }

    const before = treeSnapshot(project);
    const { server, entryUrl } = startViewer({ projectDir: project, port: 0 });
    try {
      const timeline = TimelineSchema.parse(await getJson(projectApi(entryUrl, "timeline")));
      const slots = new Map(timeline.slots.map((slot) => [slot.slot, slot]));
      const finding = {
        left: { pkgId: id("a"), roots: ["official"] },
        right: { pkgId: id("b"), roots: ["official", "plans"] },
        signals: ["revised_from_chain", "origin_case_slug"], outputsEqual: false,
        diffSummary: { onlyInLeft: [], onlyInRight: [], modified: ["survey.gpkg"] },
      } satisfies SlotConsistencyFinding;
      expect(slots.get("official")).toMatchObject({
        targetTitle: "Official baseline", targetRole: "build", targetCase: two, linkHealthy: true,
        divergenceOverride: override,
        members: [
          { name: "internal", pkgId: id("a"), title: "Internal survey", role: "source", dispatchedDeliveries: [] },
          { name: "product", pkgId: id("c"), title: "Title in Slot Case", role: "build",
            dispatchedDeliveries: [{ folder: "sent", title: "Sent result", dispatchCount: 2 }] },
          { name: "revision", pkgId: id("b"), title: "Revised survey", role: "source", dispatchedDeliveries: [] },
          { name: "unavailable", pkgId: id("f"), title: null, role: null, dispatchedDeliveries: [] },
        ],
      });
      expect(slots.get("official")?.consistencyIssues).toEqual([finding]);
      expect(slots.get("plans")).toMatchObject({
        targetTitle: "Revised survey", targetRole: "source", targetCase: one, divergenceOverride: null, members: [],
      });
      expect(slots.get("plans")?.consistencyIssues).toEqual([finding]);
      expect(slots.get("reference")?.consistencyIssues).toEqual([]);
      expect(slots.get("missing")).toMatchObject({
        targetTitle: null, targetRole: null, targetCase: null, members: [], consistencyIssues: [], linkHealthy: false,
      });

      const graph = StarMapSchema.parse(await getJson(projectApi(entryUrl, "star-map?focus=slot:official")));
      expect(graph).toMatchObject({ focusedSlot: slots.get("official") });
      expect(graph.nodes.find(({ pkgId }) => pkgId === id("a"))).toMatchObject({
        title: "Internal survey", packagePath: localSurvey,
      });
      expect(graph.nodes.find(({ pkgId }) => pkgId === id("b"))?.packagePath).toBe(revision);
      expect(graph.nodes.find(({ pkgId }) => pkgId === id("c"))?.title).toBe("Title in Slot Case");
      expect(graph.nodes.some(({ pkgId }) => pkgId === id("f"))).toBe(false);
      const plansGraph = StarMapSchema.parse(await getJson(projectApi(entryUrl, "star-map?focus=slot:plans")));
      expect(plansGraph.nodes.find(({ pkgId }) => pkgId === id("b"))?.packagePath).toBe(revision);
      expect((await fetch(projectApi(entryUrl, "star-map?focus=slot:missing"))).status).toBe(404);
    } finally {
      await server.stop(true);
    }
    expect(treeSnapshot(project)).toEqual(before);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test("Retitle updates the README headings the Viewer recognizes without rewriting authored examples", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-viewer-retitle-"));
  const project = path.join(root, "project");
  try {
    const atxPrefix = "\uFEFF  ````md\r\n# Example\r\n```\r\n# Still in the example\r\n````\r\n\r\n";
    const atxSuffix = "\r\n\r\nBody keeps its trailing spaces.  \n## Subheading";
    const setextPrefix = "~~~md\nFenced title\n============\n~~~ not a closer\n# Example\n~~~~\n\n";
    const setextSuffix = "\n\nKeep this body.\n";
    const fenceOnly = "~~~md\r\n# Example only\r\n~~~";
    const pkg = { hex: "a", role: "build", slug: "baseline" } as const;
    const atx = addPackage(project, { ...pkg, caseName: one, title: `${atxPrefix}  # Authored title ###${atxSuffix}` });
    const setext = addPackage(project, {
      ...pkg, caseName: two, origin: one, title: `${setextPrefix}Other copy\n==========${setextSuffix}`,
    });
    const noHeading = addPackage(project, {
      ...pkg, caseName: "2026-12-01-third", origin: one, title: `\uFEFF${fenceOnly}`,
    });
    const config = write(root, "wpkg.config.json", JSON.stringify({ defaultRoot: root }));
    const { server, entryUrl } = startViewer({ projectDir: project, port: 0 });
    try {
      const title = async () => StarMapSchema.parse(await getJson(projectApi(entryUrl, "star-map"))).nodes[0]?.title;
      expect(await title()).toBe("Authored title");
      let stdout = "";
      let stderr = "";
      const code = await runWpkgCli(["project", "retitle", id("a"), "New title", "--config", config, "--json"], {
        cwd: project, streams: {
          stdout: { write: (line) => { stdout += line; } },
          stderr: { write: (line) => { stderr += line; } },
        },
      });
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(CliEnvelopeSchema.parse(JSON.parse(stdout)).ok).toBe(true);
      expect(fs.readFileSync(path.join(project, atx, "README.md"), "utf8")).toBe(`${atxPrefix}# New title${atxSuffix}`);
      expect(fs.readFileSync(path.join(project, setext, "README.md"), "utf8")).toBe(`${setextPrefix}# New title${setextSuffix}`);
      expect(fs.readFileSync(path.join(project, noHeading, "README.md"), "utf8")).toBe(`\uFEFF# New title\r\n${fenceOnly}`);
      expect(await title()).toBe("New title");
    } finally {
      await server.stop(true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function postWithHost(url: URL, host: string): Promise<number | undefined> {
  const { promise, resolve, reject } = Promise.withResolvers<number | undefined>();
  const body = JSON.stringify({ path: "notes.md" });
  const outgoing = request(projectApi(url, "open-file"), {
    method: "POST", headers: { host, origin: url.origin, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
  }, (response) => {
    response.resume();
    resolve(response.statusCode);
  });
  outgoing.on("error", reject);
  outgoing.end(body);
  return promise;
}

test("only same-origin confined handoffs reach the launcher and default apps never receive commands", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-viewer-os-"));
  const project = path.join(root, "project");
  try {
    const readme = write(project, "notes.md", "# Notes");
    const bundle = write(project, "deliveries/ready/outbound/bundle.zip", "archive");
    const outside = write(root, "outside/secret.md", "private");
    write(project, "run.ps1", "exit 1");
    write(project, "run.exe", "command");
    write(project, "run.cmd", "exit /b 1");
    write(project, "run.lnk", "shortcut");
    write(project, "scripts/runner.txt", "exit 1");
    write(project, "legacy/workdir-dag.yaml", "schema: frozen");
    write(project, "legacy/notes.md", "frozen");
    linkDirectory(project, "escape", path.dirname(outside));
    linkDirectory(project, "internal-alias", path.join(project, "scripts"));
    const launches: ViewerLaunch[] = [];
    const before = treeSnapshot(project);
    const { server, entryUrl } = startViewer({ projectDir: project, launcher: (launch) => { launches.push(launch); } });
    try {
      const post = (route: string, target: unknown, headers: Record<string, string> = {}, origin = entryUrl.origin) =>
        fetch(projectApi(entryUrl, route), {
          method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}), ...headers },
          body: JSON.stringify(target),
        });
      expect((await post("open-file", { path: "notes.md" })).status).toBe(200);
      expect((await post("open-explorer", { path: "deliveries/ready/outbound/bundle.zip" })).status).toBe(200);
      expect((await post("open-explorer", { path: "." })).status).toBe(200);
      for (const invalid of ["../outside/secret.md", "deliveries/../notes.md", outside, "C:/outside/secret.md", "notes.md:evil.ps1", "run.cmd.", "NUL.txt"]) {
        expect((await post("open-file", { path: invalid })).status).toBe(400);
      }
      for (const forbidden of ["escape/secret.md", "legacy/notes.md", "run.ps1", "run.exe", "run.cmd", "run.lnk", "scripts/runner.txt", "internal-alias/runner.txt"]) {
        expect((await post("open-file", { path: forbidden })).status).toBe(403);
      }
      expect((await post("open-explorer", { path: "escape" })).status).toBe(403);
      expect((await fetch(projectApi(entryUrl, "open-file"))).status).toBe(405);
      expect((await post("open-file", { path: "notes.md", extra: true })).status).toBe(400);
      expect((await post("open-file", { path: "notes.md" }, { "Content-Type": "text/plain" })).status).toBe(400);
      for (const origin of ["", "null", "https://example.test"]) {
        expect((await post("open-file", { path: "notes.md" }, {}, origin)).status).toBe(403);
      }
      expect((await post("open-file", { path: "notes.md" }, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
      expect(await postWithHost(entryUrl, `localhost:${entryUrl.port}`)).toBe(403);
      expect(launches).toEqual([
        { kind: "open-file", path: fs.realpathSync(readme) },
        { kind: "open-explorer", path: fs.realpathSync(bundle), select: true },
        { kind: "open-explorer", path: fs.realpathSync(project), select: false },
      ]);
    } finally {
      await server.stop(true);
    }
    expect(treeSnapshot(project)).toEqual(before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the index discovers Projects on refresh and confines each scoped route to its active Project", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-viewer-index-"));
  try {
    const defaultRoot = path.join(root, "workdirs");
    const { server, entryUrl } = startViewer({ defaultRoot });
    try {
      expect(entryUrl.pathname).toBe("/");
      const index = await fetch(entryUrl);
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type")).toContain("text/html");
      expect(await getProjectNames(entryUrl)).toEqual([]);

      write(defaultRoot, "zeta/registry/.keep", "");
      write(defaultRoot, "zeta/notes.md", "registry Project");
      write(defaultRoot, "A% Site/deliveries/.keep", "");
      write(defaultRoot, "A% Site/notes.md", "delivery Project");
      addPackage(path.join(defaultRoot, "case-only"), { caseName: one, hex: "a", role: "source", slug: "input" });
      write(defaultRoot, ".hidden/registry/.keep", "");
      write(defaultRoot, "plain/notes.md", "");
      write(defaultRoot, "frozen/registry/.keep", "");
      write(defaultRoot, "frozen/workdir-dag.yaml", "schema: frozen");
      linkDirectory(defaultRoot, "linked", path.join(defaultRoot, "A% Site"));
      expect(await getProjectNames(entryUrl)).toEqual(["A% Site", "case-only", "zeta"]);

      const delivery = new URL("/p/A%25%20Site/", entryUrl);
      const registry = new URL("/p/zeta/", entryUrl);
      expect((await fetch(delivery)).status).toBe(200);
      expect(await (await fetch(artifactUrl(delivery, "notes.md"))).text()).toBe("delivery Project");
      expect(await (await fetch(artifactUrl(registry, "notes.md"))).text()).toBe("registry Project");
      expect((await fetch(new URL("/api/timeline", entryUrl))).status).toBe(404);
      for (const name of ["frozen", "linked", "missing"]) {
        const unavailable = new URL(`/p/${name}/`, entryUrl);
        expect((await fetch(unavailable)).status).toBe(404);
        expect((await fetch(projectApi(unavailable, "timeline"))).status).toBe(404);
      }

      write(defaultRoot, "A% Site/workdir-dag.yaml", "schema: frozen");
      expect((await fetch(artifactUrl(delivery, "notes.md"))).status).toBe(404);
      expect(await getProjectNames(entryUrl)).toEqual(["case-only", "zeta"]);
    } finally {
      await server.stop(true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sealed HTML and relative images use the exact Package copy URL without relaxing the raw-query policy", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-viewer-sealed-"));
  try {
    const project = path.join(root, "Reports %");
    const report = '<img src="assets/chart.svg" alt="Report chart">';
    const image = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>';
    const pkg = {
      hex: "a", slug: "report", role: "build",
      files: { "web/report page.html": report, "web/assets/chart.svg": image },
    } as const;
    addPackage(project, { ...pkg, caseName: one });
    const copy = addPackage(project, { ...pkg, caseName: two, origin: one });
    write(project, `${copy}/out/web/unlisted.html`, "not in the Manifest");
    const { server, entryUrl } = startViewer({ projectDir: project });
    try {
      const copyPrefix = `/p/Reports%20%25/artifacts/${encodeURIComponent(id("a"))}/${two}/report-aaaaaaaa/`;
      const reportPath = `${copy}/out/web/report page.html`;
      const metadata = ViewerArtifactSchema.parse(await getJson(artifactUrl(entryUrl, reportPath, "artifact")));
      const reportUrl = `${copyPrefix}web/report%20page.html`;
      expect(metadata.rawUrl).toBe(reportUrl);

      const page = await fetch(new URL(reportUrl, entryUrl));
      expect(page.status).toBe(200);
      expect(await page.text()).toBe(report);
      const csp = page.headers.get("content-security-policy");
      expect(csp).toContain("sandbox allow-scripts;");
      expect(csp).not.toContain("allow-same-origin");
      expect(csp).toContain("connect-src 'none'");
      expect(csp?.match(/(?:^|;\s*)img-src ([^;]+)/)?.[1]?.split(/\s+/).sort()).toEqual(
        ["data:", "blob:", new URL(copyPrefix, entryUrl).href].sort(),
      );

      const asset = await fetch(new URL("assets/chart.svg", page.url));
      expect(asset.headers.get("content-type")).toStartWith("image/svg+xml");
      expect(await asset.text()).toBe(image);
      expect((await fetch(new URL(`${copyPrefix}web/unlisted.html`, entryUrl))).status).toBe(404);
      const wrongId = page.url.replace(encodeURIComponent(id("a")), encodeURIComponent(id("b")));
      expect((await fetch(wrongId)).status).toBe(404);
      const wrongCase = page.url.replace(`/${two}/`, "/2026-11-29-missing/");
      expect((await fetch(wrongCase)).status).toBe(404);

      const raw = await fetch(artifactUrl(entryUrl, reportPath));
      const rawCsp = raw.headers.get("content-security-policy");
      expect(rawCsp?.match(/(?:^|;\s*)img-src ([^;]+)/)?.[1]).toBe("data: blob:");
    } finally {
      await server.stop(true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.serial("view prints the index URL on the requested port and refuses an occupied port", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-viewer-port-"));
  try {
    const config = write(root, "wpkg.config.json", JSON.stringify({ defaultRoot: path.join(root, "workdirs") }));
    const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = occupied.url.port;
    const args = ["view", "--port", port, "--config", config];
    try {
      const blocked = launchViewerCli(args, root);
      try {
        await blocked.ready;
        expect(blocked.output().envelope.ok).toBe(false);
        expect(await blocked.execution).not.toBe(0);
      } finally {
        process.emit("SIGTERM", "SIGTERM");
        await blocked.execution;
      }
    } finally {
      await occupied.stop(true);
    }

    const running = launchViewerCli(args, root);
    try {
      await running.ready;
      const { envelope } = running.output();
      expect(envelope.ok).toBe(true);
      const url = new URL(ViewerSessionSchema.parse(envelope.data).url);
      expect(url.href).toBe(`http://127.0.0.1:${port}/`);
      expect((await fetch(url)).status).toBe(200);
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await running.execution;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.serial("both Viewer commands resolve and validate the port with flag, environment, then config dotenv precedence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-viewer-port-policy-"));
  try {
    const cwd = path.join(root, "cwd");
    write(cwd, ".env", "WPKG_VIEWER_PORT=wrong-directory\n");
    const defaultRoot = path.join(root, "workdirs");
    write(defaultRoot, "example/registry/.keep", "");
    const configDir = path.join(root, "config");
    const config = write(configDir, "viewer.json", JSON.stringify({ defaultRoot }));

    const reservationOptions = { hostname: "127.0.0.1", port: 0, fetch: () => new Response() };
    const dotenvReservation = Bun.serve(reservationOptions);
    const dotenvPort = dotenvReservation.url.port;
    let overridePort: string;
    try {
      const overrideReservation = Bun.serve(reservationOptions);
      overridePort = overrideReservation.url.port;
      await overrideReservation.stop(true);
    } finally {
      await dotenvReservation.stop(true);
    }

    const cases = [
      { name: "adjacent dotenv", dotenv: dotenvPort, expectedPort: dotenvPort },
      { name: "environment overrides dotenv", dotenv: dotenvPort, environment: overridePort, expectedPort: overridePort },
      { name: "flag overrides invalid lower values", dotenv: "1e3", environment: "invalid", flag: overridePort, expectedPort: overridePort },
      { name: "invalid environment shadows valid dotenv", dotenv: dotenvPort, environment: "" },
      { name: "invalid dotenv", dotenv: "1e3" },
    ];
    for (const route of [
      { command: "view", args: ["view", "--config", config], env: {}, pathname: "/" },
      { command: "project view", args: ["project", "view", "example"], env: { WPKG_CONFIG: config }, pathname: "/p/example/" },
    ]) {
      for (const { name, dotenv, environment, flag, expectedPort } of cases) {
        write(configDir, ".env", `WPKG_VIEWER_PORT=${dotenv}\n`);
        const args = flag === undefined ? route.args : [...route.args, "--port", flag];
        const env = environment === undefined ? route.env : { ...route.env, WPKG_VIEWER_PORT: environment };
        const cli = launchViewerCli(args, cwd, env);
        const scenario = `${route.command}: ${name}`;
        try {
          await cli.ready;
          const { envelope } = cli.output();
          if (expectedPort === undefined) {
            expect(envelope, scenario).toMatchObject({
              ok: false, exitCode: 2, error: { code: "INVALID_VIEWER_PORT" },
            });
            expect(await cli.execution, scenario).toBe(2);
          } else {
            expect(envelope.ok, scenario).toBe(true);
            const url = ViewerSessionSchema.parse(envelope.data).url;
            expect(url, scenario).toBe(`http://127.0.0.1:${expectedPort}${route.pathname}`);
            expect(await getProjectNames(new URL(url)), scenario).toEqual(["example"]);
          }
        } finally {
          process.emit("SIGTERM", "SIGTERM");
          await cli.execution;
        }
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test.serial("project view isolates an explicit external Project of the same name and stops on signal", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-viewer-cli-"));
  try {
    const defaultRoot = path.join(root, "workdirs");
    write(defaultRoot, "project/registry/.keep", "");
    write(defaultRoot, "project/notes.md", "configured Project");
    write(defaultRoot, "other/registry/.keep", "");
    const project = path.join(root, "external", "project");
    write(project, "registry/.keep", "");
    write(project, "notes.md", "explicit Project");
    const config = write(root, "wpkg.config.json", JSON.stringify({ defaultRoot }));
    const { execution, ready, output } = launchViewerCli(["project", "view", project, "--config", config], project);
    try {
      await ready;
      const { envelope, stderr } = output();
      expect(envelope.ok).toBe(true);
      const url = new URL(ViewerSessionSchema.parse(envelope.data).url);
      expect(url.hostname).toBe("127.0.0.1");
      expect(url.pathname).toBe("/p/project/");
      expect(await getProjectNames(url)).toEqual(["project"]);
      expect(await (await fetch(artifactUrl(url, "notes.md"))).text()).toBe("explicit Project");
      expect((await fetch(new URL("/api/p/other/timeline", url))).status).toBe(404);
      const page = await fetch(url);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
      const html = await page.text();
      expect(html).not.toMatch(/(?:src|href)=["'](?:https?:)?\/\//i);
      expect(html).toContain('src="/assets/app.js"');
      expect(html).toContain('href="/assets/app.css"');
      for (const [asset, format] of Object.entries({
        "/assets/app.js": "javascript",
        "/assets/app.css": "text/css",
        "/assets/preview-worker.js": "javascript",
      })) {
        const response = await fetch(new URL(asset, url));
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain(format);
        const body = await response.text();
        expect(body.length).toBeGreaterThan(100);
        if (format === "text/css") {
          for (const [, resource] of body.matchAll(/url\(["']?([^"'()]+)["']?\)/g)) {
            if (resource === undefined || resource.startsWith("#") || resource.startsWith("data:image/png;base64,")) continue;
            const image = new URL(resource, response.url);
            expect(image.origin).toBe(url.origin);
            const loaded = await fetch(image);
            expect(loaded.status).toBe(200);
            expect(loaded.headers.get("content-type")).toBe("image/png");
            await loaded.arrayBuffer();
          }
        }
      }
      const head = await fetch(new URL("/assets/app.js", url), { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      expect((await fetch(new URL("/assets/parquet-worker.js", url))).status).toBe(404);
      expect(TimelineSchema.parse(await getJson(projectApi(url, "timeline"))).deliveries).toEqual([]);
      expect(stderr).toBe("");
      process.emit("SIGINT", "SIGINT");
      expect(await execution).toBe(0);
      await expect(fetch(projectApi(url, "timeline"))).rejects.toThrow();
    } finally {
      process.emit("SIGTERM", "SIGTERM");
      await execution;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
