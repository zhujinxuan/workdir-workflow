import { BlobSourceError } from "./blob-read.ts";
import { WpkgError } from "./exit.ts";
import type { RepairSubject } from "./original-repair.ts";
import { PublicationFailure, readListedRecord } from "./publication.ts";
import type { ExactRecord, Publication, Readback } from "./publication-archive.ts";
import { catalogLocation, parseCatalog } from "./publication-catalog.ts";
import { checkPublication, type ClosureReport } from "./publication-closure.ts";
import { listObjects } from "./publication-objects.ts";
import { readMetadata, recordLocations, type PublicationRemote } from "./publication-remote.ts";

interface Node extends ExactRecord {
  inputs: Publication["inputs"];
  outputs: { sha256: string }[];
  project: string;
  basis: "catalog" | "publication";
}

function same(a: ExactRecord, b: ExactRecord) {
  return a.hostId === b.hostId && a.recordId === b.recordId && a.pkgId === b.pkgId;
}

/** Start from every matching output and traverse reverse slot edges, not Package IDs or revision history. */
export async function discoverImpact(remote: PublicationRemote, selected: ExactRecord, subject: RepairSubject, all: boolean) {
  const nodes = new Map<string, Node>();
  const unchecked: { hostId: string; reason: string; path?: string }[] = [];
  const witnesses = new Map<string, Readback>();
  for (const hostId of remote.sources) {
    try {
      const { bytes } = await readMetadata(remote, catalogLocation(hostId));
      for (const row of parseCatalog(hostId, bytes)) nodes.set(row.recordId, { ...row, basis: "catalog" });
    } catch (error) {
      if (!(error instanceof BlobSourceError)) throw error;
      if (!all) unchecked.push({ hostId, reason: error.status });
    }
    if (!all) {
      unchecked.push({ hostId, reason: "publications_not_enumerated" });
      continue;
    }
    try {
      const keys = await listObjects(remote, { kind: "store", store: "wpkg-packages", path: `${hostId}/publications/` });
      for (const { path } of keys) {
        try {
          const hex = /\/([0-9a-f]{64})\.json$/.exec(path)?.[1];
          const recordId = `sha256:${hex}`;
          if (!hex || path !== recordLocations(hostId, recordId).commit.path) throw new BlobSourceError("invalid_location", "Unexpected commit key");
          const { ref, recovery, manifest, commit } = await readListedRecord(remote, hostId, recordId);
          nodes.set(recordId, { ...ref, project: recovery.origin.project, inputs: recovery.inputs, outputs: manifest.outputs, basis: "publication" });
          if (commit.inputs.some(input => same(input, selected))) {
            for (const dependency of commit.dependencies ?? []) {
              if (dependency.recordId === selected.recordId) witnesses.set(dependency.commit.sha256, dependency.commit);
            }
          }
        } catch (error) {
          if (!(error instanceof BlobSourceError || error instanceof PublicationFailure)) throw error;
          unchecked.push({ hostId, path, reason: error instanceof BlobSourceError ? error.status : error.report.reason! });
        }
      }
    } catch (error) {
      if (!(error instanceof BlobSourceError)) throw error;
      unchecked.push({ hostId, reason: error.status });
    }
  }
  const children = new Map<string, { node: Node; slot: string }[]>();
  for (const node of nodes.values()) {
    if (all && node.basis === "catalog") unchecked.push({ hostId: node.hostId, path: node.recordId, reason: "unverified_catalog_entry" });
    for (const input of node.inputs) {
      const upstream = nodes.get(input.recordId);
      if (!upstream || !same(input, upstream)) {
        if (all) unchecked.push({ hostId: input.hostId, path: input.recordId, reason: "unverified_binding" });
        if (!same(input, selected)) continue;
      }
      const edges = children.get(input.recordId) ?? [];
      edges.push({ node, slot: input.slot });
      children.set(input.recordId, edges);
    }
  }
  const roots = new Map<string, ExactRecord>();
  const affected: (ExactRecord & { chain: string[]; project?: string; basis: string })[] = [];
  function trace(ref: ExactRecord, chain: string[]) {
    const { hostId, pkgId, recordId } = ref;
    const node = nodes.get(recordId);
    roots.set(recordId, { hostId, pkgId, recordId });
    affected.push({ hostId, pkgId, recordId, chain, basis: node?.basis ?? "selected", ...(node && { project: node.project }) });
    for (const child of children.get(recordId) ?? []) {
      if (chain.includes(child.node.recordId)) {
        unchecked.push({ hostId, path: recordId, reason: "cycle" });
      } else trace(child.node, [child.node.recordId, child.slot, ...chain]);
    }
  }
  trace(selected, [selected.recordId]);
  if (subject.kind === "output") {
    for (const node of nodes.values()) {
      if (node.recordId !== selected.recordId && node.outputs.some(entry => entry.sha256 === subject.sha256)) trace(node, [node.recordId]);
    }
  }
  const witness = witnesses.size === 1 ? witnesses.values().next().value : undefined;
  return { roots, affected, unchecked, witness, conflictingWitnesses: witnesses.size > 1,
    historical: nodes.has(selected.recordId) || witnesses.size > 0, complete: all && !unchecked.length };
}

/** Deliberately separate closure operations: a repaired digest does not attest to any other bytes. */
export async function recheckAffected(remote: PublicationRemote, roots: Map<string, ExactRecord>) {
  const records: ClosureReport[] = [];
  for (const ref of roots.values()) {
    try { records.push(await checkPublication(remote, ref)); }
    catch (error) {
      if (!(error instanceof WpkgError) || error.code !== "PACKAGE_PUBLICATION_INCOMPLETE") throw error;
      const report = error.details as ClosureReport;
      records.push(report);
    }
  }
  for (const report of records) {
    if (report.history !== "unpublished" || !records.some(item => item.inputs?.some(input =>
      input.hostId === report.hostId && input.pkgId === report.pkgId && input.recordId === report.recordId))) continue;
    report.history = "unknown";
    report.current = "missing";
    report.reason = "missing_historical_commit";
    Object.assign(report.records.find(item => item.recordId === report.recordId)!, {
      history: report.history, current: report.current, reason: report.reason,
    });
  }
  return records;
}
