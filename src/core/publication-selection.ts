import fs from "node:fs";
import path from "node:path";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { WpkgError } from "./exit.ts";
import { assertNotFrozenLegacy, isFrozenLegacyDir } from "./freeze.ts";
import { hashFileBytes } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { pin, type PushIssue, type PushSelection } from "./publication-round.ts";
import { readRecordEvidence, recordEvidencePath } from "./record-evidence.ts";
import { RecordInspection, type VerifiedRecord } from "./records.ts";
import { readStoreManifest } from "./store-ref.ts";

export function issue(location: string, error: unknown): PushIssue {
  if (error instanceof WpkgError) {
    const details = error.details;
    const chain = details && typeof details === "object" && "chain" in details && Array.isArray(details.chain) ? details.chain : [location];
    return { path: location, reason: error.code, message: error.message, chain,
      conflict: error.exitCode === EXIT_IO_OR_CORRUPT || error.code === "RECORD_AMBIGUOUS" };
  }
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return { path: location, reason: error.code, message: `Cannot inspect ${location}.`, chain: [location], conflict: false };
  }
  throw error;
}

function directory(dir: string) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new WpkgError(EXIT_PRECONDITION, "RECORD_CASE_UNAVAILABLE", `Expected an ordinary directory at ${dir}.`);
  }
}

/** Fix the Case frontier now. Do not enter a Store until that Case's turn. */
export function frontier(root: string) {
  const cases: string[] = [], inaccessible: PushIssue[] = [];
  const children = (dir: string) => fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .map(entry => path.join(dir, entry.name)).filter(child => !isFrozenLegacyDir(child)).sort();
  for (const project of children(root)) {
    try {
      for (const candidate of children(project)) {
        if (["registry", "deliveries"].includes(path.basename(candidate))) continue;
        try {
          const store = path.join(candidate, "store"), drafts = path.join(candidate, "drafts");
          if (isFrozenLegacyDir(store) || isFrozenLegacyDir(drafts)) continue;
          if (fs.lstatSync(store, { throwIfNoEntry: false }) || fs.lstatSync(drafts, { throwIfNoEntry: false })) {
            directory(store); directory(drafts);
            cases.push(candidate);
          }
        } catch (error) { inaccessible.push(issue(candidate, error)); }
      }
    } catch (error) { inaccessible.push(issue(project, error)); }
  }
  return { cases, inaccessible };
}

/** Fast path reads only the immutable identity and the original Manifest, not historical outputs. */
function metadata(caseDir: string, dirName: string): VerifiedRecord {
  const pkgDir = path.join(caseDir, "store", dirName), file = path.join(pkgDir, "manifest.json");
  assertNotFrozenLegacy([pkgDir], caseDir);
  directory(pkgDir);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new WpkgError(EXIT_PRECONDITION, "RECORD_MISSING", `Expected an ordinary Manifest at ${file}.`);
  }
  const evidencePath = recordEvidencePath(caseDir, dirName);
  const evidence = readRecordEvidence(evidencePath);
  if (!evidence) throw new WpkgError(EXIT_PRECONDITION, "PACKAGE_NOT_PINNED", `Complete pkg verify onboarding for ${pkgDir} before Push.`);
  const manifest = readStoreManifest(pkgDir);
  if (evidence.manifest.pkgId !== manifest.pkg_id || evidence.manifest.files.find(item => item.path === "manifest.json")?.sha256 !== hashFileBytes(file).sha256) {
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "RECORD_MANIFEST_CHANGED", `Manifest differs from pinned evidence at ${pkgDir}.`);
  }
  return { ...evidence, caseDir, dirName, evidencePath, pkgId: manifest.pkg_id, role: manifest.identity.role };
}

/** Resume opens recorded locations only; it never enumerates the current Store or resolves a prefix again. */
export function selectCase(caseDir: string, previous?: PushSelection) {
  const store = path.join(caseDir, "store"), drafts = path.join(caseDir, "drafts");
  assertNotFrozenLegacy([store, drafts], caseDir);
  for (const dir of [path.dirname(caseDir), caseDir, store, drafts]) directory(dir);
  const records: VerifiedRecord[] = [], issues: PushIssue[] = [];
  const expected = new Map(previous?.pins.map(item => [item.dirName, item]));
  const names = previous ? expected.keys() : fs.readdirSync(store, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith(".staging-") && !isFrozenLegacyDir(path.join(store, entry.name)))
    .map(entry => entry.name).sort();
  for (const dirName of names) {
    try {
      const record = metadata(caseDir, dirName);
      if (previous && jcsStringify(pin(record)) !== jcsStringify(expected.get(dirName))) {
        throw new WpkgError(EXIT_IO_OR_CORRUPT, "PUSH_RECORD_CHANGED", `Selected record changed at ${path.join(store, dirName)}.`);
      }
      records.push(record);
    } catch (error) { issues.push(issue(path.join(store, dirName), error)); }
  }
  return { records, issues };
}

/** Re-verify only new work and its actual dependencies. Do not borrow a same-ID copy from another location. */
export function verifySelection(hostId: string, selection: PushSelection, records: VerifiedRecord[], required: Set<string>, issues: PushIssue[]) {
  const { caseDir, pins } = selection;
  if (!required.size) return [];
  const available = new Map(records.map(record => [record.dirName, record]));
  // Invalid locations must never be opened through a downstream slot, including after a directory became a link.
  const inspection = RecordInspection.forPush(hostId, caseDir, pins.filter(item => available.has(item.dirName)));
  for (const item of pins) {
    if (!required.has(item.recordId) || !available.has(item.dirName)) continue;
    const location = path.join(caseDir, "store", item.dirName);
    try {
      inspection.inspect(caseDir, item.pkgId, [location, item.recordId], item.dirName);
    } catch (error) { issues.push(issue(location, error)); }
  }
  inspection.assertStable();
  const verified: VerifiedRecord[] = [];
  const safe = new Set<string>();
  for (const { record, pinned, chain } of inspection.packages) {
    if (!pinned || available.get(record.dirName)?.recordId !== record.recordId || record.manifest.inputs.some(input => !safe.has(input.recordId))) {
      issues.push({ path: path.join(caseDir, "store", record.dirName), reason: "PUSH_RECORD_CHANGED", chain,
        message: "An exact local record or input changed during Push.", conflict: true });
      continue;
    }
    safe.add(record.recordId);
    verified.push(record);
  }
  return verified;
}
