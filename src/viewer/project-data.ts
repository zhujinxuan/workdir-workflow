import fs from "node:fs";
import path from "node:path";
import { readSlotYaml, resolveSlotStorage } from "../core/current-slot.ts";
import { readDeliveryYaml } from "../core/delivery.ts";
import { parseTimelineMarkdown } from "../core/timeline.ts";
import { lineageDepth } from "../core/lineage.ts";
import { findMarkdownH1 } from "../core/markdown-heading.ts";
import type { DeliveryVerification } from "../schemas/delivery.ts";
import { PackageManifestSchema, type PackageManifest, type Sha256Prefixed } from "../schemas/package.ts";
import { ViewerPathSchema, type VerifyPreview, type ViewerEdge, type ViewerNode, type ViewerStarMap, type ViewerTimeline } from "../schemas/viewer.ts";
import { projectRelativePath, resolveViewerPath, ViewerPathError } from "./paths.ts";

type Delivery = ViewerTimeline["deliveries"][number];

interface ProjectTimeline {
  readonly timeline: ViewerTimeline;
  readonly attachments: ReadonlyMap<string, readonly DeliveryVerification[]>;
}

function inspect(projectDir: string, relative: string) {
  try {
    return resolveViewerPath(projectDir, relative);
  } catch (error) {
    if (error instanceof ViewerPathError) return undefined;
    throw error;
  }
}

function file(projectDir: string, relative: string) {
  const target = inspect(projectDir, relative);
  return target?.stat.isFile() ? target : undefined;
}

function folders(projectDir: string, relative: string, allowSlotPointers = false): string[] {
  const target = inspect(projectDir, relative);
  if (!target?.stat.isDirectory()) return [];
  return fs.readdirSync(target.absolute, { withFileTypes: true })
    .filter((entry) => (entry.isDirectory() || (allowSlotPointers && entry.isSymbolicLink())) && !entry.name.startsWith(".") && ViewerPathSchema.safeParse(entry.name).success)
    .map((entry) => entry.name)
    .sort();
}

function metadataRelative(projectDir: string, parent: string, persisted: string) {
  return projectRelativePath(projectDir, path.resolve(projectDir, parent, persisted));
}

function deliveryCase(projectDir: string, deliveryDir: string, persisted: string): string | null {
  const relative = metadataRelative(projectDir, deliveryDir, persisted);
  const target = relative === undefined ? undefined : inspect(projectDir, relative);
  if (!target?.stat.isDirectory()) return null;
  const storePath = projectRelativePath(projectDir, target.absolute)?.split("/");
  if (storePath?.length !== 4 || storePath[1] !== "store" || storePath[3] !== "out") return null;
  return storePath[0] ?? null;
}

export function readProjectTimeline(projectDir: string): ProjectTimeline {
  const deliveries: Delivery[] = [];
  const attachments = new Map<string, readonly DeliveryVerification[]>();
  for (const folder of folders(projectDir, "deliveries")) {
    const directory = `deliveries/${folder}`;
    const ledger = file(projectDir, `${directory}/delivery.yaml`);
    if (ledger === undefined) continue;
    const data = readDeliveryYaml(ledger.absolute);
    const deliverablePath = `${directory}/deliverable`;
    deliveries.push({
      folder,
      title: data.title ?? folder,
      createdAt: data.created_at,
      pkgId: data.build.pkg_id,
      caseName: deliveryCase(projectDir, directory, data.build.relpath),
      deliverablePath,
      dispatches: data.dispatches.map((dispatch) => {
        const bundle = dispatch.bundle_file === undefined ? undefined : metadataRelative(projectDir, directory, dispatch.bundle_file);
        const available = bundle !== undefined && file(projectDir, bundle) !== undefined;
        return {
          ...dispatch,
          pruned: dispatch.bundle_file !== undefined && !available,
          explorerPath: available ? bundle : deliverablePath,
        };
      }),
      chapterLines: [],
    });
    attachments.set(folder, data.verifications);
  }
  deliveries.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || compareText(a.folder, b.folder));

  const deliveryByFolder = new Map(deliveries.map((delivery) => [delivery.folder, delivery]));
  const markdown = file(projectDir, "registry/timeline.md");
  const chapters = markdown === undefined ? [] : parseTimelineMarkdown(fs.readFileSync(markdown.absolute, "utf8"));
  for (const chapter of chapters) {
    const refs = new Set<string>();
    for (const raw of chapter.deliveryRefs) {
      let folder = raw;
      if (!deliveryByFolder.has(raw)) {
        try {
          const decoded = decodeURIComponent(raw);
          if (deliveryByFolder.has(decoded)) folder = decoded;
        } catch {
          // A literal '%' in a folder name is valid; it is not necessarily URL encoding.
        }
      }
      if (refs.has(folder)) continue;
      refs.add(folder);
      deliveryByFolder.get(folder)?.chapterLines.push(chapter.lineNumber);
    }
    chapter.deliveryRefs = [...refs];
  }

  const slots: ViewerTimeline["slots"] = [];
  for (const folder of folders(projectDir, "registry/current", true)) {
    const directory = `registry/current/${folder}`;
    const storage = resolveSlotStorage(path.join(projectDir, directory));
    if (storage === undefined) continue;
    const stored = projectRelativePath(projectDir, storage.dir);
    if (stored === undefined) continue;
    const metadata = file(projectDir, `${stored}/slot.yaml`);
    if (metadata === undefined) continue;
    const { schema: _schema, pkg_relpath, ...data } = readSlotYaml(metadata.absolute);
    if (data.slot !== folder) continue;
    const outPath = `${directory}/out`;
    const actual = inspect(projectDir, `${stored}/out`);
    const relative = metadataRelative(projectDir, directory, pkg_relpath);
    const expected = relative === undefined ? undefined : inspect(projectDir, relative);
    slots.push({
      ...data,
      outPath,
      linkHealthy: !storage.moved && actual?.stat.isDirectory() === true && expected?.stat.isDirectory() === true &&
        path.relative(actual.absolute, expected.absolute) === "" &&
        fs.lstatSync(path.join(storage.dir, "out")).isSymbolicLink(),
    });
  }

  return { timeline: { project: path.basename(projectDir), focus: deliveries[0]?.folder ?? null, deliveries, chapters, slots }, attachments };
}

interface PackageCopy {
  readonly manifest: PackageManifest;
  readonly caseName: string;
  readonly packagePath: string;
  readonly readmeSize: number | undefined;
  readonly readmeMtime: number | undefined;
  readonly title: string | undefined;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type PackageTitleCandidate = Pick<PackageCopy, "caseName" | "packagePath" | "readmeMtime" | "title"> & {
  readonly manifest: { readonly meta: Pick<PackageManifest["meta"], "origin_case" | "slug"> };
};

export function preferredCopy<T extends PackageTitleCandidate>(copies: readonly T[], focusedCase: string | null): T {
  const origin = (copy: T) => copy.caseName === copy.manifest.meta.origin_case;
  const focused = (copy: T) => copy.caseName === focusedCase;
  let titled: T | undefined;
  let atOrigin: T | undefined;
  let atFocus: T | undefined;
  for (const copy of copies) {
    if (origin(copy)) atOrigin ??= copy;
    if (focused(copy)) atFocus ??= copy;
    if (copy.title === undefined) continue;
    if (titled === undefined || (Number(origin(titled)) - Number(origin(copy)) ||
      Number(focused(titled)) - Number(focused(copy)) ||
      (titled.readmeMtime ?? 0) - (copy.readmeMtime ?? 0) ||
      compareText(copy.manifest.meta.slug, titled.manifest.meta.slug) || compareText(copy.packagePath, titled.packagePath)) < 0) {
      titled = copy;
    }
  }
  const preferred = titled ?? atOrigin ?? atFocus ?? copies[0];
  if (preferred === undefined) throw new Error("Expected at least one copy of the Store Package");
  return preferred;
}

function packageCopies(projectDir: string): Map<Sha256Prefixed, PackageCopy[]> {
  const copiesById = new Map<Sha256Prefixed, PackageCopy[]>();
  for (const caseName of folders(projectDir, ".")) {
    if (caseName === "deliveries" || caseName === "registry" || !inspect(projectDir, `${caseName}/drafts`)?.stat.isDirectory()) continue;
    const store = `${caseName}/store`;
    for (const directory of folders(projectDir, store)) {
      const packagePath = `${store}/${directory}`;
      const metadata = file(projectDir, `${packagePath}/manifest.json`);
      if (metadata === undefined) continue;
      const manifest = PackageManifestSchema.parse(JSON.parse(fs.readFileSync(metadata.absolute, "utf8")));
      const readme = file(projectDir, `${packagePath}/README.md`);
      const copy: PackageCopy = {
        manifest, caseName, packagePath,
        readmeSize: readme?.stat.size,
        readmeMtime: readme?.stat.mtimeMs,
        title: readme && findMarkdownH1(fs.readFileSync(readme.absolute, "utf8"))?.title,
      };
      const copies = copiesById.get(manifest.pkg_id);
      if (copies === undefined) copiesById.set(manifest.pkg_id, [copy]);
      else copies.push(copy);
    }
  }
  return copiesById;
}

function verifyPreview(projectDir: string, verify: ViewerNode, readmeSize: number | undefined): VerifyPreview | null {
  let best: VerifyPreview | null = null;
  let bestRank = Infinity;
  for (const output of verify.outputs) {
    const ext = path.posix.extname(output.path).toLowerCase();
    const rank = output.path === "index.html" ? 0 : ext === ".html" ? 1 :
      ext === ".png" || ext === ".svg" ? 2 : output.path === "report.md" ? 3 : Infinity;
    if (rank === Infinity || rank > bestRank ||
      (rank === bestRank && best !== null && compareText(output.projectPath, best.path) >= 0)) continue;
    if (file(projectDir, output.projectPath) === undefined) continue;
    best = { path: output.projectPath, size: output.size, sha256: output.sha256 };
    bestRank = rank;
  }
  if (best !== null) return best;
  return verify.readmePath !== null && readmeSize !== undefined ? { path: verify.readmePath, size: readmeSize } : null;
}

/** Returns the full graph so client-side Delivery selection and trial expansion need not re-scan it. */
export function readStarMap(projectDir: string, focus?: string): ViewerStarMap | undefined {
  const { timeline, attachments } = readProjectTimeline(projectDir);
  const folder = focus === "" ? null : focus ?? timeline.focus;
  const delivery = timeline.deliveries.find((item) => item.folder === folder);
  if (folder !== null && delivery === undefined) return undefined;
  const nodes = new Map<Sha256Prefixed, ViewerNode>();
  const preferred = new Map<Sha256Prefixed, PackageCopy>();
  for (const [pkgId, copies] of packageCopies(projectDir)) {
    const copy = preferredCopy(copies, delivery?.caseName ?? null);
    const { manifest, packagePath } = copy;
    const outputs = manifest.outputs.flatMap((output) => {
      const projectPath = `${packagePath}/out/${output.path}`;
      return ViewerPathSchema.safeParse(projectPath).success ? [{ ...output, projectPath }] : [];
    });
    nodes.set(pkgId, {
      pkgId, packagePath,
      caseName: copy.caseName,
      cases: [...new Set(copies.map((item) => item.caseName))],
      title: copy.title ?? manifest.meta.slug,
      slug: manifest.meta.slug,
      role: manifest.identity.role,
      specPath: file(projectDir, `${packagePath}/spec.yaml`) === undefined ? null : `${packagePath}/spec.yaml`,
      manifestPath: `${packagePath}/manifest.json`,
      readmePath: copy.readmeSize === undefined ? null : `${packagePath}/README.md`,
      inputs: manifest.identity.inputs,
      outputs,
      depth: 0,
      deep: false,
      hermeticity: manifest.meta.hermeticity,
      dehydrated: manifest.identity.role === "source" && outputs.some((output) => file(projectDir, output.projectPath) === undefined),
      deliveryFolders: [],
      trialPkgIds: [],
      foldedTrialCount: 0,
      verifications: [],
    });
    preferred.set(pkgId, copy);
  }

  const visiting = new Set<Sha256Prefixed>();
  const visited = new Set<Sha256Prefixed>();
  const edges: ViewerEdge[] = [];
  function measure(node: ViewerNode): number {
    if (visited.has(node.pkgId)) return node.depth;
    if (visiting.has(node.pkgId)) throw new Error(`Cycle in Viewer input lineage at ${node.pkgId}`);
    visiting.add(node.pkgId);
    let max = 0;
    for (const [slot, input] of Object.entries(node.inputs)) {
      const upstream = nodes.get(input.pkg);
      if (upstream === undefined) continue;
      edges.push({ from: input.pkg, to: node.pkgId, kind: "input", slot });
      max = Math.max(max, measure(upstream));
    }
    node.depth = lineageDepth(node.role, max);
    node.deep = node.depth > 4;
    visiting.delete(node.pkgId);
    visited.add(node.pkgId);
    return node.depth;
  }

  const previews = new Map<Sha256Prefixed, VerifyPreview | null>();
  for (const item of timeline.deliveries) {
    const build = nodes.get(item.pkgId);
    if (build?.role !== "build") continue;
    const reachable = [build];
    for (const attach of attachments.get(item.folder) ?? []) {
      const verify = nodes.get(attach.pkg_id);
      if (verify?.role !== "verify") continue;
      reachable.push(verify);
      const existing = build.verifications.find((entry) => entry.pkgId === verify.pkgId);
      if (existing !== undefined) {
        if (!existing.deliveryFolders.includes(item.folder)) existing.deliveryFolders.push(item.folder);
        continue;
      }
      if (!previews.has(verify.pkgId)) {
        previews.set(verify.pkgId, verifyPreview(projectDir, verify, preferred.get(verify.pkgId)?.readmeSize));
      }
      build.verifications.push({ pkgId: verify.pkgId, name: attach.name, deliveryFolders: [item.folder], preview: previews.get(verify.pkgId) ?? null });
    }
    const seen = new Set<Sha256Prefixed>();
    while (reachable.length > 0) {
      const node = reachable.pop();
      if (node === undefined || seen.has(node.pkgId)) continue;
      seen.add(node.pkgId);
      node.deliveryFolders.push(item.folder);
      for (const input of Object.values(node.inputs)) {
        const upstream = nodes.get(input.pkg);
        if (upstream !== undefined) reachable.push(upstream);
      }
    }
  }

  // A Current Slot also references the inputs of its authoritative Package.
  const current = new Set<Sha256Prefixed>();
  const pending = timeline.slots.map(({ pkg_id }) => pkg_id);
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (current.has(id)) continue;
    current.add(id);
    const node = nodes.get(id);
    if (node !== undefined) for (const input of Object.values(node.inputs)) pending.push(input.pkg);
  }

  for (const node of nodes.values()) {
    measure(node);
    const previous = preferred.get(node.pkgId)?.manifest.meta.revised_from;
    if (previous === undefined || !nodes.has(previous)) continue;
    edges.push({ from: previous, to: node.pkgId, kind: "revised_from" });
    const chain = new Set([node.pkgId]);
    let prior: Sha256Prefixed | undefined = previous;
    while (prior !== undefined && !chain.has(prior)) {
      const trial = nodes.get(prior);
      if (trial === undefined) break;
      chain.add(prior);
      if (trial.deliveryFolders.length === 0 && !current.has(prior)) node.trialPkgIds.push(prior);
      prior = preferred.get(prior)?.manifest.meta.revised_from;
    }
    node.foldedTrialCount = node.trialPkgIds.length;
  }
  return { focus: folder, nodes: [...nodes.values()], edges };
}
