import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { HostIdSchema } from "../schemas/config.ts";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/exit-code.ts";
import { Sha256PrefixedSchema, TreeEntrySchema, type PackageManifest, type TreeEntry } from "../schemas/package.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { hashFileBytes, sha256Hex, sha256Prefixed } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { findMarkdownH1 } from "./markdown-heading.ts";
import { WpkgError } from "./wpkg-error.ts";

const component = z.string().min(1).regex(/^(?!\.{1,2}$)[^\\/\0]+$/);
export const RecoveryManifestSchema = z.object({
  version: z.literal(1),
  pkgId: Sha256PrefixedSchema,
  origin: z.object({ hostId: HostIdSchema, project: component, case: component, dirName: component }).strict(),
  files: z.array(TreeEntrySchema),
  inputs: z.array(z.object({
    slot: z.string().min(1), pkgId: Sha256PrefixedSchema, recordId: Sha256PrefixedSchema,
    hostId: HostIdSchema, path: TreeEntrySchema.shape.path.optional(),
  }).strict()),
}).strict();
export type RecoveryManifest = z.infer<typeof RecoveryManifestSchema>;

const RecordEvidenceSchema = z.object({
  recordId: Sha256PrefixedSchema,
  resultId: Sha256PrefixedSchema,
  observedAt: z.string().datetime({ offset: true }),
  manifest: RecoveryManifestSchema,
}).strict();
export type RecordEvidence = z.infer<typeof RecordEvidenceSchema>;

export function recordEvidencePath(caseDir: string, dirName: string): string {
  return path.join(caseDir, ".wpkg", "records", `${component.parse(dirName)}.json`);
}

type BindingKey = { kind: string; name: string; generation: string };

export function projectBindingPath(project: string, key: BindingKey): string {
  return path.join(project, ".wpkg", "bindings", `${sha256Hex(jcsStringify(key))}.json`);
}

export function checkProjectBinding(file: string, value: BindingKey & { pkgId: string; recordId: string; relpath: string }, chain: string[]): boolean {
  guardEvidencePath(file);
  if (!fs.existsSync(file)) return false;
  let expected: unknown;
  try {
    expected = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "RECORD_INVALID_JSON", `Invalid binding at ${file}.`, { chain, file });
  }
  if (jcsStringify(expected) !== jcsStringify(value)) {
    throw new WpkgError(EXIT_PRECONDITION, "RECORD_BINDING_DRIFT", `Previously observed ${chain[0]} binding differs from ${value.relpath}.`, {
      chain, expected, actual: value,
    });
  }
  return true;
}

/** Never traverse a user-supplied link or a frozen subtree to read or install a receipt. */
export function guardEvidencePath(file: string): void {
  const parent = path.dirname(file);
  assertNotFrozenLegacy([file], parent);
  for (const dir of [path.dirname(parent), parent]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat !== undefined && !stat.isDirectory()) {
      throw new WpkgError(EXIT_PRECONDITION, "RECORD_PATH_CONFLICT", `Expected an ordinary evidence directory: ${dir}.`, { dir });
    }
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat !== undefined && !stat.isFile()) {
    throw new WpkgError(EXIT_PRECONDITION, "RECORD_PATH_CONFLICT", `Expected an ordinary evidence file: ${file}.`, { file });
  }
}

/** A fully written receipt becomes visible in one no-replace operation, including across processes. */
export function installEvidence(file: string, value: unknown): void {
  guardEvidencePath(file);
  const parent = path.dirname(file);
  fs.mkdirSync(parent, { recursive: true });
  const temp = path.join(parent, `.staging-${randomUUID()}`);
  const body = `${jcsStringify(value)}\n`;
  const fd = fs.openSync(temp, "wx");
  try {
    try {
      fs.writeFileSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(temp, file);
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
      guardEvidencePath(file);
      if (fs.readFileSync(file, "utf8") !== body) {
        throw new WpkgError(EXIT_PRECONDITION, "RECORD_BASELINE_CHANGED", `Evidence already bound at ${file}.`, { file });
      }
    }
  } finally {
    fs.unlinkSync(temp);
  }
}

export function readRecordEvidence(file: string): RecordEvidence | undefined {
  guardEvidencePath(file);
  if (!fs.existsSync(file)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "RECORD_INVALID_JSON", `Cannot parse recovery evidence at ${file}.`, { file });
  }
  const parsed = RecordEvidenceSchema.safeParse(raw);
  if (!parsed.success || sha256Prefixed(jcsStringify(parsed.data.manifest)) !== parsed.data.recordId) {
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "INVALID_RECORD_EVIDENCE", `Invalid recovery manifest or Record ID at ${file}.`, { file });
  }
  return parsed.data;
}

/** A cold restore without a readable title may contain an original second H1. Never strip it twice. */
export function packageHeading(bytes: Buffer, body?: TreeEntry, text = bytes.toString("utf8")) {
  if (body?.size === bytes.length && sha256Prefixed(bytes) === body.sha256) return undefined;
  return findMarkdownH1(text);
}

/** Archive this body, not the mutable display heading. Preserve the BOM and all other bytes. */
export function recoveryReadmeBody(file: string, body?: TreeEntry): Buffer | undefined {
  if (!fs.existsSync(file)) return undefined;
  const bytes = fs.readFileSync(file);
  const text = bytes.toString("utf8");
  const heading = packageHeading(bytes, body, text);
  if (heading === undefined) return bytes;
  if (!bytes.equals(Buffer.from(text))) {
    throw new WpkgError(EXIT_PRECONDITION, "RECORD_README_ENCODING", `Cannot safely separate the display title from invalid UTF-8 at ${file}.`, { file });
  }
  const start = Buffer.byteLength(text.slice(0, heading.start));
  let end = Buffer.byteLength(text.slice(0, heading.end));
  if (bytes[end] === 13) end++;
  if (bytes[end] === 10) end++;
  if (start === 0) return end === bytes.length && body?.size !== 0 ? undefined : bytes.subarray(end);
  return Buffer.concat([bytes.subarray(0, start), bytes.subarray(end)]);
}

export function differingFiles(expected: readonly TreeEntry[], actual: readonly TreeEntry[]) {
  const remaining = new Map(actual.map(entry => [entry.path, entry]));
  const differences: { path: string; expected: TreeEntry | null; actual: TreeEntry | null }[] = [];
  for (const entry of expected) {
    const found = remaining.get(entry.path);
    if (found?.size !== entry.size || found.sha256 !== entry.sha256) {
      differences.push({ path: entry.path, expected: entry, actual: found ?? null });
    }
    remaining.delete(entry.path);
  }
  for (const entry of remaining.values()) differences.push({ path: entry.path, expected: null, actual: entry });
  return differences;
}

/** Compare complete output trees and slot-ordered upstream results, independent of record provenance. */
export function historicalResultId(pkgId: string, outputs: readonly TreeEntry[],
  inputs: readonly { slot: string; pkgId: string; path?: string; resultId: string }[]) {
  return sha256Prefixed(jcsStringify({ version: 1, pkgId, outputs, inputs }));
}

/** Caller has verified the v5 trees against the actual files. Reuse those digests, not a second output read. */
export function buildRecordEvidence(
  pkgDir: string, manifest: PackageManifest, origin: RecoveryManifest["origin"],
  upstream: ReadonlyMap<string, RecordEvidence>, observedAt: string, prior?: RecordEvidence,
  expected = prior?.manifest,
): RecordEvidence {
  const files: TreeEntry[] = [];
  for (const name of ["manifest.json", "spec.yaml"]) {
    const { size, sha256 } = hashFileBytes(path.join(pkgDir, name));
    files.push({ path: name, size, sha256 });
  }
  const readme = recoveryReadmeBody(path.join(pkgDir, "README.md"), expected?.files.find(entry => entry.path === "README.md"));
  if (readme !== undefined) files.push({ path: "README.md", size: readme.length, sha256: sha256Prefixed(readme) });
  if (manifest.self_check !== undefined) {
    files.push({ path: "check.py", size: fs.statSync(path.join(pkgDir, "check.py")).size, sha256: manifest.self_check.script_sha256 });
  }
  const { identity, outputs, pkg_id: pkgId } = manifest;
  for (const [dir, tree] of [
    ["config", identity.config_tree], ["scripts", identity.impl.mode === "scripted" ? identity.impl.scripts_tree : []], ["out", outputs],
  ] as const) {
    for (const entry of tree) files.push({ ...entry, path: `${dir}/${entry.path}` });
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const inputs: RecoveryManifest["inputs"] = [];
  const results = [];
  for (const slot of Object.keys(identity.inputs).sort()) {
    const input = identity.inputs[slot]!;
    const parent = upstream.get(input.pkg);
    if (parent === undefined || parent.manifest.pkgId !== input.pkg) {
      throw new WpkgError(EXIT_PRECONDITION, "RECORD_INPUT_MISSING", `No exact upstream record for ${pkgId} / ${slot}: ${input.pkg}.`, { pkgId, slot, input });
    }
    const binding = { slot, pkgId: input.pkg, ...(input.path === undefined ? {} : { path: input.path }) };
    inputs.push({ ...binding, recordId: parent.recordId, hostId: parent.manifest.origin.hostId });
    results.push({ ...binding, resultId: parent.resultId });
  }
  const recovery: RecoveryManifest = { version: 1, pkgId, origin: prior?.manifest.origin ?? origin, files, inputs };
  const recordId = sha256Prefixed(jcsStringify(recovery));
  const resultId = historicalResultId(pkgId, outputs, results);
  if (prior !== undefined) {
    if (prior.recordId !== recordId || prior.resultId !== resultId) {
      throw new WpkgError(EXIT_PRECONDITION, "RECORD_BINDING_DRIFT", `Package ${pkgId} no longer matches ${prior.recordId} at ${pkgDir}.`, {
        pkgDir, pkgId, expectedRecordId: prior.recordId, actualRecordId: recordId,
        differences: differingFiles(prior.manifest.files, files), expectedInputs: prior.manifest.inputs, actualInputs: inputs,
      });
    }
    return prior;
  }
  return { recordId, resultId, observedAt, manifest: recovery };
}
