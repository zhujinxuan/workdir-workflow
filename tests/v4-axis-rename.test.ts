import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse, stringify } from 'yaml';

// Public CLI + persisted DAG + real filesystem seam. Every scenario owns an
// isolated root; no module mocks, global fault injection, or source assertions.
const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const DAG_FILE = 'workdir-dag.yaml';
const roots: string[] = [];
const REPORT = 'original report\n';
const README = '# Published report\n\nConsumer instructions.\n';

interface CliResult { code: number | null; stdout: string; stderr: string }
interface Replayability { dirty: boolean; reason: string; updated_at: string; verification_note?: string }
interface Fingerprint { path: string; length: number; sha256: string }
interface Integration {
  output: { result: string; revision: string };
  inputs: Array<{ kind: string; source?: { axis: string; result: string }; revision?: string; fingerprints?: Fingerprint[] }>;
  created: string;
}
interface Step {
  id: string;
  path: string;
  status: string;
  inputs: string[];
  typed_inputs?: Array<{ step: string; output: string; fingerprints: Fingerprint[] }>;
  integrations?: Integration[];
}
interface Review {
  review: number;
  path: string;
  source_revision: string;
  intakes: Array<{ intake: number; snapshot: string; source_revision: string; members: Fingerprint[]; reconciliation: { state: string } }>;
}
interface Axis {
  id: string;
  path: string;
  purpose: string;
  steps: Step[];
  replayability?: Replayability;
  intakes?: Array<{ name: string; source: { axis: string; result: string } }>;
  branch_origin?: { axis: string; anchor: string };
  continues_from?: string;
  results?: Array<{ name: string; current_revision: string; revisions: Array<{ revision: string; path: string; produced_by: { axis: string; step: string } }> }>;
  reviews?: Array<{ result: string; reviews: Review[] }>;
}
interface Dag {
  axes: Axis[];
  delivery_targets?: Array<{ name: string; axis: string; result: string }>;
  deliveries?: unknown[];
}
interface Finding { code: string; severity: string; target: string; path?: string }
interface Diagnosis {
  ok: boolean;
  blockers: number;
  findings: Finding[];
  axes?: Axis[];
}

interface PublicationResponse { path: string; revision: string; manifest_sha256: string }
interface ReviewResponse { path: string; review: number; source_revision: string }
interface Orphan { kind: string; path: string; resumable: boolean; discardable: boolean }
interface OrphanInventory { orphans: Orphan[] }

function runCli(args: string[], cwd: string, env: Record<string, string> = {}): CliResult {
  const result = spawnSync('bun', [CLI, ...args], {
    cwd, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env },
  });
  return { code: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

function command(wd: string, args: string[], cwd = dirname(wd), env: Record<string, string> = {}): CliResult {
  return runCli([...args, '--workdir', wd, '--json'], cwd, env);
}

function must<T = Record<string, unknown>>(wd: string, args: string[], cwd = dirname(wd)): T {
  const result = command(wd, args, cwd);
  expect(result.code, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as T;
}

function fixture(): { root: string; wd: string } {
  const root = mkdtempSync(join(tmpdir(), 'workdir-axis-rename-'));
  roots.push(root);
  const created = runCli(['new', 'axis-rename', '--root', root, '--json'], root);
  expect(created.code, created.stderr).toBe(0);
  return { root, wd: JSON.parse(created.stdout).dir as string };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const readDag = (wd: string): Dag => parse(readFileSync(join(wd, DAG_FILE), 'utf8')) as Dag;
const axisOf = (wd: string, id: string): Axis => {
  const axis = readDag(wd).axes.find((candidate) => candidate.id === id);
  if (!axis) throw new Error(`missing axis ${id}`);
  return axis;
};
const sha = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Include empty directories, link identities, and every file hash without following links. */
function snapshot(dir: string): string[] {
  const entries: string[] = [];
  const visit = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(current, entry.name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        entries.push(`${rel}:symlink:${JSON.stringify(readlinkSync(path))}`);
      } else if (stat.isDirectory()) {
        entries.push(`${rel}/`);
        visit(path, rel);
      } else {
        entries.push(`${rel}:${sha(readFileSync(path))}`);
      }
    }
  };
  visit(dir, '');
  return entries.sort();
}

function refusedUnchanged(wd: string, args: string[]): Record<string, unknown> {
  const before = snapshot(wd);
  const result = command(wd, args);
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(2);
  const doc = JSON.parse(result.stdout) as Record<string, unknown>;
  expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
  expect(snapshot(wd)).toEqual(before);
  return doc;
}

function producer(wd: string, axis = 'main', contents = REPORT): { step: string; path: string } {
  const created = must<{ path: string; step: string }>(wd, ['step', 'new', 'produce', '--axis', axis]);
  const path = String(created.path);
  mkdirSync(join(wd, path, 'outputs'), { recursive: true });
  writeFileSync(join(wd, path, 'outputs', 'report.csv'), contents);
  const step = `${axis}/${created.step}`;
  must(wd, ['step', 'io', step, '--output', 'report', '--members', 'outputs/report.csv']);
  return { step, path };
}

function publish(wd: string, step: string): PublicationResponse {
  const readme = join(dirname(wd), 'publication-readme.md');
  writeFileSync(readme, README);
  return must<PublicationResponse>(wd, ['result', 'publish', '--step', step, '--output', 'report', '--readme', readme]);
}

function diagnosis(wd: string, args: string[] = []): { result: CliResult; doc: Diagnosis } {
  const result = command(wd, ['doctor', ...args]);
  return { result, doc: JSON.parse(result.stdout) as Diagnosis };
}

function reviewOf(wd: string, axis: string, number = 1): Review {
  const review = axisOf(wd, axis).reviews?.find((registry) => registry.result === 'report')?.reviews.find((record) => record.review === number);
  if (!review) throw new Error(`missing ${axis}/report/review-${number}`);
  return review;
}

describe('axis rename: physical identity and explicit replayability', () => {
  test('moves the whole owned directory, removes old selectors, and permits a fresh independent main', () => {
    const { root, wd } = fixture();
    const source = producer(wd);
    mkdirSync(join(wd, 'axis-1-main', 'unregistered', 'empty'), { recursive: true });
    writeFileSync(join(wd, 'axis-1-main', 'unregistered', 'payload.bin'), Buffer.from([0, 255, 13, 10, 128]));
    writeFileSync(join(wd, 'axis-1-main', 'replay.ts'), 'throw new Error("repair required before replay");\n');
    const payload = snapshot(join(wd, 'axis-1-main'));
    const oldStep = axisOf(wd, 'main').steps[0];

    const renamed = must(wd, ['axis', 'rename', 'main', 'archive']);
    expect(renamed).toMatchObject({ ok: true, committed: true, old_axis: 'main', axis: 'archive', old_path: 'axis-1-main', path: 'axis-1-archive', replayability: { dirty: true } });
    expect(typeof renamed.operation).toBe('string');
    expect(readDag(wd).axes.map((axis) => axis.id)).toEqual(['archive']);
    expect(existsSync(join(wd, 'axis-1-main'))).toBe(false);
    expect(snapshot(join(wd, 'axis-1-archive'))).toEqual(payload);
    expect(axisOf(wd, 'archive').steps[0]).toEqual({ ...oldStep, path: 'axis-1-archive/step-00-produce' });

    for (const args of [['axis', 'show', 'main'], ['step', 'show', source.step], ['step', 'status', source.step, 'done']]) {
      refusedUnchanged(wd, args);
    }
    const movedCwd = join(wd, 'axis-1-archive', 'step-00-produce');
    const inferred = runCli(['step', 'show', '--json'], movedCwd);
    expect(inferred.code, inferred.stderr).toBe(0);
    expect(JSON.parse(inferred.stdout)).toMatchObject({ axis: 'archive', step: { id: 'step-00-produce', path: 'axis-1-archive/step-00-produce' } });
    const selectedFromAxisPath = runCli(['step', 'show', 'step-00-produce', '--json'], join(wd, 'axis-1-archive'));
    expect(selectedFromAxisPath.code, selectedFromAxisPath.stderr).toBe(0);
    expect(JSON.parse(selectedFromAxisPath.stdout)).toMatchObject({ axis: 'archive', step: { id: 'step-00-produce' } });

    const newMain = must(wd, ['axis', 'new', 'main', '--purpose', 'independent new work']);
    expect(newMain.path).toBe('axis-2-main');
    expect(axisOf(wd, 'main')).toMatchObject({ path: 'axis-2-main', purpose: 'independent new work', steps: [] });
    expect(axisOf(wd, 'main').intakes).toBeUndefined();
    expect(axisOf(wd, 'main').branch_origin).toBeUndefined();
    expect(axisOf(wd, 'main').continues_from).toBeUndefined();
    expect(axisOf(wd, 'main').results).toBeUndefined();
    expect(axisOf(wd, 'main').reviews).toBeUndefined();
    expect(axisOf(wd, 'main').replayability).toBeUndefined();
    must(wd, ['step', 'new', 'fresh', '--axis', 'main']);
    must(wd, ['step', 'status', 'archive/step-00-produce', 'done']);
    expect(axisOf(wd, 'archive').steps[0].status).toBe('done');
    expect(axisOf(wd, 'main').steps.map((step) => step.id)).toEqual(['step-00-fresh']);
    expect(readFileSync(join(wd, 'axis-1-archive', 'step-00-produce', 'outputs', 'report.csv'), 'utf8')).toBe(REPORT);
    expect(existsSync(join(root, 'axis-1-main'))).toBe(false);
  }, 120_000);

  test('persists advisory dirty state, requires evidence to clear it, and records each later move afresh', () => {
    const { wd } = fixture();
    refusedUnchanged(wd, ['axis', 'replayable', 'main', '--note', 'no prior move']);
    must(wd, ['axis', 'new', 'side', '--purpose', 'unrelated']);
    const renamed = must<{ operation: string; replayability: Replayability }>(wd, ['axis', 'rename', 'main', 'archive']);
    const dirty = axisOf(wd, 'archive').replayability!;
    expect(dirty).toEqual(renamed.replayability);
    expect(dirty.reason).toContain('main');
    expect(dirty.reason).toContain('archive');
    expect(dirty.reason).toContain('axis-1-main');
    expect(dirty.reason).toContain('axis-1-archive');
    expect(Number.isNaN(Date.parse(dirty.updated_at))).toBe(false);
    expect(dirty.verification_note).toBeUndefined();
    expect(must<{ axes: Axis[] }>(wd, ['axis', 'list']).axes.find((axis) => axis.id === 'archive')?.replayability).toEqual(dirty);
    expect(must<{ axis: Axis }>(wd, ['axis', 'show', 'archive']).axis.replayability).toEqual(dirty);
    const status = must<Diagnosis>(wd, ['status', '--axis', 'archive']);
    expect(status.axes?.[0].replayability).toEqual(dirty);
    expect(status.blockers).toBe(0);
    for (const args of [[], ['--axis', 'archive']]) {
      const found = diagnosis(wd, args);
      expect(found.result.code).toBe(0);
      expect(found.doc.findings.filter((finding) => finding.code === 'AXIS_REPLAYABILITY_DIRTY')).toEqual([
        expect.objectContaining({ severity: 'warning' }),
      ]);
    }
    expect(diagnosis(wd, ['--axis', 'side']).doc.findings.some((finding) => finding.code === 'AXIS_REPLAYABILITY_DIRTY')).toBe(false);
    for (const args of [[], ['--note', ''], ['--note', ' \t\n ']]) {
      refusedUnchanged(wd, ['axis', 'replayable', 'archive', ...args]);
    }
    const evidence = 'Repaired axis-relative paths; bun run replay and bun run verify passed in recorded environment.';
    const cleared = must<{ replayability: Replayability }>(wd, ['axis', 'replayable', 'archive', '--note', evidence]);
    expect(cleared).toMatchObject({ ok: true, committed: true, axis: 'archive', replayability: { dirty: false, reason: dirty.reason, verification_note: evidence } });
    expect(axisOf(wd, 'archive').replayability).toEqual(cleared.replayability);
    expect(must<{ axis: Axis }>(wd, ['axis', 'show', 'archive']).axis.replayability).toEqual(cleared.replayability);
    expect(diagnosis(wd).doc.findings.some((finding) => finding.code === 'AXIS_REPLAYABILITY_DIRTY')).toBe(false);
    must(wd, ['axis', 'rename', 'archive', 'archive-again']);
    const second = axisOf(wd, 'archive-again').replayability!;
    expect(second.dirty).toBe(true);
    expect(second.reason).toContain('axis-1-archive-again');
    expect(second.reason).not.toBe(dirty.reason);
    expect(second.verification_note).toBeUndefined();
    expect(existsSync(join(wd, 'axis-1-archive-again'))).toBe(true);
  }, 120_000);

  test('does not re-certify captured input paths or clear dirty through capture, completion, publication, or integration', () => {
    const { wd } = fixture();
    const source = producer(wd);
    const consumer = must<{ path: string }>(wd, ['step', 'new', 'assemble', '--axis', 'main']);
    const step = 'main/step-01-assemble';
    must(wd, ['step', 'io', step, '--use', 'step-00-produce:report']);
    must(wd, ['step', 'io', step, '--capture']);
    mkdirSync(join(wd, consumer.path, 'outputs'), { recursive: true });
    writeFileSync(join(wd, consumer.path, 'outputs', 'report.csv'), 'assembled report\n');
    must(wd, ['step', 'io', step, '--output', 'report', '--members', 'outputs/report.csv']);
    const revision = publish(wd, step);
    must(wd, ['integrate', step, '--output', 'report']);
    const captured = structuredClone(axisOf(wd, 'main').steps[1].typed_inputs);
    const integration = structuredClone(axisOf(wd, 'main').steps[1].integrations);
    const historical = snapshot(join(wd, revision.path));
    expect(captured?.[0].fingerprints).toEqual([{ path: `${source.path}/outputs/report.csv`, length: Buffer.byteLength(REPORT), sha256: sha(REPORT) }]);

    must(wd, ['axis', 'rename', 'main', 'archive']);
    const moved = axisOf(wd, 'archive');
    expect(moved.steps[1].typed_inputs).toEqual(captured);
    expect(moved.steps[1].integrations).toEqual(integration);
    expect(snapshot(join(wd, revision.path))).toEqual(historical);
    const stale = diagnosis(wd, ['--axis', 'archive']);
    expect(stale.result.code).toBe(1);
    expect(stale.doc.findings.some((finding) => finding.code === 'STEP_INPUT_STALE')).toBe(true);
    expect(stale.doc.findings.some((finding) => finding.code === 'AXIS_REPLAYABILITY_DIRTY')).toBe(true);
    const dirty = moved.replayability;

    // A new capture is an explicit new observation, not evidence that scripts ran.
    must(wd, ['step', 'io', 'archive/step-01-assemble', '--capture']);
    const recaptured = axisOf(wd, 'archive').steps[1].typed_inputs;
    expect(recaptured?.[0].fingerprints).toEqual([{ path: 'axis-1-archive/step-00-produce/outputs/report.csv', length: Buffer.byteLength(REPORT), sha256: sha(REPORT) }]);
    expect(axisOf(wd, 'archive').replayability).toEqual(dirty);
    must(wd, ['step', 'status', 'archive/step-01-assemble', 'done']);
    expect(axisOf(wd, 'archive').replayability).toEqual(dirty);
    publish(wd, 'archive/step-01-assemble');
    expect(axisOf(wd, 'archive').replayability).toEqual(dirty);
    must(wd, ['integrate', 'archive/step-01-assemble', '--output', 'report']);
    expect(axisOf(wd, 'archive').replayability).toEqual(dirty);
    expect(axisOf(wd, 'archive').steps[1].integrations?.[0]).toEqual(integration?.[0]);
    expect(snapshot(join(wd, revision.path))).toEqual(historical);
    const after = diagnosis(wd, ['--axis', 'archive']);
    expect(after.result.code).toBe(0);
    expect(after.doc.findings.some((finding) => finding.code === 'AXIS_REPLAYABILITY_DIRTY')).toBe(true);
  }, 120_000);
});

describe('axis rename: live references and immutable history', () => {
  test('retains intake and lineage owners and target selection rather than rerouting to reused main', () => {
    const { wd } = fixture();
    const source = producer(wd);
    const integrator = must<{ path: string }>(wd, ['step', 'new', 'integrate', '--axis', 'main']);
    must(wd, ['step', 'io', 'main/step-01-integrate', '--use', 'step-00-produce:report']);
    mkdirSync(join(wd, integrator.path, 'outputs'), { recursive: true });
    writeFileSync(join(wd, integrator.path, 'outputs', 'report.csv'), 'assembled historical report\n');
    must(wd, ['step', 'io', 'main/step-01-integrate', '--output', 'report', '--members', 'outputs/report.csv']);
    must(wd, ['step', 'io', 'main/step-01-integrate', '--capture']);
    const publication = publish(wd, 'main/step-01-integrate');
    must(wd, ['integrate', 'main/step-01-integrate', '--output', 'report']);
    must(wd, ['axis', 'new', 'branch', '--purpose', 'branch work', '--branch-from', 'main/step-01-integrate', '--intakes', 'src=main/report']);
    must(wd, ['axis', 'new', 'continuation', '--purpose', 'later work', '--continues-from', 'main']);
    must(wd, ['axis', 'new', 'consumer', '--purpose', 'cross-axis consumer']);
    must(wd, ['intake', 'add', 'src', '--from', 'main/report', '--axis', 'consumer']);
    const consumer = producer(wd, 'consumer', 'consumer report\n');
    must(wd, ['step', 'io', consumer.step, '--use-intake', 'src']);
    const consumerPublication = publish(wd, consumer.step);
    must(wd, ['integrate', consumer.step, '--output', 'report']);
    must(wd, ['delivery', 'target', 'original', '--result', 'main/report']);
    must(wd, ['delivery', 'target', 'consumer-report', '--result', 'consumer/report']);
    const delivered = must(wd, ['delivery', 'deliver', 'consumer-report']);
    const before = readDag(wd);
    const integrations = structuredClone(axisOf(wd, 'consumer').steps[0].integrations);
    const historicalPublication = snapshot(join(wd, publication.path));
    const historicalConsumer = snapshot(join(wd, consumerPublication.path));
    const deliveries = snapshot(join(wd, 'deliveries'));
    expect(integrations?.[0].inputs[0]).toMatchObject({ source: { axis: 'main', result: 'report' }, revision: publication.revision });

    must(wd, ['axis', 'rename', 'main', 'archive']);
    must(wd, ['axis', 'new', 'main', '--purpose', 'independent replacement']);
    const replacement = producer(wd, 'main', 'unrelated replacement\n');
    const newPublication = publish(wd, replacement.step);
    expect(newPublication.revision).not.toBe(publication.revision);
    expect(axisOf(wd, 'branch').branch_origin).toEqual({ axis: 'archive', anchor: 'step-01-integrate' });
    expect(axisOf(wd, 'continuation').continues_from).toBe('archive');
    expect(axisOf(wd, 'branch').intakes?.[0].source).toEqual({ axis: 'archive', result: 'report' });
    expect(axisOf(wd, 'consumer').intakes?.[0].source).toEqual({ axis: 'archive', result: 'report' });
    expect(must(wd, ['intake', 'show', 'src', '--axis', 'consumer']).intake).toMatchObject({ source: { axis: 'archive', result: 'report' }, resolved_revision: publication.revision, revision_path: publication.path });
    expect(readDag(wd).delivery_targets?.find((target) => target.name === 'original')).toMatchObject({ axis: 'archive', result: 'report' });
    const historicalDelivery = command(wd, ['delivery', 'show', 'original']);
    expect(JSON.parse(historicalDelivery.stdout).targets[0].revision).toBe(publication.revision);
    expect(historicalDelivery.code, historicalDelivery.stdout + '\n' + historicalDelivery.stderr).toBe(1);
    const historicalFindings = JSON.parse(historicalDelivery.stdout).targets[0].findings as Array<{ code: string; severity: string }>;
    expect(historicalFindings.filter((finding) => finding.code === 'DELIVERY_INTEGRATION_STALE').length).toBeGreaterThan(0);
    expect(axisOf(wd, 'consumer').steps[0].integrations).toEqual(integrations);
    expect(readDag(wd).deliveries).toEqual(before.deliveries);
    expect(snapshot(join(wd, publication.path))).toEqual(historicalPublication);
    expect(snapshot(join(wd, consumerPublication.path))).toEqual(historicalConsumer);
    expect(snapshot(join(wd, 'deliveries'))).toEqual(deliveries);
    expect(delivered.revision).toBe(consumerPublication.revision);
    const consumerDiagnosis = diagnosis(wd, ['--delivery-target', 'consumer-report']);
    expect(consumerDiagnosis.result.code, consumerDiagnosis.result.stdout + '\n' + consumerDiagnosis.result.stderr).toBe(1);
    expect(consumerDiagnosis.doc.findings.some((finding) => finding.code === 'DELIVERY_INTEGRATION_STALE')).toBe(true);
    const again = command(wd, ['delivery', 'deliver', 'consumer-report']);
    expect(again.code).toBe(1);
    expect(axisOf(wd, 'archive').replayability?.dirty).toBe(true);
  }, 180_000);

  test('same result and revision identities retain distinct publication and review ownership after ID reuse', () => {
    const { wd } = fixture();
    const oldProducer = producer(wd);
    const oldPublication = publish(wd, oldProducer.step);
    const oldReview = must<ReviewResponse>(wd, ['review', 'new', 'main/report']);
    const oldLive = join(wd, oldReview.path, 'live', 'outputs', 'report.csv');
    writeFileSync(oldLive, 'feedback on original work\n');
    must(wd, ['review', 'intake', 'main/report/review-1']);
    const oldReviewRecord = structuredClone(reviewOf(wd, 'main'));
    const historicalPublication = snapshot(join(wd, oldPublication.path));
    const historicalReview = snapshot(join(wd, oldReview.path));
    const historicalIntake = snapshot(join(wd, oldReview.path, 'intakes', '1'));

    must(wd, ['axis', 'rename', 'main', 'archive']);
    must(wd, ['axis', 'new', 'main', '--purpose', 'new work, same output bytes']);
    const freshProducer = producer(wd);
    const freshPublication = publish(wd, freshProducer.step);
    // Producer names are not part of the manifest identity. Equal content
    // must not permit the new registry to hijack the old registered tree.
    expect(freshPublication.revision).toBe(oldPublication.revision);
    expect(freshPublication.manifest_sha256).toBe(oldPublication.manifest_sha256);
    expect(freshPublication.path).not.toBe(oldPublication.path);
    expect(snapshot(join(wd, oldPublication.path))).toEqual(historicalPublication);
    expect(snapshot(join(wd, oldReview.path))).toEqual(historicalReview);
    expect(reviewOf(wd, 'archive')).toEqual(oldReviewRecord);
    expect(axisOf(wd, 'archive').results?.[0].revisions[0]).toMatchObject({ path: oldPublication.path, produced_by: { axis: 'archive', step: 'step-00-produce' } });
    const freshReview = must<ReviewResponse>(wd, ['review', 'new', 'main/report']);
    expect(freshReview.path).not.toBe(oldReview.path);
    expect(readFileSync(join(wd, freshReview.path, 'live', 'outputs', 'report.csv'), 'utf8')).toBe(REPORT);
    expect(readFileSync(oldLive, 'utf8')).toBe('feedback on original work\n');
    const secondOldReview = must<ReviewResponse>(wd, ['review', 'new', 'archive/report']);
    expect(secondOldReview.review).toBe(2);
    expect(secondOldReview.path).not.toBe(freshReview.path);
    expect(secondOldReview.source_revision).toBe(oldPublication.revision);
    must(wd, ['review', 'intake', 'archive/report/review-1']);
    expect(reviewOf(wd, 'archive').intakes.map((intake) => intake.intake)).toEqual([1, 2]);
    expect(reviewOf(wd, 'main').intakes).toEqual([]);
    expect(snapshot(join(wd, oldReview.path, 'intakes', '1'))).toEqual(historicalIntake);
    expect(must<{ result: { current_revision: string } }>(wd, ['result', 'show', 'archive/report']).result.current_revision).toBe(oldPublication.revision);
    expect(must<{ result: { current_revision: string } }>(wd, ['result', 'show', 'main/report']).result.current_revision).toBe(freshPublication.revision);
    expect(must(wd, ['recover', 'orphans']).orphans).toEqual([]);
    for (const path of [oldPublication.path, freshPublication.path, oldReview.path, freshReview.path]) {
      refusedUnchanged(wd, ['recover', 'discard', path]);
    }
    expect(snapshot(join(wd, oldPublication.path))).toEqual(historicalPublication);
  }, 180_000);

  test('damaged historical and fresh review evidence gates only its registered owner after ID reuse', () => {
    const { wd } = fixture();
    must(wd, ['axis', 'new', 'upstream', '--purpose', 'independent integration input']);
    const upstream = producer(wd, 'upstream', 'upstream report\n');
    publish(wd, upstream.step);
    must(wd, ['intake', 'add', 'src', '--from', 'upstream/report', '--axis', 'main']);
    const source = producer(wd);
    must(wd, ['step', 'io', source.step, '--use-intake', 'src']);
    const publication = publish(wd, source.step);
    must(wd, ['integrate', source.step, '--output', 'report']);
    const historical = must<ReviewResponse>(wd, ['review', 'new', 'main/report']);
    must(wd, ['review', 'intake', 'main/report/review-1']);
    must(wd, ['review', 'resolve', 'main/report/review-1/1', '--note', 'accepted original evidence']);
    must(wd, ['delivery', 'target', 'historical', '--result', 'main/report', '--review-required']);
    expect(must(wd, ['delivery', 'deliver', 'historical']).revision).toBe(publication.revision);
    const reviewRecord = structuredClone(reviewOf(wd, 'main'));
    const integrations = structuredClone(axisOf(wd, 'main').steps[0].integrations);
    const publishedBytes = snapshot(join(wd, publication.path));
    const reviewBytes = snapshot(join(wd, historical.path));
    const deliveredBytes = snapshot(join(wd, 'deliveries'));
    const deliveryRecords = structuredClone(readDag(wd).deliveries);
    const historicalMember = `${historical.path}/${reviewRecord.intakes[0].snapshot}/outputs/report.csv`;
    const historicalEvidence = readFileSync(join(wd, historicalMember));

    must(wd, ['axis', 'rename', 'main', 'archive']);
    must(wd, ['axis', 'new', 'main', '--purpose', 'independent replacement']);
    // The move changes live ownership, never immutable evidence or its records.
    expect(reviewOf(wd, 'archive')).toEqual(reviewRecord);
    expect(axisOf(wd, 'archive').steps[0].integrations).toEqual(integrations);
    expect(snapshot(join(wd, publication.path))).toEqual(publishedBytes);
    expect(snapshot(join(wd, historical.path))).toEqual(reviewBytes);
    expect(snapshot(join(wd, 'deliveries'))).toEqual(deliveredBytes);
    expect(readDag(wd).deliveries).toEqual(deliveryRecords);
    expect(diagnosis(wd, ['--delivery-target', 'historical']).doc.blockers).toBe(0);
    expect(must(wd, ['delivery', 'deliver', 'historical']).revision).toBe(publication.revision);
    expect(axisOf(wd, 'archive').replayability?.dirty).toBe(true);

    must(wd, ['intake', 'add', 'src', '--from', 'upstream/report', '--axis', 'main']);
    const replacement = producer(wd);
    must(wd, ['step', 'io', replacement.step, '--use-intake', 'src']);
    const freshPublication = publish(wd, replacement.step);
    must(wd, ['integrate', replacement.step, '--output', 'report']);
    const fresh = must<ReviewResponse>(wd, ['review', 'new', 'main/report']);
    expect(fresh.path.split('/')[1]).not.toBe('main');
    must(wd, ['review', 'intake', 'main/report/review-1']);
    must(wd, ['review', 'resolve', 'main/report/review-1/1', '--note', 'accepted independent evidence']);
    must(wd, ['delivery', 'target', 'fresh', '--result', 'main/report', '--review-required']);
    expect(must(wd, ['delivery', 'deliver', 'fresh']).revision).toBe(freshPublication.revision);
    const freshRecord = structuredClone(reviewOf(wd, 'main'));
    const freshBytes = snapshot(join(wd, fresh.path));
    const freshMember = `${fresh.path}/${freshRecord.intakes[0].snapshot}/outputs/report.csv`;
    const freshEvidence = readFileSync(join(wd, freshMember));

    // Damage is deliberate and occurs only after byte-identical history and
    // successful required-review delivery have been established for both owners.
    for (const damaged of [
      { axis: 'archive', target: 'historical', member: historicalMember, evidence: historicalEvidence, other: 'main', otherTarget: 'fresh', reviewPath: historical.path, bytes: reviewBytes },
      { axis: 'main', target: 'fresh', member: freshMember, evidence: freshEvidence, other: 'archive', otherTarget: 'historical', reviewPath: fresh.path, bytes: freshBytes },
    ]) {
      writeFileSync(join(wd, damaged.member), 'damaged immutable review evidence\n');
      for (const scope of [[], ['--axis', damaged.axis], ['--axis', damaged.axis, '--result', 'report'], ['--delivery-target', damaged.target]]) {
        const found = diagnosis(wd, scope);
        expect(found.result.code, `${scope.join(' ')}\n${found.result.stdout}\n${found.result.stderr}`).toBe(1);
        expect(found.doc.blockers).toBeGreaterThanOrEqual(1);
        expect(found.doc.findings.filter((finding) => finding.code === 'REVIEW_INTAKE_CHANGED_BYTES')).toEqual([
          expect.objectContaining({ severity: 'blocker', target: `${damaged.axis}/report`, path: damaged.member }),
        ]);
      }
      for (const scope of [['--axis', damaged.other], ['--axis', damaged.other, '--result', 'report'], ['--delivery-target', damaged.otherTarget]]) {
        const unrelated = diagnosis(wd, scope);
        expect(unrelated.result.code).toBe(0);
        expect(unrelated.doc.blockers).toBe(0);
        expect(unrelated.doc.findings.some((finding) => finding.code === 'REVIEW_INTAKE_CHANGED_BYTES')).toBe(false);
      }
      const beforeRefusal = snapshot(wd);
      const refused = command(wd, ['delivery', 'deliver', damaged.target]);
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.stdout)).toMatchObject({
        ok: false,
        committed: false,
        findings: expect.arrayContaining([
          expect.objectContaining({ code: 'REVIEW_INTAKE_CHANGED_BYTES', severity: 'blocker', target: `${damaged.axis}/report` }),
        ]),
      });
      expect(snapshot(wd)).toEqual(beforeRefusal);
      must(wd, ['delivery', 'deliver', damaged.otherTarget]);
      writeFileSync(join(wd, damaged.member), damaged.evidence);
      expect(snapshot(join(wd, damaged.reviewPath))).toEqual(damaged.bytes);
    }
    expect(reviewOf(wd, 'archive')).toEqual(reviewRecord);
    expect(reviewOf(wd, 'main')).toEqual(freshRecord);
    expect(snapshot(join(wd, publication.path))).toEqual(publishedBytes);
    const advisory = diagnosis(wd, ['--axis', 'archive']);
    expect(advisory.result.code).toBe(0);
    expect(advisory.doc.findings.filter((finding) => finding.code === 'AXIS_REPLAYABILITY_DIRTY')).toEqual([
      expect.objectContaining({ severity: 'warning' }),
    ]);
  }, 240_000);

  test('review orphans and broken registries do not transfer historical namespace ownership to reused main', () => {
    const { wd } = fixture();
    const source = producer(wd);
    publish(wd, source.step);
    const historical = must<ReviewResponse>(wd, ['review', 'new', 'main/report']);
    must(wd, ['axis', 'rename', 'main', 'archive']);
    must(wd, ['axis', 'new', 'main', '--purpose', 'independent replacement']);
    const orphan = `${historical.path.slice(0, historical.path.lastIndexOf('/'))}/review-10`;
    const unknown = 'reviews/unowned/report/review-1';
    for (const path of [orphan, unknown]) {
      mkdirSync(join(wd, path, 'live', 'outputs'), { recursive: true });
      writeFileSync(join(wd, path, 'live', 'outputs', 'report.csv'), REPORT);
    }
    const orphanPaths = (scope: string[]): string[] => diagnosis(wd, scope).doc.findings
      .filter((finding) => finding.code === 'REVIEW_UNREGISTERED_DIRECTORY')
      .map((finding) => finding.path!).sort();
    expect(orphanPaths([])).toEqual([orphan, 'reviews/unowned'].sort());
    expect(orphanPaths(['--axis', 'archive'])).toEqual([orphan]);
    expect(orphanPaths(['--axis', 'archive', '--result', 'report'])).toEqual([]);
    expect(orphanPaths(['--axis', 'main'])).toEqual([]);

    const registered = readDag(wd);
    const broken = structuredClone(registered);
    delete broken.axes.find((axis) => axis.id === 'archive')!.results;
    writeFileSync(join(wd, DAG_FILE), stringify(broken));
    for (const scope of [[], ['--axis', 'archive']]) {
      const found = diagnosis(wd, scope);
      expect(found.result.code).toBe(1);
      expect(found.doc.findings.filter((finding) => finding.code === 'REVIEW_SOURCE_RESULT_MISSING')).toEqual([
        expect.objectContaining({ severity: 'blocker', target: 'archive/report' }),
      ]);
    }
    expect(diagnosis(wd, ['--axis', 'main']).doc.blockers).toBe(0);
    delete registered.axes.find((axis) => axis.id === 'archive')!.reviews;
    writeFileSync(join(wd, DAG_FILE), stringify(registered));
    expect(orphanPaths(['--axis', 'archive'])).toEqual(['reviews/main/report']);
    expect(orphanPaths(['--axis', 'main'])).toEqual([]);
  }, 120_000);

  test('recovers old-namespace publication and review orphans to the renamed owner, never reused main', () => {
    const { wd } = fixture();
    const source = producer(wd);
    const first = publish(wd, source.step);
    must(wd, ['review', 'new', 'main/report']);
    must(wd, ['axis', 'rename', 'main', 'archive']);
    must(wd, ['axis', 'new', 'main', '--purpose', 'replacement']);
    const fresh = producer(wd, 'main', 'new main report\n');
    publish(wd, fresh.step);
    const readme = join(dirname(wd), 'publication-readme.md');
    writeFileSync(join(wd, 'axis-1-archive', 'step-00-produce', 'outputs', 'report.csv'), 'original owner second revision\n');
    const crashed = command(wd, ['result', 'publish', '--step', 'archive/step-00-produce', '--output', 'report', '--readme', readme], dirname(wd), { WORKDIR_PUBLISH_CRASH_POINT: 'after-install' });
    expect(crashed.code, `${crashed.stdout}\n${crashed.stderr}`).toBe(90);
    // A normal mutation quarantines the dead crash lock before byte-preserving
    // refusal assertions; quarantine itself is legitimate recovery bookkeeping.
    must(wd, ['step', 'status', 'archive/step-00-produce', 'done']);
    const inventory = must<OrphanInventory>(wd, ['recover', 'orphans']);
    const orphan = inventory.orphans.find((entry) => entry.kind === 'publication-revision');
    expect(orphan).toMatchObject({ resumable: true, discardable: true });
    if (!orphan) throw new Error('missing publication revision orphan');
    const ownedOrphanScopes = (scope: string[]): string[] => diagnosis(wd, scope).doc.findings
      .filter((finding) => finding.code === 'PUBLICATION_UNREGISTERED_DIRECTORY').map((finding) => finding.path!);
    expect(ownedOrphanScopes(['--axis', 'archive'])).toContain(orphan.path);
    expect(ownedOrphanScopes(['--axis', 'main'])).not.toContain(orphan.path);
    expect(dirname(dirname(orphan.path))).toBe(dirname(dirname(first.path)));
    const orphanBytes = snapshot(join(wd, orphan.path));
    const newMain = structuredClone(axisOf(wd, 'main'));
    refusedUnchanged(wd, ['recover', 'resume', orphan.path, '--producer', fresh.step]);
    const resumed = must(wd, ['recover', 'resume', orphan.path, '--producer', 'archive/step-00-produce']);
    expect(resumed).toMatchObject({ resumed: orphan.path, kind: 'publication-revision' });
    expect(axisOf(wd, 'archive').results?.[0].revisions).toHaveLength(2);
    expect(axisOf(wd, 'main')).toEqual(newMain);
    expect(snapshot(join(wd, orphan.path))).toEqual(orphanBytes);

    // A complete interrupted review lives beside that owner's registered
    // review, even though the path still contains the former public ID.
    const oldReview = reviewOf(wd, 'archive');
    const reviewOrphan = `${oldReview.path.slice(0, oldReview.path.lastIndexOf('/'))}/review-2`;
    mkdirSync(join(wd, reviewOrphan, 'live', 'outputs'), { recursive: true });
    writeFileSync(join(wd, reviewOrphan, 'live', 'outputs', 'report.csv'), REPORT);
    const reviewInventory = must<OrphanInventory>(wd, ['recover', 'orphans']);
    expect(reviewInventory.orphans.find((entry) => entry.path === reviewOrphan)).toMatchObject({ kind: 'review-instance', resumable: true });
    must(wd, ['recover', 'resume', reviewOrphan, '--revision', first.revision]);
    expect(reviewOf(wd, 'archive', 2)).toMatchObject({ path: reviewOrphan, source_revision: first.revision });
    expect(axisOf(wd, 'main')).toEqual(newMain);
    expect(must(wd, ['recover', 'orphans']).orphans).toEqual([]);
  }, 180_000);
});

describe('axis rename refusals preserve all bytes and directories', () => {
  test('refuses invalid and missing IDs, identity and filesystem collisions without partial movement', () => {
    const { wd } = fixture();
    producer(wd);
    mkdirSync(join(wd, 'axis-1-main', 'empty'));
    must(wd, ['axis', 'new', 'taken', '--purpose', 'existing identity']);
    mkdirSync(join(wd, 'axis-1-blocked'));
    writeFileSync(join(wd, 'axis-1-blocked', 'keep.bin'), Buffer.from([255, 0, 128]));
    for (const args of [
      ['axis', 'rename', 'main', 'Bad_ID'],
      ['axis', 'rename', 'main', '../escape'],
      ['axis', 'rename', 'absent', 'archive'],
      ['axis', 'rename', 'main', 'main'],
      ['axis', 'rename', 'main', 'taken'],
      ['axis', 'rename', 'main', 'blocked'],
    ]) refusedUnchanged(wd, args);
    expect(existsSync(join(wd, 'axis-1-main', 'step-00-produce'))).toBe(true);
    expect(existsSync(join(wd, 'axis-1-archive'))).toBe(false);
  }, 120_000);

  test('refuses case-only and managed-storage destination aliases without choosing another folder', () => {
    const { wd } = fixture();
    producer(wd);
    must(wd, ['axis', 'new', 'taken', '--purpose', 'existing identity']);
    mkdirSync(join(wd, 'axis-1-TAKEN'));
    writeFileSync(join(wd, 'axis-1-TAKEN', 'keep.bin'), Buffer.from([255, 0, 128]));
    refusedUnchanged(wd, ['axis', 'rename', 'main', 'Taken']);
    expect(existsSync(join(wd, 'axis-1-main'))).toBe(true);
  }, 120_000);

  test('refuses a directory that also owns another registered axis or an external registered step', () => {
    for (const overlap of ['axis', 'step'] as const) {
      const { wd } = fixture();
      producer(wd);
      must(wd, ['axis', 'new', 'side', '--purpose', 'independent ownership']);
      const dag = readDag(wd);
      if (overlap === 'axis') {
        dag.axes[1].path = 'axis-1-main/nested';
        mkdirSync(join(wd, 'axis-1-main', 'nested'));
      } else {
        dag.axes[1].steps.push({ id: 'step-00-foreign', path: 'axis-1-main/foreign', status: 'pending', inputs: [] });
        mkdirSync(join(wd, 'axis-1-main', 'foreign'));
      }
      writeFileSync(join(wd, DAG_FILE), stringify(dag));
      refusedUnchanged(wd, ['axis', 'rename', 'main', 'archive']);
      expect(existsSync(join(wd, 'axis-1-main'))).toBe(true);
      expect(existsSync(join(wd, 'axis-1-archive'))).toBe(false);
    }
  }, 120_000);

  test('refuses source trees containing symlinks and missing registered step directories', () => {
    const { wd } = fixture();
    producer(wd);
    symlinkSync('outputs', join(wd, 'axis-1-main', 'outputs-link'));
    refusedUnchanged(wd, ['axis', 'rename', 'main', 'archive']);
    expect(existsSync(join(wd, 'axis-1-main'))).toBe(true);
  }, 120_000);

  test('rolls back the physical move and original DAG bytes after an ordinary dag-commit failure', () => {
    // The rename transaction commits the DAG after the physical move. An
    // injected ordinary atomic-write failure must leave the original working
    // directory and bytes in place; the mocked child keeps the mock scoped
    // so no fault injection can leak into the suite (same seam as baseline
    // relocation rollback tests).
    const { wd } = fixture();
    const source = producer(wd);
    const before = readDag(wd);
    const folders = readdirSync(wd).sort();
    const payload = snapshot(join(wd, 'axis-1-main'));
    const coreUrl = new URL('../src/core/axis-rename.ts', import.meta.url).href;
    const fsutilUrl = new URL('../src/core/fsutil.ts', import.meta.url).href;
    const childSource = `
      import * as realFs from 'node:fs';
      import { join } from 'node:path';
      import { mock } from 'bun:test';
      const root = ${JSON.stringify(wd)};
      const normalize = (path) => String(path).replaceAll('\\\\', '/');
      const dagPath = normalize(join(root, ${JSON.stringify(DAG_FILE)}));
      const rename = realFs.renameSync;
      let injected = false;
      const wrappedFs = {
        ...realFs,
        renameSync(from, to) { return rename(from, to); },
      };
      // The atomic DAG write goes through fsutil; wrapping fs.writeFileSync
      // alone would miss it. Keep every other helper real.
      mock.module('node:fs', () => wrappedFs);
      mock.module('fs', () => wrappedFs);
      mock.module(${JSON.stringify(fsutilUrl)}, () => ({
        ...realFs,
        atomicWrite(path, data) {
          if (!injected && normalize(path) === dagPath) {
            injected = true;
            throw new Error('injected ordinary rename failure: dag-commit');
          }
          return realFs.writeFileSync(path, data);
        },
      }));
      // The rename module loads only after the scoped mocks are installed:
      // static imports would bind real fs before the test boundary exists.
      const { renameAxisV4 } = await import(${JSON.stringify(coreUrl)});
      try {
        renameAxisV4(root, 'main', 'archive');
        console.log(JSON.stringify({ rejected: false, injected }));
      } catch (error) {
        console.log(JSON.stringify({ rejected: true, injected, error: String(error) }));
      }
    `;
    const child = spawnSync('bun', ['-e', childSource], {
      cwd: wd,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toMatchObject({
      rejected: true,
      injected: true,
      error: expect.stringContaining('injected ordinary rename failure'),
    });
    expect(readDag(wd)).toEqual(before);
    expect(snapshot(join(wd, 'axis-1-main'))).toEqual(payload);
    expect(readdirSync(wd).sort()).toEqual(folders);
    expect(existsSync(join(wd, 'axis-1-archive'))).toBe(false);
    const after = runCli(['step', 'show', source.step, '--workdir', wd, '--json'], dirname(wd));
    expect(after.code).toBe(0);
    expect(JSON.parse(after.stdout)).toMatchObject({ axis: 'main', step: { id: 'step-00-produce', path: source.path } });
  }, 120_000);

  test('converted root-backed axes refuse rename until explicitly relocated', () => {
    const { root, wd } = fixture();
    rmSync(join(wd, 'axis-1-main'), { recursive: true });
    mkdirSync(join(wd, 'step-00-legacy', 'outputs'), { recursive: true });
    writeFileSync(join(wd, 'step-00-legacy', 'outputs', 'data.bin'), Buffer.from([0, 128, 255]));
    writeFileSync(join(wd, DAG_FILE), stringify({ version: 3, workdir: basename(wd), steps: [{ id: 'step-00-legacy', status: 'done', inputs: [], outputs: ['outputs/data.bin'] }] }));
    const converted = command(wd, ['convert', '--axis', 'legacy', '--axis-purpose', 'retained work'], root);
    expect(converted.code, `${converted.stdout}\n${converted.stderr}`).toBe(0);
    expect(axisOf(wd, 'legacy').path).toBe('.');
    refusedUnchanged(wd, ['axis', 'rename', 'legacy', 'archive']);
    must(wd, ['axis', 'relocate', 'legacy', '--path', 'axis-1-legacy']);
    must(wd, ['axis', 'rename', 'legacy', 'archive']);
    expect(axisOf(wd, 'archive').path).toBe('axis-1-archive');
    expect(readFileSync(join(wd, 'axis-1-archive', 'step-00-legacy', 'outputs', 'data.bin'))).toEqual(Buffer.from([0, 128, 255]));
  }, 120_000);
});
