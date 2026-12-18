import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { z } from "zod";
import { BundleManifestSchema, BundleMemberNameSchema } from "../schemas/bundle.ts";
import { EXIT_USAGE_OR_FREEZE } from "../schemas/cli.ts";
import type { WpkgConfig } from "../schemas/config.ts";
import type { SlotSetResult } from "../schemas/delivery.ts";
import type { SealResult } from "../schemas/draft.ts";
import { SpecYamlSchema } from "../schemas/package.ts";
import { assertProjectAuthority } from "./config.ts";
import { assertCompatiblePackageClosures } from "./records.ts";
import { assertReplaceableSlot, resolveSlotStorage } from "./current-slot.ts";
import { preflightSlotConsistency, resolveProjectDir, setCurrentSlot, validateCurrentSlotSelection } from "./delivery.ts";
import { createDraft, discardDraft, sealDraft, type SealDraftInput } from "./draft.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { findMarkdownH1 } from "./markdown-heading.ts";
import { copyPackageClosure } from "./store.ts";
import { assertValidSlug, locatePackageCase, resolveCaseDir, resolveProjectPkgRef } from "./store-ref.ts";

// Store the validated output data in the Recipe so a seeded Draft can replay it verbatim.
function bundleRecipe(bundle: z.infer<typeof BundleManifestSchema>): string {
  return `import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const { out_dir, inputs } = JSON.parse(readFileSync(process.env.V5_CONTEXT, "utf8"));
const bundle = ${JSON.stringify(bundle, null, 2)};
if (Object.keys(inputs).length !== bundle.members.length) throw new Error("Bundle member count does not match Recipe inputs.");
for (const member of bundle.members) {
  const input = inputs[member.name];
  if (input?.pkg_id !== member.pkg_id) throw new Error("Bundle member binding does not match: " + member.name);
  if (input.resolved_path !== input.out_dir) throw new Error("Bundle member requires a whole Input Slot: " + member.name);
}
if (bundle.mode === "copy") {
  for (const member of bundle.members) {
    const sourceRoot = realpathSync(inputs[member.name].out_dir);
    const destinationRoot = path.join(out_dir, member.name);
    for (const entry of member.outputs) {
      const source = path.join(sourceRoot, entry.path);
      const dest = path.join(destinationRoot, entry.path);
      if (path.relative(sourceRoot, realpathSync(source)) !== entry.path.split("/").join(path.sep)) {
        throw new Error("Bundle member output is not a canonical file: " + source);
      }
      const hash = createHash("sha256");
      let size = 0;
      mkdirSync(path.dirname(dest), { recursive: true });
      await pipeline(createReadStream(source), async function* (chunks) {
        for await (const chunk of chunks) {
          size += chunk.length;
          hash.update(chunk);
          yield chunk;
        }
      }, createWriteStream(dest, { flags: "wx" }));
      if (size !== entry.size || "sha256:" + hash.digest("hex") !== entry.sha256) {
        throw new Error("Bundle member output differs from its Manifest: " + source);
      }
    }
  }
}
writeFileSync(path.join(out_dir, "bundle.yaml"), JSON.stringify(bundle, null, 2) + "\\n", { flag: "wx" });
`;
}

const SPATIAL_OUTPUT = /\.(?:gpkg|geojson|shp|kml|kmz|fgb|gml|tiff?|geoparquet)$/i;

interface CreateSlotBundleInput {
  readonly slug: string;
  readonly memberArgs: readonly string[];
  readonly copy: boolean;
  readonly caseOption?: string;
  readonly projectOption?: string;
  readonly title?: string;
  readonly slot?: string;
  readonly note?: string;
  readonly allowDivergence: boolean;
  readonly reason?: string;
  readonly cwd: string;
  readonly config: WpkgConfig;
  readonly configPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export function createSlotBundle(input: CreateSlotBundleInput) {
  assertProjectAuthority(input.config);
  const slug = assertValidSlug(input.slug);
  const caseDir = fs.realpathSync.native(resolveCaseDir(input.caseOption, input.cwd));
  const projectDir = input.projectOption === undefined ? path.dirname(caseDir)
    : fs.realpathSync.native(resolveProjectDir(input.projectOption, input.cwd, input.config));
  if (path.relative(projectDir, path.dirname(caseDir)) !== "") {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "CASE_PROJECT_MISMATCH", `Case "${caseDir}" does not belong to Project "${projectDir}".`);
  }

  if ((input.slot === undefined) !== (input.note === undefined)) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "BUNDLE_SLOT_NOTE_REQUIRED", "Pass --slot and --note together to install the bundle in a Current Slot.");
  }
  const selection = input.slot === undefined || input.note === undefined ? undefined
    : validateCurrentSlotSelection(input.slot, input.note);
  if (selection !== undefined) {
    const slotDir = path.join(projectDir, "registry", "current", selection.slot);
    assertNotFrozenLegacy([slotDir, path.join(slotDir, "slot.yaml"), path.join(slotDir, "out")], input.cwd);
    assertReplaceableSlot(slotDir, resolveSlotStorage(slotDir));
  }
  if (input.memberArgs.length === 0) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "BUNDLE_MEMBER_REQUIRED", "Pass at least one --member <name>=<pkg_ref>.");
  }

  const names = new Set<string>();
  const members = input.memberArgs.map(arg => {
    const separator = arg.indexOf("=");
    const name = BundleMemberNameSchema.safeParse(arg.slice(0, separator));
    const pkgRef = arg.slice(separator + 1).trim();
    if (separator < 0 || !name.success || pkgRef.length === 0) {
      throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_BUNDLE_MEMBER", `Invalid --member "${arg}": expected a portable input name and a Package reference, <name>=<pkg_ref>.`);
    }
    if (names.has(name.data)) {
      throw new WpkgError(EXIT_USAGE_OR_FREEZE, "DUPLICATE_BUNDLE_MEMBER", `Bundle member name "${name.data}" was supplied more than once.`);
    }
    names.add(name.data);
    const pkg = locatePackageCase(resolveProjectPkgRef(projectDir, pkgRef, caseDir));
    const role = pkg.manifest.identity.role;
    if (role === "verify") {
      throw new WpkgError(EXIT_USAGE_OR_FREEZE, "VERIFY_TERMINAL_LEAF_VIOLATION",
        `Refused: Verify packages are strict terminal leaves. Bundle member "${name.data}" references Verify package ${pkg.pkgId} (${pkg.dirName}).`,
        { slotName: name.data, pkgId: pkg.pkgId, dirName: pkg.dirName });
    }
    return { name: name.data, pkg, role };
  });
  let consistencyIssues = preflightSlotConsistency({
    projectRoot: projectDir,
    roots: members.map(({ name, pkg }) => ({ name, pkgId: pkg.pkgId, caseDir: pkg.caseDir, manifest: pkg.manifest })),
    ...(selection !== undefined ? { replacingSlot: selection.slot } : {}),
    allowDivergence: input.allowDivergence,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  });

  assertCompatiblePackageClosures(members, caseDir, input.config.hostId);
  const bundle = BundleManifestSchema.parse({
    schema: "workdir-baseline-bundle/v5",
    created_at: new Date().toISOString(),
    mode: input.copy ? "copy" : "manifest",
    members: members.map(({ name, pkg, role }) => {
      const { meta, outputs } = pkg.manifest;
      const readme = path.join(pkg.pkgDir, "README.md");
      const title = fs.lstatSync(readme, { throwIfNoEntry: false })?.isFile()
        ? findMarkdownH1(fs.readFileSync(readme, "utf8"))?.title : undefined;
      if (input.copy) assertNotFrozenLegacy(outputs.map(entry => path.join(pkg.pkgDir, "out", entry.path)), input.cwd);
      return {
        name, pkg_id: pkg.pkgId, role, title: title ?? meta.slug, origin_case: meta.origin_case, slug: meta.slug,
        outputs: outputs.map(entry => SPATIAL_OUTPUT.test(entry.path) ? { ...entry, spatial: true } : entry),
      };
    }),
  });
  const spec = SpecYamlSchema.parse({
    schema: "workdir-pkg-spec/v5",
    role: "build",
    inputs: Object.fromEntries(members.map(({ name, pkg }) => [name, { pkg: pkg.pkgId }])),
    params: {},
    impl: { mode: "scripted", runtime: { kind: "system", name: "bun", version: Bun.version }, entrypoint: "scripts/bundle.js" },
  });

  function sealBundle(beforePublish?: SealDraftInput["beforePublish"]): SealResult {
    const copied = new Set<string>();
    for (const { pkg } of members) {
      if (pkg.caseDir === caseDir || copied.has(pkg.pkgId)) continue;
      const closure = copyPackageClosure({
        pkgRef: pkg.pkgId, fromCaseOption: pkg.caseDir, caseOption: caseDir,
        cwd: input.cwd, config: input.config, env: input.env,
      });
      for (const { pkgId } of closure.packages) copied.add(pkgId);
    }
    const draft = createDraft({
      slug, mode: "scripted", title: input.title ?? slug, caseOption: caseDir,
      cwd: input.cwd, config: input.config, env: input.env,
    });
    try {
      fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify(spec));
      fs.writeFileSync(path.join(draft.draftDir, "scripts", "bundle.js"), bundleRecipe(bundle));
      return sealDraft({
        draftRef: draft.draftId, caseOption: caseDir, cwd: input.cwd, configPath: input.configPath, env: input.env,
        ...(input.copy ? {} : { sourceUse: "manifest-only" }),
        ...(beforePublish === undefined ? {} : { beforePublish }),
      });
    } catch (error) {
      discardDraft({ draftRef: draft.draftId, caseOption: caseDir, cwd: input.cwd });
      throw error;
    }
  }

  let sealed: SealResult | undefined;
  let slot: SlotSetResult | undefined;
  if (selection === undefined) {
    sealed = sealBundle();
  } else {
    slot = setCurrentSlot({
      ...selection, projectOption: projectDir,
      cwd: input.cwd, config: input.config, env: input.env, allowDivergence: input.allowDivergence,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      seal(checkCandidate) {
        const result = sealBundle((manifest, pkgDir) => {
          consistencyIssues = checkCandidate({ pkgId: manifest.pkg_id, pkgDir, dirName: path.basename(pkgDir), manifest });
        });
        sealed = result;
        return { pkgId: result.pkgId, pkgDir: result.storeDir, dirName: result.dirName, manifest: result.manifest };
      },
    });
  }
  if (sealed === undefined) throw new Error("Slot promotion returned without sealing the bundle.");
  return {
    ...sealed, mode: bundle.mode, bundlePath: path.join(sealed.storeDir, "out", "bundle.yaml"), consistencyIssues,
    ...(slot !== undefined ? { slot } : {}),
  };
}
