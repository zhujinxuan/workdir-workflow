import fs from "node:fs";
import path from "node:path";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import type { PackageManifest, TreeEntry } from "../schemas/package.ts";
import { assertNotFrozenLegacy, isFrozenLegacyDir } from "./freeze.ts";
import { hashDirectoryTree } from "./hash.ts";
import { acquireBlobUseLease } from "./blob-in-use.ts";
import { assertRehydrationPaths } from "./blobs.ts";
import {
  buildRecordEvidence, differingFiles, installEvidence, readRecordEvidence, recordEvidencePath, type RecordEvidence,
} from "./record-evidence.ts";
import { verifySealedPackageIntegrity } from "./store.ts";
import { readStoreManifest, type CrossCasePackageMatch } from "./store-ref.ts";
import { WpkgError } from "./wpkg-error.ts";

export type VerifiedRecord = RecordEvidence & {
  pkgId: string; caseDir: string; dirName: string; evidencePath: string; role: PackageManifest["identity"]["role"];
};

type Candidate = { pkgId: string; dirName: string };

type InspectedPackage = {
  record: VerifiedRecord; manifest: PackageManifest; pinned: boolean; chain: string[]; missingSource: boolean;
};

function fingerprint(file: string): string {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  return stat === undefined ? "absent" : `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** A single observation window. Nothing is installed until the caller finishes selecting roots and project bindings. */
export class RecordInspection {
  readonly observedAt = new Date().toISOString();
  private readonly stamps = new Map<string, string>();
  private readonly stores = new Map<string, Candidate[]>();
  private readonly verified = new Map<string, InspectedPackage>();
  private readonly visiting = new Set<string>();
  private readonly pendingSources = new Map<string, InspectedPackage>();

  constructor(readonly hostId: string | undefined, private readonly use = false, private readonly leases?: DisposableStack) {}

  /** Unlike onboarding, plan for missing Source cache files. Consumers materialize them before use. */
  static forUse(hostId?: string, leases?: DisposableStack) {
    return new RecordInspection(hostId, true, leases);
  }

  /** A Push may inspect only the Store entries enumerated when this Case was selected. */
  static forPush(hostId: string, caseDir: string, candidates: Candidate[]) {
    const inspection = RecordInspection.forUse(hostId);
    inspection.stores.set(caseDir, candidates);
    return inspection;
  }

  has(caseDir: string, pkgId: string): boolean {
    return this.candidates(caseDir).some(item => item.pkgId === pkgId);
  }

  get packages(): Iterable<InspectedPackage> {
    return this.verified.values();
  }

  watch(file: string): void {
    if (!this.stamps.has(file)) this.stamps.set(file, fingerprint(file));
  }

  assertStable(): void {
    if (this.pendingSources.size) this.checkLeasedSources();
    for (const [file, before] of this.stamps) {
      if (fingerprint(file) !== before) {
        throw new WpkgError(EXIT_PRECONDITION, "RECORD_BASELINE_CHANGED", `Workdirs baseline changed during verification: ${file}. Stop writers and verify the root again.`, {
          file, observedAt: this.observedAt, scope: "root",
        });
      }
    }
  }

  private candidates(caseDir: string): Candidate[] {
    const cached = this.stores.get(caseDir);
    if (cached !== undefined) return cached;
    const store = path.join(caseDir, "store");
    assertNotFrozenLegacy([caseDir, store], caseDir);
    for (const dir of [path.dirname(caseDir), caseDir, store, path.join(caseDir, "drafts")]) {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        throw new WpkgError(EXIT_PRECONDITION, "RECORD_CASE_UNAVAILABLE", `Expected an ordinary v5 Case at ${caseDir}.`, { dir });
      }
    }
    if (!this.use) this.watch(store);
    const candidates: Candidate[] = [];
    for (const entry of fs.readdirSync(store, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".staging-")) continue;
      const pkgDir = path.join(store, entry.name);
      if (isFrozenLegacyDir(pkgDir)) continue;
      const file = path.join(pkgDir, "manifest.json");
      this.watch(file);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      // A malformed unrelated package must not make an entire Case inaccessible.
      let id: unknown;
      try {
        id = JSON.parse(fs.readFileSync(file, "utf8"))?.pkg_id;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (typeof id === "string") candidates.push({ pkgId: id, dirName: entry.name });
    }
    this.stores.set(caseDir, candidates);
    return candidates;
  }

  private inventory(pkgDir: string, manifest: PackageManifest): boolean {
    const { identity, outputs, meta } = manifest;
    const source = identity.role === "source";
    const suffix = /-([0-9a-f]{8}|[0-9a-f]{12}|[0-9a-f]{16}|[0-9a-f]{64})$/.exec(path.basename(pkgDir))?.[1];
    if (!suffix || !manifest.pkg_id.slice(7).startsWith(suffix) || path.basename(pkgDir) !== `${meta.slug}-${suffix}` ||
        !outputs.length || source !== (identity.source_tree !== undefined) ||
        (source && (identity.out_tree !== undefined || meta.hermeticity !== "pure" || manifest.self_check !== undefined))) {
      throw new WpkgError(EXIT_IO_OR_CORRUPT, "RECORD_INVALID_PACKAGE", `Invalid Store name, role or identity at ${pkgDir}.`, { pkgDir });
    }
    const expected = new Set(["manifest.json", "spec.yaml"]);
    if (manifest.self_check !== undefined) expected.add("check.py");
    if (source && this.use) assertNotFrozenLegacy(outputs.map(entry => path.join(pkgDir, "out", entry.path)), pkgDir);
    for (const entry of outputs) expected.add(`out/${entry.path}`);
    for (const entry of identity.config_tree) expected.add(`config/${entry.path}`);
    if (identity.impl.mode === "scripted") for (const entry of identity.impl.scripts_tree) expected.add(`scripts/${entry.path}`);
    const extra: string[] = [];
    const walk = (dir: string, prefix: string) => {
      this.watch(dir);
      if (isFrozenLegacyDir(dir)) assertNotFrozenLegacy([dir], pkgDir);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        const relative = `${prefix}${entry.name}`;
        this.watch(file);
        if (entry.isDirectory() && (prefix || ["out", "config", "scripts"].includes(entry.name))) {
          walk(file, `${relative}/`);
        } else if (!entry.isFile() || (relative !== "README.md" && !expected.delete(relative))) {
          extra.push(relative);
        }
      }
    };
    walk(pkgDir, "");
    const missing = [...expected].filter(name => !(this.use && source && name.startsWith("out/"))).sort();
    if (missing.length || extra.length) {
      const output = this.use && [...missing, ...extra].some(name => name.startsWith("out/"));
      throw new WpkgError(extra.length || this.use ? EXIT_IO_OR_CORRUPT : EXIT_PRECONDITION,
        output ? "CORRUPT_STORE_OUTPUT" : extra.length ? "RECORD_UNEXPECTED_FILES" : "RECORD_FILES_MISSING",
        `File inventory differs at ${pkgDir}: ${[...missing, ...extra].join(", ")}.`, { pkgDir, missing, extra });
    }
    return expected.size > 0;
  }

  private checkSource(pkgDir: string, manifest: PackageManifest, missingSource: boolean, chain: string[]) {
    const actual = hashDirectoryTree(path.join(pkgDir, "out"), { regularFilesOnly: true });
    const differences = differingFiles(manifest.outputs, actual).filter(item => !missingSource || item.actual !== null);
    if (differences.length || (!missingSource && manifest.outputs.length !== actual.length)) {
      throw new WpkgError(EXIT_IO_OR_CORRUPT, "RECORD_SOURCE_MISMATCH", `Source output bytes differ at ${pkgDir}.`, {
        pkgDir, pkgId: manifest.pkg_id, differences, chain,
      });
    }
  }

  /** Mutating consumers own the leases through execution/copy. Dry inspections never create leases. */
  private checkLeasedSources() {
    const byRoot = new Map<string, Set<string>>();
    for (const [pkgDir, { record, manifest }] of this.pendingSources) {
      const root = path.resolve(record.caseDir, "..", "..");
      assertRehydrationPaths(root, { pkgDir, manifest });
      let digests = byRoot.get(root);
      if (!digests) byRoot.set(root, digests = new Set());
      for (const { sha256 } of manifest.outputs) digests.add(sha256);
    }
    for (const [root, digests] of byRoot) this.leases!.use(acquireBlobUseLease(root, root, digests));
    for (const [pkgDir, { manifest, missingSource, chain }] of this.pendingSources) {
      this.checkSource(pkgDir, manifest, missingSource, chain);
    }
    this.pendingSources.clear();
  }

  /** Resolve only within this Case. ID collisions must be visible before hashing a chosen candidate. */
  inspect(caseDir: string, ref: string, chain: string[] = [ref], expectedDirName?: string): VerifiedRecord {
    const store = path.join(caseDir, "store");
    const hex = /^(?:sha256:)?([a-f\d]{4,64})$/i.exec(ref)?.[1]?.toLowerCase();
    if (!hex && path.basename(ref) === ref && ref !== ".." && ref !== ".") assertNotFrozenLegacy([path.join(store, ref)], caseDir);
    const candidates = this.candidates(caseDir).filter(item => hex ? item.pkgId.startsWith(`sha256:${hex}`) : item.dirName === ref);
    if (candidates.length !== 1 || (expectedDirName !== undefined && candidates[0]?.dirName !== expectedDirName)) {
      const code = candidates.length > 1 ? "RECORD_AMBIGUOUS" : candidates.length === 0 ? "RECORD_MISSING" : "RECORD_LOCATION_MISMATCH";
      throw new WpkgError(EXIT_PRECONDITION, code,
        `Expected one local package for ${ref} at ${path.join(store, expectedDirName ?? "")}; found ${candidates.length} candidate(s).`,
        { chain, caseDir, ref, candidates, ...(expectedDirName === undefined ? {} : { expectedDirName }) });
    }
    const { pkgId, dirName } = candidates[0]!;
    const pkgDir = path.join(store, dirName);
    const cached = this.verified.get(pkgDir);
    if (cached !== undefined) return cached.record;
    if (this.visiting.has(pkgDir)) throw new WpkgError(EXIT_IO_OR_CORRUPT, "RECORD_CYCLE", `Input cycle at ${pkgDir}.`, { chain });
    this.visiting.add(pkgDir);
    try {
      const evidencePath = recordEvidencePath(caseDir, dirName);
      this.watch(evidencePath);
      const prior = readRecordEvidence(evidencePath);
      const manifest = readStoreManifest(pkgDir);
      const missingSource = this.inventory(pkgDir, manifest);
      const upstream = new Map<string, RecordEvidence>();
      for (const slot of Object.keys(manifest.identity.inputs).sort()) {
        const input = manifest.identity.inputs[slot]!;
        const route = [...chain, slot, input.pkg];
        const parent = this.inspect(caseDir, input.pkg, route);
        const actual = this.verified.get(path.join(store, parent.dirName))!.manifest;
        const selected = input.path;
        if (actual.identity.role === "verify" || (selected !== undefined && !actual.outputs.some(entry => entry.path === selected || entry.path.startsWith(`${selected}/`)))) {
          throw new WpkgError(EXIT_PRECONDITION, "RECORD_INPUT_INVALID", `Invalid ${slot} input for ${pkgId}: ${input.pkg} ${selected ?? ""}.`, {
            chain: route, input, candidate: parent.dirName, role: actual.identity.role,
          });
        }
        upstream.set(input.pkg, parent);
      }
      verifySealedPackageIntegrity(pkgDir, manifest);
      if (!this.leases && manifest.identity.role === "source") this.checkSource(pkgDir, manifest, missingSource, chain);
      const evidence = buildRecordEvidence(pkgDir, manifest, {
        // Without portable configuration this fingerprint is local to the Draft, never installed as a receipt.
        hostId: this.hostId ?? manifest.meta.created_host, project: path.basename(path.dirname(caseDir)), case: path.basename(caseDir), dirName,
      }, upstream, this.observedAt, prior);
      const record = { ...evidence, pkgId, caseDir, dirName, evidencePath, role: manifest.identity.role };
      const item = { record, manifest, pinned: prior !== undefined, chain, missingSource };
      if (this.leases && record.role === "source") this.pendingSources.set(pkgDir, item);
      this.verified.set(pkgDir, item);
      return record;
    } catch (error) {
      if (!(error instanceof WpkgError) || error.code === "FROZEN_V1_V4_WORKTREE") throw error;
      // Validation diagnostics have a strict CLI payload; adding chain fields would hide the original issues.
      if (typeof error.details === "object" && error.details !== null &&
          ("chain" in error.details || (this.use && "issues" in error.details))) throw error;
      const details = error.details && typeof error.details === "object" && !("issues" in error.details) ? error.details : {};
      throw new WpkgError(error.exitCode, this.use || error.code.startsWith("RECORD_") ? error.code : "RECORD_INVALID_PACKAGE", error.message,
        { ...details, cause: error.code, chain, pkgDir, pkgId });
    } finally {
      this.visiting.delete(pkgDir);
    }
  }

  get records(): VerifiedRecord[] {
    return Array.from(this.verified.values(), item => item.record);
  }

  commit(): void {
    this.assertStable();
    if (this.hostId === undefined) return;
    for (const { chain, missingSource, pinned } of this.verified.values()) {
      if (missingSource && !pinned) {
        throw new WpkgError(EXIT_PRECONDITION, "RECORD_FILES_MISSING", "Cannot pin an unverified dehydrated Source.", { chain });
      }
    }
    for (const { record, pinned } of this.verified.values()) {
      if (pinned) continue;
      const { recordId, resultId, observedAt, manifest } = record;
      installEvidence(record.evidencePath, { recordId, resultId, observedAt, manifest });
    }
  }
}

type ResultSide = { chain: string[]; outputs: readonly TreeEntry[]; recordId?: string; resultId?: string };

export function refuseResultConflict(pkgId: string, left: ResultSide, right: ResultSide, sameResult = false): never {
  const { outputs: expected, ...source } = left;
  const { outputs: actual, ...destination } = right;
  const differences = differingFiles(expected, actual);
  const slot = source.chain.length > 3 ? source.chain.at(-2) : undefined;
  const reason = sameResult ? "different exact records" : "different historical results";
  throw new WpkgError(EXIT_PRECONDITION, sameResult ? "RECORD_COPY_CONFLICT" : "PACKAGE_RESULT_CONFLICT",
    `${pkgId} requires ${reason}: ${source.chain.join(" -> ")} versus ${destination.chain.join(" -> ")}. ` +
    differences.map(item => item.path).join(", "), { pkgId, ...(slot === undefined ? {} : { slot }), source, destination, differences });
}

/** Compare leaves first: the diagnostic must point through the selected slot to the actual fork. */
export function assertCompatiblePackageClosures(
  members: readonly { name: string; pkg: CrossCasePackageMatch }[],
  caseDir?: string, hostId?: string, leases?: DisposableStack,
): RecordInspection {
  const inspection = RecordInspection.forUse(hostId, leases);
  for (const { name, pkg } of members) {
    inspection.inspect(pkg.caseDir, pkg.pkgId, [pkg.caseDir, name, pkg.pkgId], pkg.dirName);
  }
  if (caseDir !== undefined) {
    // Inspect the highest overlapping node first, so both sides retain the whole route to a shared leaf.
    for (const { record } of [...inspection.packages].reverse()) {
      if (record.caseDir !== caseDir && inspection.has(caseDir, record.pkgId)) {
        inspection.inspect(caseDir, record.pkgId, [caseDir, record.pkgId]);
      }
    }
  }
  inspection.assertStable();
  const byId = new Map<string, InspectedPackage>();
  const side = ({ manifest, record, chain, pinned }: InspectedPackage) => ({
    chain, outputs: manifest.outputs, resultId: record.resultId,
    ...(pinned || hostId !== undefined ? { recordId: record.recordId } : {}),
  });
  let substitution: [InspectedPackage, InspectedPackage] | undefined;
  for (const item of inspection.packages) {
    const { pkgId, resultId, recordId } = item.record;
    const previous = byId.get(pkgId);
    if (!previous) {
      byId.set(pkgId, item);
    } else if (previous.record.resultId !== resultId) {
      refuseResultConflict(pkgId, side(previous), side(item));
    } else if (caseDir !== undefined && previous.record.recordId !== recordId &&
        (previous.pinned || item.pinned || hostId !== undefined)) {
      substitution ??= [previous, item];
    }
  }
  if (substitution) refuseResultConflict(substitution[0].record.pkgId, side(substitution[0]), side(substitution[1]), true);
  return inspection;
}
