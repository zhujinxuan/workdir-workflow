import fs from "node:fs";
import path from "node:path";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import { publishArchiveNoReplace } from "./archive-publication.ts";
import { isLocalBlobPath } from "./blob-local.ts";
import { expandHomePath } from "./blobs.ts";
import { validateCaseSlug, validateProjectName } from "./case.ts";
import { WpkgError } from "./exit.ts";
import { tryAcquireFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy, LEGACY_DAG_FILENAME } from "./freeze.ts";
import { createStoreDirAllocator, hashFileBytes, sha256Hex } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import type { PublishedRecord, Selection } from "./publication.ts";
import { committedLocation, readOutput } from "./publication-blobs.ts";
import { readPublishedClosure } from "./publication-closure.ts";
import type { PublicationRemote } from "./publication-remote.ts";
import { hydratePublishedTitle, type TitleReport } from "./publication-title.ts";
import { buildRecordEvidence, guardEvidencePath, installEvidence, recordEvidencePath, type RecordEvidence } from "./record-evidence.ts";
import { RecordInspection, refuseResultConflict } from "./records.ts";

interface Request {
  project: string;
  caseName: string;
  records: Selection[];
}

function refuse(message: string, details?: unknown): never {
  throw new WpkgError(EXIT_PRECONDITION, "CASE_RESTORE_CONFLICT", message, details);
}

function validateRequest(request: Request, remote: PublicationRemote) {
  const { project, caseName, records } = request;
  validateProjectName(project);
  const day = caseName.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}-/.test(caseName) || !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_CASE_NAME", "Use the reserved YYYY-MM-DD-slug Case name, including its original date.");
  }
  validateCaseSlug(caseName.slice(11));
  if (!isLocalBlobPath(project) || /^\.wpkg(?:-|$)/i.test(project) || project.toLowerCase() === LEGACY_DAG_FILENAME) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_PROJECT", "Use a portable, non-reserved Project name.", { project });
  }
  if (!records.length || records.some(ref => ref.hostId && !remote.sources.includes(ref.hostId))) {
    throw new WpkgError(EXIT_USAGE_OR_FREEZE, "INVALID_EXACT_RECORD", "Supply exact records from packageRemote.sources.");
  }
}

/** Validate directory components too: Data/a and data/b silently merge on Windows. */
function validatePaths(item: PublishedRecord) {
  const names = new Map<string, string>();
  for (const { path: file } of item.recovery.files) {
    const parts = file.split("/");
    let prefix = "";
    for (const [i, part] of parts.entries()) {
      prefix += part;
      const key = prefix.normalize("NFC").toUpperCase();
      const value = i === parts.length - 1 ? prefix : `${prefix}/`;
      const prior = names.get(key);
      if (part.toLowerCase() === LEGACY_DAG_FILENAME || (prior !== undefined && prior !== value)) {
        refuse(`Unsafe or colliding recovery path: ${file}.`, { ...item.ref, file, prior });
      }
      names.set(key, value);
      prefix = value;
    }
  }
}

type Plan = Map<string, { item: PublishedRecord; chain: string[] }>;

/** Walk children before comparing parents so a conflicting dependency retains both full slot chains. */
async function resolveRecords(remote: PublicationRemote, selected: Selection[]) {
  const plan: Plan = new Map();
  for (const ref of selected) {
    const prior = plan.get(ref.pkgId)?.item.ref;
    if (prior?.recordId === ref.recordId && (!ref.hostId || prior.hostId === ref.hostId)) continue;
    const { root, records } = await readPublishedClosure(remote, ref);
    function add(item: PublishedRecord, chain: string[]) {
      const { pkgId, recordId } = item.ref;
      if (plan.get(pkgId)?.item.ref.recordId === recordId) return;
      for (const input of item.recovery.inputs) {
        add(records.get(input.recordId)!, [...chain, input.slot, input.recordId]);
      }
      const other = plan.get(pkgId);
      if (other) {
        const outputs = item.manifest.outputs;
        refuseResultConflict(pkgId,
          { recordId: other.item.ref.recordId, chain: other.chain, outputs: other.item.manifest.outputs },
          { recordId, chain, outputs }, jcsStringify(outputs) === jcsStringify(other.item.manifest.outputs));
      }
      validatePaths(item);
      plan.set(pkgId, { item, chain });
    }
    add(root, [ref.recordId]);
  }
  return plan;
}

/** A part is never trusted merely because a previous attempt named it after a digest. */
async function download(remote: PublicationRemote, stage: string, plan: Plan) {
  const parts = new Map<string, string>();
  for (const { item, chain } of plan.values()) {
    for (const entry of item.manifest.outputs) {
      if (parts.has(entry.sha256)) continue;
      const file = path.join(stage, entry.sha256.slice(7));
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat) {
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== entry.size || hashFileBytes(file).sha256 !== entry.sha256) {
          refuse(`Staged bytes do not match ${entry.sha256}; preserve and investigate ${file}.`, { file, chain, entry });
        }
      } else {
        try {
          // Uses the receiver's committed locations, verified repair alternatives and streaming SHA-256 reader.
          const location = committedLocation(remote, item.proofs.get(entry.sha256)!);
          await readOutput(remote, entry, [location], { ...entry, state: "checking" }, { destination: file, cwd: stage });
        } catch (error) {
          if (!(error instanceof WpkgError)) throw error;
          throw new WpkgError(error.exitCode, error.code, error.message, {
            chain, entry, record: item.ref, failure: error.details,
            unchecked: [...plan.values()].flatMap(({ item }) => item.manifest.outputs
              .filter(output => !parts.has(output.sha256)).map(output => ({ ...item.ref, path: output.path }))),
          });
        }
      }
      parts.set(entry.sha256, file);
    }
  }
  return parts;
}

function marker(dir: string) { return path.join(dir, ".wpkg", "restore.json"); }

/** Build a fresh private tree. Never resume by writing through paths left inside an interrupted Case. */
async function assemble(remote: PublicationRemote, candidate: string, plan: Plan, parts: Map<string, string>, request: Request) {
  const store = path.join(candidate, "store");
  fs.mkdirSync(store);
  fs.mkdirSync(path.join(candidate, "drafts"));
  const allocate = createStoreDirAllocator(store);
  const evidence = new Map<string, RecordEvidence>();
  const titles: TitleReport[] = [];
  const observedAt = new Date().toISOString();
  for (const { item } of plan.values()) {
    const { manifest, ref, recovery } = item;
    const { dirName } = allocate(manifest.meta.slug, ref.pkgId);
    const pkgDir = path.join(store, dirName);
    fs.mkdirSync(pkgDir);
    for (const [name, bytes] of item.files) {
      const file = path.join(pkgDir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, await bytes.bytes(), { flag: "wx" });
    }
    titles.push(await hydratePublishedTitle(remote, item, pkgDir));
    for (const entry of manifest.outputs) {
      const source = parts.get(entry.sha256)!;
      const file = path.join(pkgDir, "out", entry.path);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (path.dirname(source) === path.dirname(candidate)) {
        if (!publishArchiveNoReplace(source, file)) refuse(`Output already occupied: ${file}.`);
        parts.set(entry.sha256, file);
      } else {
        fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
      }
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1) refuse(`Expected an independent output file: ${file}.`);
      fs.chmodSync(file, 0o444);
    }
    const record = buildRecordEvidence(pkgDir, manifest, recovery.origin, evidence, observedAt, undefined, recovery);
    if (record.recordId !== ref.recordId) refuse(`Restored record differs from ${ref.recordId}.`, { expected: ref, actual: record.recordId });
    installEvidence(recordEvidencePath(candidate, dirName), record);
    evidence.set(ref.pkgId, record);
  }
  installEvidence(marker(candidate), request);
  return titles;
}

/** This check also handles a lost reply after rename, without a network dependency or any writes. */
function verifyCase(dir: string, request: Request) {
  const file = marker(dir);
  guardEvidencePath(file);
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== `${jcsStringify(request)}\n`) {
    refuse(`Destination is not the reserved restoration: ${dir}.`);
  }
  const inspection = new RecordInspection(undefined);
  for (const ref of request.records) {
    const actual = inspection.inspect(dir, ref.pkgId);
    if (actual.recordId !== ref.recordId || (ref.hostId && actual.manifest.origin.hostId !== ref.hostId)) {
      refuse(`Restored binding differs from ${ref.recordId}.`, { expected: ref, actual: actual.recordId });
    }
  }
  const records = [];
  for (const { record, pinned, manifest } of inspection.packages) {
    if (!pinned) refuse(`Missing original recovery evidence: ${record.recordId}.`);
    const { pkgId, recordId, dirName, role } = record;
    for (const entry of manifest.outputs) {
      const stat = fs.lstatSync(path.join(dir, "store", dirName, "out", entry.path));
      if ((stat.mode & 0o222) !== 0 || stat.nlink !== 1) refuse(`Restored output is not an independent read-only copy: ${entry.path}.`);
    }
    records.push({ pkgId, recordId, dirName, role, origin: record.manifest.origin, inputs: record.manifest.inputs });
  }
  inspection.assertStable();
  return records;
}

function ordinaryDirectory(dir: string) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) refuse(`Expected an ordinary directory: ${dir}.`);
  return stat;
}

export async function restoreCase(remote: PublicationRemote, cwd: string, request: Request) {
  validateRequest(request, remote);
  const root = path.resolve(cwd, expandHomePath(remote.config.defaultRoot));
  const project = path.join(root, request.project);
  const caseDir = path.join(project, request.caseName);
  const parent = path.dirname(root);
  if (parent === root) refuse("Restoration requires private staging space outside the workdirs root.");
  const stage = path.join(parent, `.wpkg-restore-${sha256Hex(caseDir)}`);
  const scope = { caseDir, target: remote.target, selected: request.records };
  const checkDestination = () => {
    assertNotFrozenLegacy([caseDir, stage], cwd);
    ordinaryDirectory(root);
    ordinaryDirectory(project);
    return ordinaryDirectory(caseDir);
  };
  try {
    if (checkDestination()) {
      const records = verifyCase(caseDir, request);
      return { ...scope, status: "already_open", records, titles: [], checkedAt: new Date().toISOString() };
    }
    fs.mkdirSync(parent, { recursive: true });
    const device = fs.statSync(parent).dev;
    if ([root, project, stage].some(dir => (ordinaryDirectory(dir)?.dev ?? device) !== device)) {
      refuse("Cannot atomically open the Case across devices.");
    }
    const intent = path.join(stage, "request.json");
    if (!ordinaryDirectory(stage)) {
      const reservation = fs.mkdtempSync(path.join(parent, ".wpkg-reserve-"));
      installEvidence(path.join(reservation, "request.json"), request);
      if (!publishArchiveNoReplace(reservation, stage)) refuse("Another restore reserved this Case. Retry the original request.");
    }
    guardEvidencePath(intent);
    if (!fs.existsSync(intent) || fs.readFileSync(intent, "utf8") !== `${jcsStringify(request)}\n`) {
      refuse(`A different or unknown restoration occupies ${stage}.`);
    }
    const release = tryAcquireFileLock(path.join(stage, "restore.lock"));
    if (!release) refuse(`Restoration is already running for ${caseDir}.`);
    try {
      if (checkDestination()) refuse(`Case appeared during reservation: ${caseDir}. Retry the original request.`);
      const plan = await resolveRecords(remote, request.records);
      const parts = await download(remote, stage, plan);
      const candidate = fs.mkdtempSync(path.join(stage, "candidate-"));
      const titles = await assemble(remote, candidate, plan, parts, request);
      const records = verifyCase(candidate, request);
      if (checkDestination()) refuse(`Case appeared during restoration: ${caseDir}.`);
      fs.mkdirSync(project, { recursive: true });
      if (!publishArchiveNoReplace(candidate, caseDir)) refuse(`Case already occupied: ${caseDir}.`);
      return { ...scope, status: "opened", records, titles, checkedAt: new Date().toISOString() };
    } finally { release(); }
  } catch (error) {
    const context = { ...scope, stage, checkedAt: new Date().toISOString() };
    if (error instanceof WpkgError) {
      if (error.exitCode === EXIT_USAGE_OR_FREEZE) throw error;
      throw new WpkgError(error.exitCode, error.code, error.message, { ...context, cause: error.details ?? null });
    }
    const reason = error instanceof Error && "code" in error ? error.code : "io_error";
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "CASE_RESTORE_IO", `Cannot open ${caseDir}: ${reason}. Preserve ${stage} and retry the same reservation.`, { ...context, reason });
  }
}
