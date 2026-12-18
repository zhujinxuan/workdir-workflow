import type { TreeEntry } from "../schemas/package.ts";
import type { ExactRecord } from "./publication-archive.ts";
import type { CatalogRow } from "./publication-catalog.ts";
import { differingFiles, historicalResultId } from "./record-evidence.ts";

type Input = CatalogRow["inputs"][number];
type Gap = { chain: string[]; input: Input; reason: string };
type Difference = { chain: string[]; expectedRecordId: string; actualRecordId: string } & (
  { path: string; expected: TreeEntry | null; actual: TreeEntry | null } | { expectedInput: Input | null; actualInput: Input | null }
);
interface Evidence {
  row: CatalogRow;
  resultId: string | null;
  parents: Map<string, Evidence>;
  missing: Gap[];
}

/** Compare the whole upstream result even when the selected path and downstream outputs match. */
function compare(left: Evidence, right: Evidence, differences: Difference[], chain: string[] = []) {
  if (left.resultId === right.resultId) return;
  const origin = { chain, expectedRecordId: left.row.recordId, actualRecordId: right.row.recordId };
  for (const diff of differingFiles(left.row.outputs, right.row.outputs)) differences.push({ ...origin, ...diff });
  const remaining = new Map(right.row.inputs.map(input => [input.slot, input]));
  for (const input of left.row.inputs) {
    const other = remaining.get(input.slot);
    remaining.delete(input.slot);
    if (!other || input.pkgId !== other.pkgId || input.path !== other.path) {
      differences.push({ ...origin, expectedInput: input, actualInput: other ?? null });
    } else {
      compare(left.parents.get(input.slot)!, right.parents.get(input.slot)!, differences, [...chain, input.slot]);
    }
  }
  for (const input of remaining.values()) differences.push({ ...origin, expectedInput: null, actualInput: input });
}

interface Display {
  title: string | null;
  checkedAt: string | null;
  stale: boolean;
  reason?: string;
}
interface DiscoveredRecord extends ExactRecord {
  role: CatalogRow["role"];
  project: string;
  case: string;
  location: string;
  sealedAt: string;
  inputs?: Input[];
  outputs?: TreeEntry[];
  display?: Display;
}
interface Group {
  resultId: string | null;
  count: number;
  records: DiscoveredRecord[];
  missing: Gap[];
  differences: Difference[];
}

/** Invalid, missing or out-of-scope bindings remain separate records. No fallback by Package ID. */
export function groupResults(rows: CatalogRow[], expand: boolean, lookup: (input: Input) => CatalogRow | undefined) {
  const resolved = new Map<string, Evidence>();
  const visiting = new Set<string>();
  function resolve(row: CatalogRow): Evidence {
    const cached = resolved.get(row.recordId);
    if (cached) return cached;
    visiting.add(row.recordId);
    const parents = new Map<string, Evidence>();
    const missing: Gap[] = [];
    const inputs = [];
    for (const input of row.inputs) {
      const match = resolved.get(input.recordId)?.row ?? lookup(input);
      if (!match || match.hostId !== input.hostId || match.pkgId !== input.pkgId || match.recordId !== input.recordId ||
          visiting.has(input.recordId) || match.role === "verify" || (input.path !== undefined && !match.outputs.some(entry =>
            entry.path === input.path || entry.path.startsWith(`${input.path}/`)))) {
        missing.push({ chain: [input.slot], input, reason: match ? "invalid_binding" : "not_in_scope_or_index" });
        continue;
      }
      const parent = resolve(match);
      parents.set(input.slot, parent);
      if (!parent.resultId) {
        for (const gap of parent.missing) missing.push({ ...gap, chain: [input.slot, ...gap.chain] });
      } else {
        inputs.push({ slot: input.slot, pkgId: input.pkgId, resultId: parent.resultId,
          ...(input.path === undefined ? {} : { path: input.path }) });
      }
    }
    visiting.delete(row.recordId);
    const resultId = missing.length ? null : historicalResultId(row.pkgId, row.outputs, inputs);
    const value = { row, resultId, parents, missing };
    resolved.set(row.recordId, value);
    return value;
  }
  const packages = new Map<string, { baseline?: Evidence; results: Map<string, Group> }>();
  for (const row of rows) {
    const evidence = resolve(row);
    let pkg = packages.get(row.pkgId);
    if (!pkg) {
      pkg = { results: new Map() };
      packages.set(row.pkgId, pkg);
    }
    const key = evidence.resultId ?? `uncompared:${row.recordId}`;
    let group = pkg.results.get(key);
    if (!group) {
      group = { resultId: evidence.resultId, count: 0, records: [], missing: evidence.missing, differences: [] };
      pkg.results.set(key, group);
      if (evidence.resultId) {
        if (pkg.baseline) compare(pkg.baseline, evidence, group.differences);
        else pkg.baseline = evidence;
      }
    }
    group.count++;
    if (expand || group.count === 1) {
      const { hostId, pkgId, recordId, role, project, location, sealedAt, inputs, outputs } = row;
      group.records.push({ hostId, pkgId, recordId, role, project, case: row.case, location, sealedAt, ...(expand && { inputs, outputs }) });
    }
  }
  return Array.from(packages, ([pkgId, pkg]) => ({ pkgId, results: [...pkg.results.values()] }));
}
