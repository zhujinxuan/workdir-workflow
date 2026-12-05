import { lstatSync, readdirSync, renameSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { UsageRefusedError } from './contract.ts';
import { atomicWrite } from './fsutil.ts';
import { withWorkdirLock } from './lock.ts';
import { parseDagV4 } from './parse-v4.ts';
import { findAxisOrRefuse } from './refusals.ts';
import { AxisIdSchema, DAG_FILENAME, type AxisSpec, type DagFileV4 } from './schema.ts';
import { serializeDagV4 } from './serialize-v4.ts';
import { stepReference } from './step-reference.ts';
import { axisStorageNamespaceV4 } from './storage.ts';
import { readDagV4OrThrow } from './v4.ts';

export interface AxisRenamed {
  operation: string;
  old_axis: string;
  axis: string;
  old_path: string;
  path: string;
  replayability: NonNullable<AxisSpec['replayability']>;
}

const fold = (path: string): string => path.toLowerCase();
const atOrUnder = (ancestor: string, path: string): boolean =>
  ancestor === '.' || path === ancestor || path.startsWith(`${ancestor}/`);
const overlaps = (a: string, b: string): boolean =>
  atOrUnder(fold(a), fold(b)) || atOrUnder(fold(b), fold(a));

/** Match relocation's portable-path rules, including Windows aliases. */
function assertCanonicalPath(path: string): void {
  if (!path || path.normalize('NFC') !== path || path.split('/').some((part) =>
    !part || part === '.' || part === '..' || /[<>:"\\|?*\x00-\x1f]/.test(part)
    || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new UsageRefusedError(`unsafe axis rename path: '${path}'`);
  }
}

function isManagedPath(path: string): boolean {
  const first = fold(path.split('/')[0]!);
  return ['publications', 'reviews', 'deliveries', 'workdir-convert-journal', DAG_FILENAME, 'workdir.lock'].includes(first)
    || first.startsWith('workdir.lock.quarantine-') || first.startsWith('.workdir.lock-');
}

/** Inspect every component without following links, as axis relocate does. */
function directoryAt(workdirDir: string, path: string): boolean {
  let current = workdirDir;
  for (const part of path.split('/')) {
    const matches = readdirSync(current).filter((entry) => fold(entry) === fold(part));
    if (matches.length === 0) return false;
    if (matches.length !== 1 || matches[0] !== part) {
      throw new UsageRefusedError(`case-insensitive axis rename collision at '${path}'`);
    }
    current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new UsageRefusedError(`axis rename requires a real directory, not a link or file: '${path}'`);
    }
  }
  return true;
}

function assertNoTreeLinks(workdirDir: string, path: string): void {
  const visit = (absolute: string): void => {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const child = join(absolute, entry.name);
      if (entry.isSymbolicLink()) {
        throw new UsageRefusedError(`axis rename source contains a link: '${relative(workdirDir, child)}'`);
      }
      if (entry.isDirectory()) visit(child);
    }
  };
  visit(join(workdirDir, path));
}

function registeredStoragePaths(dag: DagFileV4): string[] {
  return [
    ...dag.axes.flatMap((axis) => [
      ...(axis.results ?? []).flatMap((result) => result.revisions.flatMap((revision) => [
        revision.path,
        ...(revision.verification ?? []).map((verification) => verification.path),
      ])),
      ...(axis.reviews ?? []).flatMap((registry) => registry.reviews.map((review) => review.path)),
    ]),
    ...(dag.deliveries ?? []).map((delivery) => delivery.path),
  ];
}

function destinationPath(dag: DagFileV4, source: string, newId: string): string {
  const ordinal = /^axis-([1-9][0-9]*)-/.exec(basename(source));
  if (ordinal) return `axis-${ordinal[1]}-${newId}`;
  // Nonstandard registered directories have no physical ordinal to preserve.
  let next = 1;
  for (const axis of dag.axes) {
    const match = /^axis-([1-9][0-9]*)-/.exec(basename(axis.path));
    if (match) next = Math.max(next, Number.parseInt(match[1]!, 10) + 1);
  }
  return `axis-${next}-${newId}`;
}

/** Rename live ownership only. Captured fingerprints and historical records
 * deliberately retain their original paths/identities; repair and replay are
 * explicit, never inferred from this move or from an input recapture. */
export function renameAxisV4(workdirDir: string, oldId: string, newId: string): AxisRenamed {
  for (const id of [oldId, newId]) {
    if (!AxisIdSchema.safeParse(id).success) {
      throw new UsageRefusedError(
        `invalid axis id: '${id}' — use lowercase ASCII slugs (a-z, 0-9, hyphens; starts with a letter or digit)`,
      );
    }
  }
  if (oldId === newId) throw new UsageRefusedError('axis rename requires different source and destination ids');

  return withWorkdirLock(workdirDir, 'axis-rename', (lock) => {
    const dag = readDagV4OrThrow(workdirDir);
    const axis = findAxisOrRefuse(dag, oldId);
    if (dag.axes.some((other) => other.id === newId)) {
      throw new UsageRefusedError(`axis id already exists: ${newId}`);
    }
    if (axis.path === '.') {
      throw new UsageRefusedError(
        `axis '${oldId}' is root-backed (path '.'); first use workdir axis relocate ${oldId}`
          + ` --path axis-N-${oldId} [--include <companions>] to select and move its working files, then rename it`,
      );
    }
    const oldPath = axis.path;
    assertCanonicalPath(oldPath);
    const path = destinationPath(dag, oldPath, newId);
    assertCanonicalPath(path);
    if (isManagedPath(oldPath) || isManagedPath(path) || overlaps(oldPath, path)) {
      throw new UsageRefusedError(`axis rename source or destination overlaps managed storage or itself: '${oldPath}' -> '${path}'`);
    }
    // A directory is movable only when it is the single working owner of all
    // its registered steps. Do not strand steps or move another axis's work.
    for (const step of axis.steps) {
      assertCanonicalPath(step.path);
      if (step.path === oldPath || !atOrUnder(oldPath, step.path)) {
        throw new UsageRefusedError(`axis '${oldId}' does not exclusively contain its step '${step.path}'`);
      }
    }
    for (const other of dag.axes) {
      if (other === axis) continue;
      const owned = [...(other.path === '.' ? [] : [other.path]), ...other.steps.map((step) => step.path)];
      for (const registered of owned) {
        assertCanonicalPath(registered);
        if (overlaps(oldPath, registered) || overlaps(path, registered)) {
          throw new UsageRefusedError(`axis rename overlaps another axis '${other.id}' at '${registered}'`);
        }
      }
    }
    for (const registered of registeredStoragePaths(dag)) {
      assertCanonicalPath(registered);
      if (overlaps(oldPath, registered) || overlaps(path, registered)) {
        throw new UsageRefusedError(`axis rename overlaps registered managed storage at '${registered}'`);
      }
    }
    if (!directoryAt(workdirDir, oldPath)) {
      throw new UsageRefusedError(`axis rename source directory is missing: '${oldPath}'`);
    }
    // Check entries rather than existsSync: dangling links and case-only
    // aliases are collisions too, regardless of the host filesystem.
    if (readdirSync(workdirDir).some((entry) => fold(entry) === fold(path))) {
      throw new UsageRefusedError(`axis rename destination already exists; refusing collision or merge: '${path}'`);
    }
    for (const step of axis.steps) {
      if (!directoryAt(workdirDir, step.path)) {
        throw new UsageRefusedError(`axis rename registered step directory is missing: '${step.path}'`);
      }
    }
    assertNoTreeLinks(workdirDir, oldPath);

    // Reserve historical storage ownership even for an axis with no current
    // artifacts: a fresh axis reusing oldId must not adopt old orphan bytes.
    axis.storage_namespace = axisStorageNamespaceV4(dag, axis);
    axis.id = newId;
    axis.path = path;
    const remapPath = (value: string): string =>
      atOrUnder(oldPath, value) ? `${path}${value.slice(oldPath.length)}` : value;
    for (const step of axis.steps) step.path = remapPath(step.path);
    for (const result of axis.results ?? []) {
      for (const revision of result.revisions) revision.produced_by.axis = newId;
    }
    const remapLegacy = (value: string): string => {
      // Only unmistakable direct root-relative live IO paths, not prose,
      // sibling references, external paths or imported source provenance.
      if (/[\s\\:]/.test(value) || value.split('/').some((part) => !part || part === '.' || part === '..')) return value;
      return remapPath(value);
    };
    const remapStep = (axisId: string, value: string): string => {
      const ref = stepReference(axisId, value);
      return ref.axis === oldId ? `${newId}/${ref.step}` : value;
    };
    for (const liveAxis of dag.axes) {
      if (liveAxis.branch_origin?.axis === oldId) liveAxis.branch_origin.axis = newId;
      if (liveAxis.continues_from === oldId) liveAxis.continues_from = newId;
      for (const intake of liveAxis.intakes ?? []) {
        if (intake.source.axis === oldId) intake.source.axis = newId;
      }
      for (const step of liveAxis.steps) {
        step.inputs = step.inputs.map(remapLegacy);
        step.outputs = step.outputs.map(remapLegacy);
        step.adhoc_outputs = step.adhoc_outputs.map(remapLegacy);
        for (const input of step.typed_inputs ?? []) input.step = remapStep(liveAxis.id, input.step);
        if (step.superseded_by != null) step.superseded_by = remapStep(liveAxis.id, step.superseded_by);
      }
    }
    for (const target of dag.delivery_targets ?? []) {
      if (target.axis === oldId) target.axis = newId;
    }
    axis.replayability = {
      dirty: true,
      reason: `Axis moved from '${oldId}' at '${oldPath}' to '${newId}' at '${path}'; repair paths, scripts, links and cross-boundary consumers, then replay and verify before acknowledging replayability.`,
      updated_at: new Date().toISOString(),
    };
    const candidate = serializeDagV4(dag);
    const parsed = parseDagV4(candidate);
    if (!parsed.dag) {
      throw new UsageRefusedError(`axis rename candidate is invalid: ${parsed.drift.join('; ')}`);
    }
    let moved = false;
    try {
      renameSync(join(workdirDir, oldPath), join(workdirDir, path));
      moved = true;
      atomicWrite(join(workdirDir, DAG_FILENAME), candidate);
    } catch (error) {
      if (moved) {
        try {
          // Never overwrite a concurrently occupied original location.
          const parent = join(workdirDir, ...oldPath.split('/').slice(0, -1));
          if (readdirSync(parent).some((entry) => fold(entry) === fold(basename(oldPath)))) {
            throw new Error('original source is occupied');
          }
          renameSync(join(workdirDir, path), join(workdirDir, oldPath));
        } catch (rollbackError) {
          throw new Error(
            `axis rename failed (${String(error)}); rollback incomplete; working directory retained at '${path}', original path '${oldPath}': ${String(rollbackError)}`,
            { cause: error },
          );
        }
      }
      throw error;
    }
    return {
      operation: lock.operation_uuid,
      old_axis: oldId,
      axis: newId,
      old_path: oldPath,
      path,
      replayability: axis.replayability,
    };
  });
}
