import fs from "node:fs";
import path from "node:path";
import type { WpkgConfig } from "../schemas/config.ts";
import { EXIT_PRECONDITION, EXIT_USAGE_OR_FREEZE } from "../schemas/exit-code.ts";
import { resolveWorkdirsRoot } from "./blobs.ts";
import { listSlotNames, readSlotSnapshot, resolveSlotStorage } from "./current-slot.ts";
import { readDeliveryYaml } from "./delivery.ts";
import { tryAcquireFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy, findFrozenLegacyAncestor, isFrozenLegacyDir } from "./freeze.ts";
import { sha256Hex } from "./hash.ts";
import { jcsStringify } from "./jcs.ts";
import { relativeWithin } from "./path-containment.ts";
import { checkProjectBinding, guardEvidencePath, installEvidence, projectBindingPath } from "./record-evidence.ts";
import { RecordInspection, type VerifiedRecord } from "./records.ts";
import { isProjectPackageRef, resolveCaseDir } from "./store-ref.ts";
import { WpkgError } from "./wpkg-error.ts";

type ProjectBinding = {
  kind: "delivery" | "current" | "verify"; name: string; generation: string; pkgId: string;
  base: string; relpath: string; group: string; recordId?: string | undefined;
};
type Issue = { code: string; message: string; chain: string[]; details?: unknown };

function readBindings(project: string, inspection: RecordInspection, requested: string, locks: DisposableStack) {
  const bindings: ProjectBinding[] = [];
  const unchecked: Issue[] = [];
  const current = path.join(project, "registry", "current");
  const deliveries = path.join(project, "deliveries");
  // Probe existing writer locks without creating files in the Project or its history.
  const excludeWriter = (file: string) => {
    inspection.watch(file);
    const release = tryAcquireFileLock(file, false);
    if (release === undefined) {
      throw new WpkgError(EXIT_PRECONDITION, "RECORD_WRITER_ACTIVE", `A writer still holds ${file}. Stop onboarding this root.`, { file, scope: "root" });
    }
    if (release) locks.defer(release);
  };
  excludeWriter(path.join(project, ".wpkg-current-slots.lock"));
  const observe = (label: string, read: () => void) => {
    try {
      read();
    } catch (error) {
      if (label === requested || !(error instanceof WpkgError) || error.code === "RECORD_WRITER_ACTIVE") throw error;
      unchecked.push({ code: error.code, message: error.message, chain: [label] });
    }
  };
  inspection.watch(current);
  inspection.watch(deliveries);
  if (requested.startsWith("current:")) assertNotFrozenLegacy([current], project);
  if (requested.startsWith("delivery:")) assertNotFrozenLegacy([deliveries], project);
  if (!findFrozenLegacyAncestor(current)) {
    for (const name of listSlotNames(current, true)) {
      const group = `current:${name}`;
      observe(group, () => {
        const slot = path.join(current, name);
        inspection.watch(slot);
        inspection.watch(path.join(current, `.wpkg-slot-${name}.active`));
        excludeWriter(path.join(current, `.wpkg-slot-${name}.lock`));
        const storage = resolveSlotStorage(slot);
        if (storage === undefined) throw new WpkgError(EXIT_PRECONDITION, "RECORD_SLOT_UNPROVEN", `No active generation for ${group}.`, { chain: [group] });
        assertNotFrozenLegacy([storage.dir], project);
        inspection.watch(path.join(storage.dir, "slot.yaml"));
        const snapshot = readSlotSnapshot(slot, storage);
        if (snapshot === undefined) throw new WpkgError(EXIT_PRECONDITION, "RECORD_SLOT_UNPROVEN", `Missing slot.yaml for ${group}.`, { chain: [group] });
        const { pkg_id: pkgId, pkg_relpath: relpath, updated_at } = snapshot.slotData;
        const generation = storage.kind === "managed" ? path.basename(storage.dir) : updated_at;
        bindings.push({ kind: "current", name, generation, pkgId, base: slot, relpath, group });
      });
    }
  }
  if (fs.lstatSync(deliveries, { throwIfNoEntry: false })?.isDirectory() && !isFrozenLegacyDir(deliveries)) {
    for (const entry of fs.readdirSync(deliveries, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const name = entry.name;
      const group = `delivery:${name}`;
      const base = path.join(deliveries, name);
      if (group !== requested && isFrozenLegacyDir(base)) continue;
      observe(group, () => {
        assertNotFrozenLegacy([base], project);
        excludeWriter(path.join(base, ".delivery.lock"));
        const file = path.join(base, "delivery.yaml");
        inspection.watch(file);
        if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
          throw new WpkgError(EXIT_PRECONDITION, "RECORD_DELIVERY_UNPROVEN", `Missing ordinary delivery.yaml for ${group}.`, { chain: [group] });
        }
        const delivery = readDeliveryYaml(file);
        bindings.push({ kind: "delivery", name, generation: name, pkgId: delivery.build.pkg_id, recordId: delivery.build.record_id, base, relpath: delivery.build.relpath, group });
        for (const item of delivery.verifications) {
          bindings.push({ kind: "verify", name: item.name, generation: name, pkgId: item.pkg_id, recordId: item.record_id, base, relpath: item.relpath, group });
        }
      });
    }
  }
  return { bindings, unchecked };
}

export function bindingTarget(project: string, binding: ProjectBinding, inspection: RecordInspection) {
  const { kind, name, generation, pkgId, base, relpath, group } = binding;
  const target = path.resolve(base, relpath);
  const parts = relativeWithin(project, target)?.split(path.sep);
  const chain = [group, ...(kind === "verify" ? [name] : []), pkgId];
  if (parts?.length !== 4 || parts[1] !== "store" || parts[3] !== "out" || path.relative(base, target).split(path.sep).join("/") !== relpath) {
    throw new WpkgError(EXIT_PRECONDITION, "RECORD_LOCATION_MISMATCH", `${group} has an invalid recorded Store location: ${relpath}.`, { chain, target });
  }
  assertNotFrozenLegacy([target], project);
  const caseDir = path.join(project, parts[0]!);
  const dirName = parts[2]!;
  const record = inspection.inspect(caseDir, pkgId, chain, dirName);
  if (binding.recordId !== undefined && binding.recordId !== record.recordId) {
    throw new WpkgError(EXIT_PRECONDITION, "RECORD_BINDING_DRIFT", `Wrong exact record for ${group} at ${target}.`, {
      chain, target, expectedRecordId: binding.recordId, actualRecordId: record.recordId,
    });
  }
  if ((kind === "current" && record.role === "verify") || (kind === "delivery" && record.role !== "build") || (kind === "verify" && record.role !== "verify")) {
    throw new WpkgError(EXIT_PRECONDITION, "RECORD_ROLE_MISMATCH", `${group} points at a ${record.role} package.`, { chain, target, kind });
  }
  const key = { kind, name, generation };
  const evidencePath = projectBindingPath(project, key);
  inspection.watch(evidencePath);
  const value = { ...key, pkgId, recordId: record.recordId, relpath };
  const pinned = checkProjectBinding(evidencePath, value, chain);
  return { record, pinned, value, reference: { ...value, caseDir, dirName, evidencePath } };
}

export interface VerifyPackageInput {
  config: WpkgConfig;
  cwd: string;
  case?: string | undefined;
  pkgRef: string;
  writersStopped: boolean;
  writebackDrained: boolean;
  directVerified: boolean;
}

/** The interlock is an operator attestation for this root, not a claim about historical production or a remote publication. */
export function verifyPackageRecords(input: VerifyPackageInput) {
  const { pkgRef, cwd, config } = input;
  const caseDir = resolveCaseDir(input.case, cwd);
  const project = path.dirname(caseDir);
  const root = resolveWorkdirsRoot(config, cwd);
  assertNotFrozenLegacy([root], cwd);
  if (config.hostId === undefined) throw new WpkgError(EXIT_USAGE_OR_FREEZE, "RECORD_HOST_REQUIRED", "Set a stable hostId in the wpkg configuration before onboarding.");
  const preflight = { writersStopped: input.writersStopped, writebackDrained: input.writebackDrained, directVerified: input.directVerified };
  if (!input.writersStopped || !input.writebackDrained || !input.directVerified || path.relative(root, path.dirname(project)) !== "") {
    throw new WpkgError(EXIT_PRECONDITION, "RECORD_PREFLIGHT_REQUIRED", `Stop legacy writers, drain mount writeback and directly verify the affected objects for the configured root ${root} before onboarding.`, { root, caseDir, preflight });
  }
  const inspection = new RecordInspection(config.hostId);
  const { observedAt } = inspection;
  using locks = new DisposableStack();
  const { bindings, unchecked } = readBindings(project, inspection, pkgRef, locks);
  const selected = bindings.find(binding => binding.kind !== "verify" && binding.group === pkgRef);
  if (isProjectPackageRef(pkgRef) && !selected) {
    throw new WpkgError(EXIT_PRECONDITION, "RECORD_MISSING", `No confirmed project reference ${pkgRef}.`, { chain: [pkgRef], project });
  }
  const issues: Issue[] = [];
  const related = [];
  let record: VerifiedRecord;
  try {
    if (selected) {
      const target = bindingTarget(project, selected, inspection);
      record = target.record;
      related.push(target);
    } else {
      record = inspection.inspect(caseDir, pkgRef);
    }
    const closure = inspection.records;
    const groups = new Set(bindings.filter(binding => closure.some(item => item.pkgId === binding.pkgId ||
      path.join(item.caseDir, "store", item.dirName, "out") === path.resolve(binding.base, binding.relpath))).map(binding => binding.group));
    for (const binding of bindings) {
      if (binding === selected || !groups.has(binding.group)) continue;
      try {
        related.push(bindingTarget(project, binding, inspection));
      } catch (error) {
        if (!(error instanceof WpkgError)) throw error;
        issues.push({ code: error.code, message: error.message, chain: [binding.group, binding.name, binding.pkgId],
          ...(error.details === undefined || error.code === "INVALID_MANIFEST_SCHEMA" ? {} : { details: error.details }) });
      }
    }
  } catch (error) {
    if (error instanceof WpkgError && error.code === "FROZEN_V1_V4_WORKTREE") throw error;
    inspection.assertStable();
    if (!(error instanceof WpkgError) || !error.code.startsWith("RECORD_") || error.code === "RECORD_BASELINE_CHANGED") throw error;
    const details = typeof error.details === "object" && error.details !== null ? error.details : {};
    const failure = { observedAt, root, caseDir, pkgRef, preflight, code: error.code, message: error.message, details };
    const observationPath = path.join(caseDir, ".wpkg", "observations", `${sha256Hex(jcsStringify(failure))}.json`);
    installEvidence(observationPath, failure);
    throw new WpkgError(error.exitCode, error.code, error.message, { ...details, observedAt, observationPath });
  }
  const { pkgId, recordId, resultId, dirName, evidencePath } = record;
  const references = related.map(item => item.reference);
  const records = inspection.records;
  const observation = {
    observedAt, root, preflight, pkgId, recordId, resultId, caseDir: record.caseDir, dirName, evidencePath, references, issues, unchecked,
    scope: "observed-local-closure-and-project-bindings",
  };
  const receipt = { ...observation, records: records.map(item => ({ pkgId: item.pkgId, recordId: item.recordId, evidencePath: item.evidencePath })) };
  const observationPath = path.join(record.caseDir, ".wpkg", "observations", `${sha256Hex(jcsStringify(receipt))}.json`);
  guardEvidencePath(observationPath);
  inspection.commit();
  for (const { reference, value, pinned } of related) if (!pinned) installEvidence(reference.evidencePath, value);
  installEvidence(observationPath, receipt);
  return { ...observation, records, observationPath };
}
