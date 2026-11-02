import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { parse, stringify } from 'yaml';

// Integrations and managed delivery (ticket 10): `workdir integrate` registers
// immutable exact-input→output integrations; `delivery target/show/deliver`
// uses explicit named targets (followed or pinned) with an optional
// review_required policy; readiness is derived, never persisted. Managed
// delivery gates first (exit 1 without commit), stages complete artifacts,
// rechecks every expectation under the lock (drift exits 3), installs before
// registry-last visibility and records exact integration/member hashes.
// Unrelated side-axis findings never block a selected target and arbitrary
// manual copying stays outside managed gating. Every scenario runs the public
// workdir CLI against isolated workdir roots — the CLI + filesystem seam only.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const DAG_FILE = 'workdir-dag.yaml';
const README_SRC = '# consumer README\n\nUse these members.\n';

interface CliResult { code: number | null; stdout: string; stderr: string }

function runCli(args: string[], cwd: string, env: Record<string, string> = {}): CliResult {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env } });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function spawnCli(args: string[], cwd: string, env: Record<string, string> = {}): ChildProcess {
  return spawn('bun', [CLI, ...args], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
}

function settle(child: ChildProcess): Promise<CliResult> {
  const { promise, resolve } = Promise.withResolvers<CliResult>();
  let out = '';
  let err = '';
  child.stdout?.on('data', (d: string) => { out += d; });
  child.stderr?.on('data', (d: string) => { err += d; });
  child.on('exit', (code) => resolve({ code, stdout: out.trim(), stderr: err.trim() }));
  return promise;
}

/** Poll until fn() holds, rejecting at the deadline. The awaited condition is
 *  a real cross-process lock file (a live bun child owns it) — deterministic
 *  fake timers cannot produce that signal, so the poll is condition-driven
 *  with no fixed sleep (same harness as the lock/v4-reviews suites). */
async function waitUntil(fn: () => boolean, timeoutMs = 15_000): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const deadline = Date.now() + timeoutMs;
  const poll = (): void => {
    if (fn()) { resolve(); return; }
    if (Date.now() > deadline) { reject(new Error('condition not reached in time')); return; }
    setTimeout(poll, 40);
  };
  poll();
  await promise;
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-delivery-'));
}

function newV4(root: string, caseName = 'delivery-e2e'): string {
  const r = runCli(['new', caseName, '--root', root, '--json'], root);
  if (r.code !== 0) throw new Error(`workdir new failed: ${r.stderr}`);
  return String(jsonDoc(r).dir);
}

const jsonDoc = (r: CliResult): Record<string, unknown> => JSON.parse(r.stdout) as Record<string, unknown>;
const refused = (doc: Record<string, unknown>) =>
  expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
const sha = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
const dagOf = (wd: string): Record<string, unknown> =>
  parse(readFileSync(join(wd, DAG_FILE), 'utf8')) as Record<string, unknown>;

interface Finding {
  code: string;
  severity: string;
  target: string;
  subject: string;
  path?: string;
  expected?: string;
  actual?: string;
  reason: string;
  required_action: string;
}

/** The shared findings array of a v4 failure/scope document (named boundary,
 *  same convention as the scoped-doctor suite's `doctorDoc`). */
const findingsOf = (doc: Record<string, unknown>): Finding[] => (doc.findings ?? []) as Finding[];
const findCode = (doc: Record<string, unknown>, code: string): Finding | undefined =>
  findingsOf(doc).find((f) => f.code === code);

/** Run a CLI mutation that must succeed; throw with stderr otherwise. */
function must(args: string[], root: string): Record<string, unknown> {
  const r = runCli(args, root);
  if (r.code !== 0) throw new Error(`workdir ${args.join(' ')} failed (${r.code}): ${r.stderr}`);
  return jsonDoc(r);
}

/** Declare an output over written member files and publish it as a result.
 *  Returns the full revision id of the new revision. */
function publishOutput(
  root: string,
  wd: string,
  stepSel: string,
  stepPath: string,
  output: string,
  members: Record<string, string>,
): string {
  const outputsDir = join(wd, ...stepPath.split('/'), 'outputs');
  mkdirSync(outputsDir, { recursive: true });
  const names = Object.keys(members);
  for (const name of names) writeFileSync(join(outputsDir, name), members[name]);
  const io = runCli(['step', 'io', stepSel, '--output', output,
    '--members', names.map((n) => `outputs/${n}`).join(';'), '--workdir', wd, '--json'], root);
  if (io.code !== 0) throw new Error(`step io failed: ${io.stderr}`);
  writeFileSync(join(root, 'README-src.md'), README_SRC);
  const pub = runCli(['result', 'publish', '--step', stepSel, '--output', output,
    '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
  if (pub.code !== 0) throw new Error(`result publish failed: ${pub.stderr}`);
  return String(jsonDoc(pub).revision);
}

const revisionDirOf = (wd: string, axis: string, result: string, revision: string) =>
  join(wd, 'publications', axis, result, 'revisions', revision.replaceAll(':', '-'));

interface DeliveryFixture {
  root: string;
  wd: string;
  consPath: string;
  mainR1: string;
  finalR1: string;
  /** Republish cons/final from edited bytes — advances current. */
  publishFinalR2: () => string;
  /** Republish main/report from edited bytes — advances current. */
  publishMainR2: () => string;
}

/** Two-axis fixture: main publishes `report` r1; the consumer axis `cons`
 *  follows it through intake `src`, publishes `final` r1 from an integration
 *  step and registers the exact integration. */
function deliveryFixture(root: string, opts: { integrate?: boolean; target?: boolean } = {}): DeliveryFixture {
  const wd = newV4(root);
  must(['step', 'new', 'produce', '--axis', 'main', '--workdir', wd, '--json'], root);
  const mainR1 = publishOutput(root, wd, 'main/step-00-produce', 'axis-1-main/step-00-produce', 'report', {
    'report.csv': 'r1-report\n',
    'summary.md': 'r1-summary\n',
  });
  const axis = must(['axis', 'new', 'cons', '--purpose', 'consumer axis', '--workdir', wd, '--json'], root);
  const consPath = String(axis.path);
  must(['intake', 'add', 'src', '--from', 'main/report', '--axis', 'cons', '--workdir', wd, '--json'], root);
  must(['step', 'new', 'assemble', '--axis', 'cons', '--workdir', wd, '--json'], root);
  must(['step', 'io', 'cons/step-00-assemble', '--use-intake', 'src', '--workdir', wd, '--json'], root);
  const finalR1 = publishOutput(root, wd, 'cons/step-00-assemble', `${consPath}/step-00-assemble`, 'final', {
    'final.csv': 'final-r1\n',
  });
  if (opts.integrate !== false) {
    must(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', wd, '--json'], root);
  }
  if (opts.target !== false) {
    must(['delivery', 'target', 'cons-final', '--result', 'cons/final', '--workdir', wd, '--json'], root);
  }
  const publishFinalR2 = (): string => {
    const path = join(wd, ...`${consPath}/step-00-assemble/outputs/final.csv`.split('/'));
    writeFileSync(path, 'final-r2\n');
    const pub = runCli(['result', 'publish', '--step', 'cons/step-00-assemble', '--output', 'final',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    if (pub.code !== 0) throw new Error(`result publish failed: ${pub.stderr}`);
    return String(jsonDoc(pub).revision);
  };
  const publishMainR2 = (): string => {
    writeFileSync(join(wd, 'axis-1-main', 'step-00-produce', 'outputs', 'report.csv'), 'r2-report\n');
    const pub = runCli(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    if (pub.code !== 0) throw new Error(`result publish failed: ${pub.stderr}`);
    return String(jsonDoc(pub).revision);
  };
  return { root, wd, consPath, mainR1, finalR1, publishFinalR2, publishMainR2 };
}

/** A side axis whose captured typed input went stale — an unrelated blocker. */
function addStaleSideAxis(fx: DeliveryFixture): void {
  const { root, wd } = fx;
  const axis = must(['axis', 'new', 'side', '--purpose', 'unrelated side investigation', '--workdir', wd, '--json'], root);
  const sidePath = String(axis.path);
  must(['step', 'new', 'src', '--axis', 'side', '--workdir', wd, '--json'], root);
  mkdirSync(join(wd, ...`${sidePath}/step-00-src/outputs`.split('/')), { recursive: true });
  writeFileSync(join(wd, ...`${sidePath}/step-00-src/outputs/probe.csv`.split('/')), 'probe-1\n');
  must(['step', 'io', 'side/step-00-src', '--output', 'probe', '--members', 'outputs/probe.csv',
    '--workdir', wd, '--json'], root);
  must(['step', 'new', 'use', '--axis', 'side', '--workdir', wd, '--json'], root);
  must(['step', 'io', 'side/step-01-use', '--use', 'step-00-src:probe', '--workdir', wd, '--json'], root);
  must(['step', 'io', 'side/step-01-use', '--capture', '--workdir', wd, '--json'], root);
  writeFileSync(join(wd, ...`${sidePath}/step-00-src/outputs/probe.csv`.split('/')), 'probe-2\n');
}

describe('integrate: immutable exact-input→output registrations', () => {
  test('integrate binds exact intake revisions and refuses rewrites', () => {
    const root = tmp();
    const fx = deliveryFixture(root, { integrate: false, target: false });
    const r = runCli(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', fx.wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc).toMatchObject({
      ok: true,
      committed: true,
      axis: 'cons',
      step: 'step-00-assemble',
      result: 'final',
      revision: fx.finalR1,
    });
    expect(doc.inputs).toEqual([{
      kind: 'intake',
      intake: 'src',
      source: { axis: 'main', result: 'report' },
      revision: fx.mainR1,
    }]);
    const dag = dagOf(fx.wd) as { axes: Array<{ id: string; steps: Array<{ id: string; integrations?: unknown[] }> }> };
    const cons = dag.axes.find((a) => a.id === 'cons')!;
    expect(cons.steps.find((s) => s.id === 'step-00-assemble')?.integrations).toHaveLength(1);

    // Historical integrations are never rewritten: the same revision refuses.
    const again = runCli(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', fx.wd, '--json'], root);
    expect(again.code).toBe(2);
    refused(jsonDoc(again));

    // A step without declared inputs has nothing exact to bind.
    const noInputs = runCli(['integrate', 'main/step-00-produce', '--output', 'report', '--workdir', fx.wd, '--json'], root);
    expect(noInputs.code).toBe(2);
    refused(jsonDoc(noInputs));

    // A step without the declared output refuses with the declaration action.
    const noOutput = runCli(['integrate', 'cons/step-00-assemble', '--output', 'phantom', '--workdir', fx.wd, '--json'], root);
    expect(noOutput.code).toBe(2);
    refused(jsonDoc(noOutput));
  }, 60_000);

  test('a second integration for a new output revision appends without touching history', () => {
    const root = tmp();
    const fx = deliveryFixture(root, { target: false });
    const finalR2 = fx.publishFinalR2();
    must(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', fx.wd, '--json'], root);
    const dag = dagOf(fx.wd) as { axes: Array<{ id: string; steps: Array<{ id: string; integrations?: Array<{ output: { revision: string } }> }> }> };
    const cons = dag.axes.find((a) => a.id === 'cons')!;
    const integrations = cons.steps.find((s) => s.id === 'step-00-assemble')?.integrations ?? [];
    expect(integrations).toHaveLength(2);
    expect(integrations.map((i) => i.output.revision)).toEqual([fx.finalR1, finalR2]);
  }, 60_000);
});

describe('delivery targets: explicit named followed and pinned targets', () => {
  test('target creation, duplicate refusal and pin validation', () => {
    const root = tmp();
    const fx = deliveryFixture(root, { target: false });
    const r = runCli(['delivery', 'target', 'cons-final', '--result', 'cons/final', '--workdir', fx.wd, '--json'], root);
    expect(r.code).toBe(0);
    expect(jsonDoc(r)).toMatchObject({
      committed: true,
      target: { name: 'cons-final', axis: 'cons', result: 'final', review_required: false },
    });
    const dag = dagOf(fx.wd) as { delivery_targets: Array<Record<string, unknown>> };
    // review_required false is omitted from the persisted bytes (optionals
    // are never-present until set), so followers keep their exact shape.
    expect(dag.delivery_targets).toEqual([{ name: 'cons-final', axis: 'cons', result: 'final' }]);

    const dup = runCli(['delivery', 'target', 'cons-final', '--result', 'cons/final', '--workdir', fx.wd, '--json'], root);
    expect(dup.code).toBe(2);
    refused(jsonDoc(dup));

    const missingResult = runCli(['delivery', 'target', 'other', '--result', 'cons/nope', '--workdir', fx.wd, '--json'], root);
    expect(missingResult.code).toBe(2);
    refused(jsonDoc(missingResult));

    const pinNoReason = runCli(['delivery', 'target', 'pinned', '--result', `cons/final@${fx.finalR1}`,
      '--workdir', fx.wd, '--json'], root);
    expect(pinNoReason.code).toBe(2);
    refused(jsonDoc(pinNoReason));

    const pinMissingRevision = runCli(['delivery', 'target', 'pinned', '--result', 'cons/final',
      '--revision', 'r9:sha256:' + 'a'.repeat(64), '--reason', 'reproducibility', '--workdir', fx.wd, '--json'], root);
    expect(pinMissingRevision.code).toBe(2);
    refused(jsonDoc(pinMissingRevision));

    const reasonNoPin = runCli(['delivery', 'target', 'reasonless', '--result', 'cons/final',
      '--reason', 'why', '--workdir', fx.wd, '--json'], root);
    expect(reasonNoPin.code).toBe(2);
    refused(jsonDoc(reasonNoPin));
  }, 60_000);

  test('delivery show derives readiness and never persists it', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    const r = runCli(['delivery', 'show', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r) as { targets: Array<Record<string, unknown>> };
    expect(doc.targets).toHaveLength(1);
    expect(doc.targets[0]).toMatchObject({
      name: 'cons-final',
      axis: 'cons',
      result: 'final',
      basis: 'current',
      revision: fx.finalR1,
      ready: true,
      blockers: 0,
      deliveries: [],
    });
    // Readiness is derived, not stored: the root carries no readiness flag.
    const dag = dagOf(fx.wd);
    expect(dag['delivery_ready']).toBeUndefined();

    const unknown = runCli(['delivery', 'show', 'phantom', '--workdir', fx.wd, '--json'], root);
    expect(unknown.code).toBe(2);
    refused(jsonDoc(unknown));
  }, 60_000);
});

describe('managed gate: unintegrated and stale classes', () => {
  test('missing integration: current output is unintegrated, exit 1, no commit', () => {
    const root = tmp();
    const fx = deliveryFixture(root, { integrate: false });
    const show = runCli(['delivery', 'show', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(show.code).toBe(1);
    const showDoc = jsonDoc(show) as { targets: Array<{ blockers: number; findings: Finding[] }> };
    expect(showDoc.targets[0].ready).toBe(false);
    expect(showDoc.targets[0].findings.map((f) => f.code)).toContain('DELIVERY_UNINTEGRATED');

    const deliver = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(deliver.code).toBe(1);
    const doc = jsonDoc(deliver);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'gate-blocked' });
    expect(doc.blockers).toBeGreaterThan(0);
    const unintegrated = findCode(doc, 'DELIVERY_UNINTEGRATED')!;
    expect(unintegrated.subject).toBe(`cons/final@${fx.finalR1}`);

    // No delivery commit and nothing visible on disk.
    const dag = dagOf(fx.wd);
    expect(dag['deliveries']).toBeUndefined();
    expect(existsSync(join(fx.wd, 'deliveries'))).toBe(false);

    // Whole-workdir doctor sees the delivery blocker too.
    const doctor = runCli(['doctor', '--workdir', fx.wd, '--json'], root);
    expect(doctor.code).toBe(1);
    expect(findCode(jsonDoc(doctor), 'DELIVERY_UNINTEGRATED')).toBeDefined();
  }, 60_000);

  test('no fallback to older integrated revisions when a newer revision is unintegrated', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    const finalR2 = fx.publishFinalR2();
    const deliver = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(deliver.code).toBe(1);
    const doc = jsonDoc(deliver);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'gate-blocked' });
    const unintegrated = findCode(doc, 'DELIVERY_UNINTEGRATED')!;
    expect(unintegrated.subject).toBe(`cons/final@${finalR2}`);
    // The older integrated revision was never silently delivered.
    expect(dagOf(fx.wd)['deliveries']).toBeUndefined();
    expect(existsSync(join(fx.wd, 'deliveries'))).toBe(false);
  }, 60_000);

  test('changed followed inputs make the integration stale', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    const mainR2 = fx.publishMainR2();
    const deliver = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(deliver.code).toBe(1);
    const doc = jsonDoc(deliver);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'gate-blocked' });
    const stale = findCode(doc, 'DELIVERY_INTEGRATION_STALE')!;
    expect(stale.subject).toBe(`cons/final@${fx.finalR1}`);
    expect(stale.expected).toContain(fx.mainR1);
    expect(stale.actual).toContain(mainR2);
    // The dependency path names the exact bound revision (the integration's
    // expectation), mirroring the intake pin convention.
    expect(stale.dependency_path).toEqual([`main/report@${fx.mainR1}`, `cons/final@${fx.finalR1}`]);
    expect(dagOf(fx.wd)['deliveries']).toBeUndefined();
  }, 60_000);

  test('outdated final files are integrity blockers until the bytes are restored', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    const memberAbs = join(revisionDirOf(fx.wd, 'cons', 'final', fx.finalR1), 'members', 'outputs', 'final.csv');
    writeFileSync(memberAbs, 'tampered\n');
    const deliver = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(deliver.code).toBe(1);
    expect(findCode(jsonDoc(deliver), 'PUBLICATION_CHANGED_BYTES')).toBeDefined();
    expect(dagOf(fx.wd)['deliveries']).toBeUndefined();

    writeFileSync(memberAbs, 'final-r1\n');
    const ok = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(ok.code).toBe(0);
    expect(jsonDoc(ok)).toMatchObject({ committed: true, delivery: 1, revision: fx.finalR1 });
  }, 60_000);
});

describe('review_required policy: exact-revision acceptance', () => {
  test('missing review blocks; the bound review satisfies; a late intake reopens the blocker', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    must(['delivery', 'target', 'reviewed', '--result', 'cons/final', '--review-required',
      '--workdir', fx.wd, '--json'], root);

    const noReview = runCli(['delivery', 'deliver', 'reviewed', '--workdir', fx.wd, '--json'], root);
    expect(noReview.code).toBe(1);
    expect(findCode(jsonDoc(noReview), 'DELIVERY_REVIEW_MISSING')).toBeDefined();

    // `review new` binds the exact selected revision.
    must(['review', 'new', 'cons/final', '--workdir', fx.wd, '--json'], root);
    const bound = runCli(['delivery', 'deliver', 'reviewed', '--workdir', fx.wd, '--json'], root);
    expect(bound.code).toBe(0);
    expect(jsonDoc(bound)).toMatchObject({ committed: true, delivery: 1, revision: fx.finalR1 });

    // A late captured intake reopens its blocker until it is resolved.
    const live = join(fx.wd, 'reviews', 'cons', 'final', 'review-1', 'live', 'outputs', 'final.csv');
    writeFileSync(live, 'review feedback: fix the header\n');
    must(['review', 'intake', 'cons/final/review-1', '--workdir', fx.wd, '--json'], root);
    const reopened = runCli(['delivery', 'deliver', 'reviewed', '--workdir', fx.wd, '--json'], root);
    expect(reopened.code).toBe(1);
    expect(findCode(jsonDoc(reopened), 'DELIVERY_REVIEW_UNRESOLVED')).toBeDefined();

    must(['review', 'resolve', 'cons/final/review-1/1', '--note', 'accepted with edits', '--workdir', fx.wd, '--json'], root);
    const accepted = runCli(['delivery', 'deliver', 'reviewed', '--workdir', fx.wd, '--json'], root);
    expect(accepted.code).toBe(0);
    expect(jsonDoc(accepted)).toMatchObject({ committed: true, delivery: 2, revision: fx.finalR1 });
  }, 90_000);

  test('a newly selected revision requires fresh review acceptance', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    must(['delivery', 'target', 'reviewed', '--result', 'cons/final', '--review-required',
      '--workdir', fx.wd, '--json'], root);
    must(['review', 'new', 'cons/final', '--workdir', fx.wd, '--json'], root);
    must(['delivery', 'deliver', 'reviewed', '--workdir', fx.wd, '--json'], root);

    // Publish + integrate r2: the follower target selects r2, whose review
    // does not exist — the r1 acceptance never carries forward.
    const finalR2 = fx.publishFinalR2();
    must(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', fx.wd, '--json'], root);
    const moved = runCli(['delivery', 'deliver', 'reviewed', '--workdir', fx.wd, '--json'], root);
    expect(moved.code).toBe(1);
    const missing = findCode(jsonDoc(moved), 'DELIVERY_REVIEW_MISSING')!;
    expect(missing.subject).toBe(`cons/final@${finalR2}`);
    expect(missing.required_action).toContain(`review new cons/final@${finalR2}`);

    must(['review', 'new', `cons/final@${finalR2}`, '--workdir', fx.wd, '--json'], root);
    const fresh = runCli(['delivery', 'deliver', 'reviewed', '--workdir', fx.wd, '--json'], root);
    expect(fresh.code).toBe(0);
    expect(jsonDoc(fresh)).toMatchObject({ committed: true, revision: finalR2 });
  }, 90_000);
});

describe('pinned and followed targets coexist', () => {
  test('a pinned target delivers its exact revision while the follower selects current', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    must(['delivery', 'target', 'dt-pin', '--result', `cons/final@${fx.finalR1}`,
      '--reason', 'reproducible archive build', '--workdir', fx.wd, '--json'], root);
    must(['delivery', 'target', 'dt-follow', '--result', 'cons/final', '--workdir', fx.wd, '--json'], root);

    const finalR2 = fx.publishFinalR2();
    must(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', fx.wd, '--json'], root);

    const pinned = runCli(['delivery', 'deliver', 'dt-pin', '--workdir', fx.wd, '--json'], root);
    expect(pinned.code).toBe(0);
    const pinnedDoc = jsonDoc(pinned);
    expect(pinnedDoc).toMatchObject({ committed: true, delivery: 1, revision: fx.finalR1, basis: 'pin' });

    const followed = runCli(['delivery', 'deliver', 'dt-follow', '--workdir', fx.wd, '--json'], root);
    expect(followed.code).toBe(0);
    expect(jsonDoc(followed)).toMatchObject({ committed: true, delivery: 1, revision: finalR2, basis: 'current' });

    const dag = dagOf(fx.wd) as { deliveries: Array<{ target: string; revision: string; delivery: number }> };
    expect(dag.deliveries.map((d) => [d.target, d.revision])).toEqual([
      ['dt-pin', fx.finalR1],
      ['dt-follow', finalR2],
    ]);
  }, 90_000);
});

describe('concurrency and interruption', () => {
  test('concurrent target movement during delivery exits 3 without commit', async () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    // The publisher holds the lock through its commit: the delivery's first
    // gate sees final r1, then current moves to an unintegrated r2 before the
    // locked recheck — a stale-precondition non-commit (spec exit 3).
    const holder = spawnCli(['result', 'publish', '--step', 'cons/step-00-assemble', '--output', 'final',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root, { WORKDIR_LOCK_HOLD_MS: '6000' });
    await waitUntil(() => existsSync(join(fx.wd, 'workdir.lock')));
    const deliver = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(deliver.code).toBe(3);
    const doc = jsonDoc(deliver);
    expect(doc).toMatchObject({ ok: false, committed: false });
    expect(String(doc.reason)).toBe('stale-precondition');
    expect(String(doc.error)).toContain('cons/final');

    const done = await settle(holder);
    expect(done.code).toBe(0);
    const finalR2 = String(jsonDoc(done).revision);
    // Nothing was committed or installed while the expectations drifted.
    expect(dagOf(fx.wd)['deliveries']).toBeUndefined();
    expect(existsSync(join(fx.wd, 'deliveries'))).toBe(false);
    // The drift is exactly the gate state: r2 is unintegrated (exit 1).
    const after = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(after.code).toBe(1);
    const unintegrated = findCode(jsonDoc(after), 'DELIVERY_UNINTEGRATED')!;
    expect(unintegrated.subject).toBe(`cons/final@${finalR2}`);
  }, 60_000);

  test('interrupted installation leaves an unregistered orphan that is never overwritten', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    const crashed = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root,
      { WORKDIR_DELIVER_CRASH_POINT: 'after-install' });
    expect(crashed.code).toBe(4);
    const crashDoc = jsonDoc(crashed);
    expect(crashDoc).toMatchObject({ ok: false, committed: false, reason: 'error' });
    // Installed but unregistered: registry-last visibility held.
    expect(dagOf(fx.wd)['deliveries']).toBeUndefined();
    const orphan = join(fx.wd, 'deliveries', 'cons-final', 'delivery-1');
    expect(existsSync(join(orphan, 'outputs', 'final.csv'))).toBe(true);
    expect(readFileSync(join(orphan, 'outputs', 'final.csv'), 'utf8')).toBe('final-r1\n');

    // The retry allocates the next number and never touches the orphan.
    const retry = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(retry.code).toBe(0);
    expect(jsonDoc(retry)).toMatchObject({ committed: true, delivery: 2, path: 'deliveries/cons-final/delivery-2' });
    expect(readdirSync(join(fx.wd, 'deliveries', 'cons-final')).sort()).toEqual(['delivery-1', 'delivery-2']);
    expect(readFileSync(join(orphan, 'outputs', 'final.csv'), 'utf8')).toBe('final-r1\n');
  }, 60_000);
});

describe('unrelated axes, audit evidence and ungated manual copies', () => {
  test('unrelated side-axis findings never block the selected target', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    addStaleSideAxis(fx);

    // Whole-workdir diagnosis still reports the side axis (exit 1)...
    const doctor = runCli(['doctor', '--workdir', fx.wd, '--json'], root);
    expect(doctor.code).toBe(1);
    const sideStale = findCode(jsonDoc(doctor), 'STEP_INPUT_STALE')!;
    expect(sideStale.target).toBe('side/step-01-use');

    // ...the side axis scope reports it...
    const axisDoctor = runCli(['doctor', '--axis', 'side', '--workdir', fx.wd, '--json'], root);
    expect(axisDoctor.code).toBe(1);

    // ...but the selected target gate excludes it and delivers.
    const deliver = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(deliver.code).toBe(0);
    expect(jsonDoc(deliver)).toMatchObject({ committed: true, delivery: 1, revision: fx.finalR1 });
    const show = runCli(['delivery', 'show', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(show.code).toBe(0);
    expect((jsonDoc(show) as { targets: Array<{ blockers: number }> }).targets[0].blockers).toBe(0);
  }, 90_000);

  test('delivery records stay immutable audit evidence; manual copying stays ungated', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    const delivered = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(delivered.code).toBe(0);
    const doc = jsonDoc(delivered) as {
      path: string;
      members: Array<{ path: string; length: number; sha256: string }>;
      integration: { step: string; output: { result: string; revision: string }; inputs: unknown[] };
    };
    const bundleFile = join(fx.wd, ...doc.path.split('/'), 'outputs', 'final.csv');
    expect(doc.members).toEqual([{ path: 'outputs/final.csv', length: Buffer.byteLength('final-r1\n'), sha256: sha('final-r1\n') }]);
    expect(doc.integration).toMatchObject({
      step: 'step-00-assemble',
      output: { result: 'final', revision: fx.finalR1 },
    });

    // Arbitrary manual copying is nobody's gate: copy and even corrupt the
    // delivered bundle — no managed finding exists for delivered bytes.
    writeFileSync(join(root, 'manual-copy.csv'), readFileSync(bundleFile));
    writeFileSync(bundleFile, 'someone edited the delivered copy\n');
    const doctor = runCli(['doctor', '--workdir', fx.wd, '--json'], root);
    expect(doctor.code).toBe(0);
    const deliveryFindings = findingsOf(jsonDoc(doctor)).filter((f) => f.code.startsWith('DELIVERY'));
    expect(deliveryFindings).toEqual([]);

    // The record still binds the original delivered member hashes (audit
    // evidence, not a readiness stamp), and the target still reads ready.
    const dag = dagOf(fx.wd) as { deliveries: Array<{ members: Array<{ sha256: string }> }> };
    expect(dag.deliveries[0].members[0].sha256).toBe(sha('final-r1\n'));
    const show = runCli(['delivery', 'show', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(show.code).toBe(0);
    const showDoc = jsonDoc(show) as { targets: Array<{ ready: boolean; deliveries: unknown[] }> };
    expect(showDoc.targets[0].ready).toBe(true);
    expect(showDoc.targets[0].deliveries).toHaveLength(1);
  }, 90_000);
});

describe('doctor/status delivery-target scope and exit contract', () => {
  test('doctor --delivery-target scopes the selected target closure', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    const r = runCli(['doctor', '--delivery-target', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r) as { scope: string; target: string; axis: string; blockers: number };
    expect(doc).toMatchObject({ ok: true, scope: 'delivery-target', target: 'cons-final', axis: 'cons', blockers: 0 });

    const unknown = runCli(['doctor', '--delivery-target', 'phantom', '--workdir', fx.wd, '--json'], root);
    expect(unknown.code).toBe(2);
    refused(jsonDoc(unknown));

    const mixed = runCli(['doctor', '--delivery-target', 'cons-final', '--axis', 'cons', '--workdir', fx.wd, '--json'], root);
    expect(mixed.code).toBe(2);
    refused(jsonDoc(mixed));

    const status = runCli(['status', '--delivery-target', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(status.code).toBe(0);
    const statusDoc = jsonDoc(status) as { scope: string; target: string };
    expect(statusDoc).toMatchObject({ scope: 'delivery-target', target: 'cons-final' });
  }, 60_000);

  test('unknown targets refuse; a hand-edited broken pin is a gate blocker', () => {
    const root = tmp();
    const fx = deliveryFixture(root);
    must(['delivery', 'target', 'dt-pin', '--result', `cons/final@${fx.finalR1}`,
      '--reason', 'reproducible archive build', '--workdir', fx.wd, '--json'], root);

    // Unknown targets are selection refusals (exit 2), never gate failures.
    const unknown = runCli(['delivery', 'deliver', 'phantom', '--workdir', fx.wd, '--json'], root);
    expect(unknown.code).toBe(2);
    refused(jsonDoc(unknown));

    // Hand-edit the pinned revision to an unregistered id (the CLI never
    // creates this state): the target cannot resolve — a gate blocker with
    // the stable broken-reference code, not a crash.
    const dagPath = join(fx.wd, DAG_FILE);
    const dag = dagOf(fx.wd) as {
      delivery_targets: Array<{ name: string; pin?: { revision: string } }>;
    };
    const pin = dag.delivery_targets.find((t) => t.name === 'dt-pin')!;
    pin.pin!.revision = `r9:sha256:${'b'.repeat(64)}`;
    writeFileSync(dagPath, stringify(dag));

    const show = runCli(['delivery', 'show', 'dt-pin', '--workdir', fx.wd, '--json'], root);
    expect(show.code).toBe(1);
    const showDoc = jsonDoc(show) as { targets: Array<{ problem?: string; findings: Finding[] }> };
    expect(showDoc.targets[0].ready).toBe(false);
    expect(showDoc.targets[0].problem).toContain('not registered');
    expect(showDoc.targets[0].findings.map((f) => f.code)).toContain('DELIVERY_TARGET_BROKEN_REFERENCE');

    const deliver = runCli(['delivery', 'deliver', 'dt-pin', '--workdir', fx.wd, '--json'], root);
    expect(deliver.code).toBe(1);
    expect(findCode(jsonDoc(deliver), 'DELIVERY_TARGET_BROKEN_REFERENCE')).toBeDefined();
  }, 60_000);
});
