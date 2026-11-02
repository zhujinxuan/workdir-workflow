import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Scoped integrity and freshness diagnosis (ticket 09): one read-only doctor
// for root, axis and selected-result scopes rendering the same structured
// findings through human and JSON output; follow edges compare current
// revisions transitively, pins prune only upstream freshness while the pinned
// historical closure keeps integrity and required-evidence checks; findings
// carry stable codes, expected/actual values, dependency paths and root-cause
// links; informational findings permit exit 0, blockers exit 1 and corrupt
// workflow state exits 4. Every scenario runs the public workdir CLI against
// isolated workdir roots — the CLI + filesystem seam only.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const DAG_FILE = 'workdir-dag.yaml';

interface CliResult { code: number | null; stdout: string; stderr: string }

function runCli(args: string[], cwd: string): CliResult {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 120_000 });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-scoped-doctor-'));
}

function newV4(root: string, caseName = 'scoped-doctor'): string {
  const r = runCli(['new', caseName, '--root', root, '--json'], root);
  if (r.code !== 0) throw new Error(`workdir new failed: ${r.stderr}`);
  return String(jsonDoc(r).dir);
}

const jsonDoc = (r: CliResult): Record<string, unknown> => JSON.parse(r.stdout) as Record<string, unknown>;
const refused = (doc: Record<string, unknown>) =>
  expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
const sha = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
const descriptor = (content: string) => `sha256:${sha(content)} length ${Buffer.byteLength(content, 'utf8')}`;

interface Finding {
  code: string;
  severity: string;
  scope: string;
  target: string;
  subject: string;
  path?: string;
  expected?: string;
  actual?: string;
  dependency_path?: string[];
  root_causes?: Array<{ code: string; target: string; subject: string; path?: string }>;
  reason: string;
  required_action: string;
}

interface DoctorDoc {
  ok: boolean;
  workdir: string;
  scope: string;
  axis?: string;
  result?: string;
  blockers: number;
  findings: Finding[];
}

const doctorDoc = (r: CliResult): DoctorDoc => JSON.parse(r.stdout) as DoctorDoc;
const runDoctor = (root: string, wd: string, scopeArgs: string[] = []): CliResult =>
  runCli(['doctor', ...scopeArgs, '--workdir', wd, '--json'], root);
const codes = (doc: DoctorDoc): string[] => doc.findings.map((f) => f.code);

const README_SRC = '# consumer README\n\nUse these members.\n';

/** Declare `report` over the given member contents on the step and publish it
 *  as result `as`. Returns the full revision id of the new revision. */
function publishReport(
  root: string,
  wd: string,
  stepSel: string,
  stepPath: string,
  members: Record<string, string>,
  as = 'report',
): string {
  const outputsDir = join(wd, ...stepPath.split('/'), 'outputs');
  mkdirSync(outputsDir, { recursive: true });
  const names = Object.keys(members);
  for (const name of names) writeFileSync(join(outputsDir, name), members[name]);
  const io = runCli(['step', 'io', stepSel, '--output', 'report',
    '--members', names.map((n) => `outputs/${n}`).join(';'), '--workdir', wd, '--json'], root);
  if (io.code !== 0) throw new Error(`step io failed: ${io.stderr}`);
  writeFileSync(join(root, 'README-src.md'), README_SRC);
  const pub = runCli(['result', 'publish', '--step', stepSel, '--output', 'report', '--as', as,
    '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
  if (pub.code !== 0) throw new Error(`result publish failed: ${pub.stderr}`);
  return String(jsonDoc(pub).revision);
}

const revisionDirOf = (wd: string, revision: string, result = 'report') =>
  join(wd, 'publications', 'main', result, 'revisions', revision.replaceAll(':', '-'));

/** Main axis with one producer step publishing result `report` (r1). */
function publishedFixture(root: string): { wd: string; r1: string } {
  const wd = newV4(root);
  runCli(['step', 'new', 'producer', '--axis', 'main', '--workdir', wd, '--json'], root);
  const r1 = publishReport(root, wd, 'main/step-00-producer', 'axis-1-main/step-00-producer', {
    'report.csv': 'r1-bytes\n',
    'summary.md': 'r1 summary\n',
  });
  return { wd, r1 };
}

/** Published result plus a branch axis whose intake `src` follows current. */
function branchFollowFixture(root: string): { wd: string; r1: string } {
  const { wd, r1 } = publishedFixture(root);
  const axis = runCli(['axis', 'new', 'br', '--purpose', 'branch work',
    '--branch-from', 'main/step-00-producer', '--workdir', wd, '--json'], root);
  if (axis.code !== 0) throw new Error(axis.stderr);
  const add = runCli(['intake', 'add', 'src', '--from', 'main/report', '--axis', 'br',
    '--workdir', wd, '--json'], root);
  if (add.code !== 0) throw new Error(add.stderr);
  return { wd, r1 };
}

/** Two-step chain on main (base → producer) with a captured handoff, the
 *  published result r1 from the producer, a second revision r2 from a later
 *  step, and a branch axis `br` pinned to r1 with a reason. */
function chainPinFixture(root: string): { wd: string; r1: string; r2: string; baseCsv: string } {
  const wd = newV4(root, 'pin-chain');
  for (const name of ['base', 'producer', 'second']) {
    const s = runCli(['step', 'new', name, '--axis', 'main', '--workdir', wd, '--json'], root);
    if (s.code !== 0) throw new Error(s.stderr);
  }
  const baseCsv = 'axis-1-main/step-00-base/outputs/base.csv';
  mkdirSync(join(wd, 'axis-1-main', 'step-00-base', 'outputs'), { recursive: true });
  writeFileSync(join(wd, baseCsv), 'base-1\n');
  runCli(['step', 'io', 'main/step-00-base', '--output', 'base', '--members', 'outputs/base.csv',
    '--workdir', wd, '--json'], root);
  const use = runCli(['step', 'io', 'main/step-01-producer', '--use', 'step-00-base:base', '--workdir', wd, '--json'], root);
  if (use.code !== 0) throw new Error(use.stderr);
  const capture = runCli(['step', 'io', 'main/step-01-producer', '--capture', '--workdir', wd, '--json'], root);
  if (capture.code !== 0) throw new Error(capture.stderr);
  const r1 = publishReport(root, wd, 'main/step-01-producer', 'axis-1-main/step-01-producer', {
    'report.csv': 'r1-bytes\n',
    'summary.md': 'r1 summary\n',
  });
  const axis = runCli(['axis', 'new', 'br', '--purpose', 'reproducible downstream',
    '--branch-from', 'main/step-01-producer', '--workdir', wd, '--json'], root);
  if (axis.code !== 0) throw new Error(axis.stderr);
  const add = runCli(['intake', 'add', 'src', '--from', 'main/report', '--axis', 'br',
    '--workdir', wd, '--json'], root);
  if (add.code !== 0) throw new Error(add.stderr);
  const pin = runCli(['intake', 'pin', 'src', '--revision', r1, '--reason', 'reproducible rebuild',
    '--axis', 'br', '--workdir', wd, '--json'], root);
  if (pin.code !== 0) throw new Error(pin.stderr);
  const r2 = publishReport(root, wd, 'main/step-02-second', 'axis-1-main/step-02-second', {
    'report.csv': 'r2-bytes\n',
    'summary.md': 'r2 summary\n',
  });
  return { wd, r1, r2, baseCsv };
}

/** Four-step captured handoff chain root→base→mid→end on main; returns each
 *  producer's output path for the cascade mutation. */
function cascadeFixture(root: string): { wd: string; outputs: Record<string, string> } {
  const wd = newV4(root, 'cascade');
  const chain: Array<[string, string | null]> = [
    ['root', null],
    ['base', 'step-00-root:root'],
    ['mid', 'step-01-base:base'],
    ['end', 'step-02-mid:mid'],
  ];
  const outputs: Record<string, string> = {};
  for (const [index, [name, upstream]] of chain.entries()) {
    const s = runCli(['step', 'new', name, '--axis', 'main', '--workdir', wd, '--json'], root);
    if (s.code !== 0) throw new Error(s.stderr);
    const path = `axis-1-main/step-0${index}-${name}`;
    mkdirSync(join(wd, ...path.split('/'), 'outputs'), { recursive: true });
    writeFileSync(join(wd, path, 'outputs', 'data.csv'), `${name}-1\n`);
    outputs[name] = `${path}/outputs/data.csv`;
    const io = runCli(['step', 'io', `main/step-0${index}-${name}`,
      '--output', name, '--members', 'outputs/data.csv', '--workdir', wd, '--json'], root);
    if (io.code !== 0) throw new Error(io.stderr);
    if (upstream) {
      const use = runCli(['step', 'io', `main/step-0${index}-${name}`,
        '--use', upstream, '--workdir', wd, '--json'], root);
      if (use.code !== 0) throw new Error(use.stderr);
      const capture = runCli(['step', 'io', `main/step-0${index}-${name}`,
        '--capture', '--workdir', wd, '--json'], root);
      if (capture.code !== 0) throw new Error(capture.stderr);
    }
  }
  return { wd, outputs };
}

// -- check fixtures (same shape as the ticket-06 suite) ----------------------

const CHECK_PASS_JS = [
  "const fs = require('node:fs');",
  "const join = require('node:path').join;",
  "const bytes = fs.readFileSync('members/outputs/report.csv', 'utf8');",
  "fs.mkdirSync(process.env.WORKDIR_EVIDENCE_DIR, { recursive: true });",
  "fs.writeFileSync(join(process.env.WORKDIR_EVIDENCE_DIR, 'observed.json'), JSON.stringify({ length: bytes.length }));",
  "process.stdout.write('row-count ok\\n');",
  '',
].join('\n');

const declaringContract = (argv: string[]) =>
  JSON.stringify({ version: 1, checks: [{ id: 'row-count', argv }] }, null, 2) + '\n';

/** Published revision whose contract declares one passing `row-count` check
 *  with bound evidence — the evidence-loss scenario's subject. */
function verifiedFixture(root: string): { wd: string; r1: string } {
  const wd = newV4(root, 'verified');
  runCli(['step', 'new', 'producer', '--axis', 'main', '--workdir', wd, '--json'], root);
  const outputsDir = join(wd, 'axis-1-main', 'step-00-producer', 'outputs');
  mkdirSync(outputsDir, { recursive: true });
  writeFileSync(join(outputsDir, 'report.csv'), 'verified-bytes\n');
  writeFileSync(join(outputsDir, 'summary.md'), 'verified summary\n');
  runCli(['step', 'io', 'main/step-00-producer', '--output', 'report',
    '--members', 'outputs/summary.md;outputs/report.csv', '--workdir', wd, '--json'], root);
  writeFileSync(join(root, 'check-pass.js'), CHECK_PASS_JS);
  writeFileSync(join(root, 'contract.json'), declaringContract(['bun', 'contracts/check-pass.js']));
  writeFileSync(join(root, 'README-src.md'), README_SRC);
  const pub = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
    '--as', 'report', '--readme', 'README-src.md',
    '--contracts', `${join(root, 'contract.json')};${join(root, 'check-pass.js')}`,
    '--workdir', wd, '--json'], root);
  if (pub.code !== 0) throw new Error(pub.stderr);
  return { wd, r1: String(jsonDoc(pub).revision) };
}

// ---------------------------------------------------------------------------
// follow update — the follow edge compares current revisions transitively
// ---------------------------------------------------------------------------

describe('doctor — follow update (transitive current comparison)', () => {
  test('a follow edge moves with current and carries the new revision into the consumer scope', () => {
    const root = tmp();
    const { wd, r1 } = branchFollowFixture(root);

    // The follow resolves r1; the consumer scope is sound.
    const clean = runDoctor(root, wd, ['--axis', 'br']);
    expect(clean.code).toBe(0);
    expect(doctorDoc(clean)).toMatchObject({ ok: true, scope: 'axis', axis: 'br', blockers: 0, findings: [] });

    // Publishing r2 advances current; the follow compares against the new
    // current revision and nothing goes stale (followers track movement).
    runCli(['step', 'new', 'second', '--axis', 'main', '--workdir', wd, '--json'], root);
    const r2 = publishReport(root, wd, 'main/step-01-second', 'axis-1-main/step-01-second', {
      'report.csv': 'r2-bytes\n',
      'summary.md': 'r2 summary\n',
    });
    const moved = runDoctor(root, wd, ['--axis', 'br']);
    expect(moved.code).toBe(0);
    expect(doctorDoc(moved).findings).toEqual([]);

    // Corrupting the *current* revision surfaces in the consumer scope
    // through the follow edge — the comparison is transitive, not local.
    const member = join(revisionDirOf(wd, r2), 'members', 'outputs', 'report.csv');
    writeFileSync(member, 'r2-tampered\n');
    const scoped = runDoctor(root, wd, ['--axis', 'br']);
    expect(scoped.code).toBe(1);
    const scopedDoc = doctorDoc(scoped);
    expect(scopedDoc.blockers).toBe(1);
    expect(scopedDoc.findings[0]).toMatchObject({
      code: 'PUBLICATION_CHANGED_BYTES',
      severity: 'blocker',
      target: 'main/report',
      subject: `main/report@${r2}`,
      path: `publications/main/report/revisions/${r2.replaceAll(':', '-')}/members/outputs/report.csv`,
      expected: descriptor('r2-bytes\n'),
      actual: descriptor('r2-tampered\n'),
    });
    // The old revision stays intact and out of the story; root scope shows
    // the same finding — one structured model everywhere.
    expect(codes(doctorDoc(runDoctor(root, wd)))).toEqual(['PUBLICATION_CHANGED_BYTES']);
    expect(existsSync(join(revisionDirOf(wd, r1), 'members', 'outputs', 'report.csv'))).toBe(true);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// consumer pin — pins prune only upstream freshness, never integrity
// ---------------------------------------------------------------------------

describe('doctor — consumer pin (freshness pruned, integrity retained)', () => {
  test('upstream movement and staleness beyond the pin stay out of the pinned scope', () => {
    const root = tmp();
    const { wd, r1, r2, baseCsv } = chainPinFixture(root);
    expect(r2.startsWith('r2:sha256:')).toBe(true);

    // r2's corruption is upstream of the pin: not in the pinned consumer
    // closure, visible at source-axis scope and at root scope.
    writeFileSync(join(revisionDirOf(wd, r2), 'members', 'outputs', 'report.csv'), 'r2-tampered\n');
    const pinned = runDoctor(root, wd, ['--axis', 'br']);
    expect(pinned.code).toBe(0);
    expect(doctorDoc(pinned).findings).toEqual([]);

    const sourceScope = runDoctor(root, wd, ['--axis', 'main']);
    expect(sourceScope.code).toBe(1);
    expect(codes(doctorDoc(sourceScope))).toEqual(['PUBLICATION_CHANGED_BYTES']);
    expect(codes(doctorDoc(runDoctor(root, wd)))).toEqual(['PUBLICATION_CHANGED_BYTES']);

    // The producer's own upstream handoff going stale (base bytes changed
    // after the pin) is freshness above the pin edge — pruned for the pinned
    // consumer, visible at source-axis scope.
    writeFileSync(join(wd, ...baseCsv.split('/')), 'base-2\n');
    const pruned = runDoctor(root, wd, ['--axis', 'br']);
    expect(pruned.code).toBe(0);
    expect(doctorDoc(pruned).findings).toEqual([]);
    const mainScope = runDoctor(root, wd, ['--axis', 'main']);
    expect(mainScope.code).toBe(1);
    const stale = doctorDoc(mainScope).findings.filter((f) => f.code === 'STEP_INPUT_STALE');
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({
      target: 'main/step-01-producer',
      subject: 'main/step-00-base:base',
      path: baseCsv,
      expected: descriptor('base-1\n'),
      actual: descriptor('base-2\n'),
      dependency_path: ['main/step-00-base', 'main/step-01-producer'],
    });
  }, 120_000);

  test('the pinned historical closure keeps integrity checks: a corrupted pin blocks', () => {
    const root = tmp();
    const { wd, r1 } = chainPinFixture(root);
    writeFileSync(join(revisionDirOf(wd, r1), 'members', 'outputs', 'report.csv'), 'r1-tampered\n');

    const pinned = runDoctor(root, wd, ['--axis', 'br']);
    expect(pinned.code).toBe(1);
    const doc = doctorDoc(pinned);
    expect(doc.blockers).toBe(1);
    expect(doc.findings[0]).toMatchObject({
      code: 'PUBLICATION_CHANGED_BYTES',
      subject: `main/report@${r1}`,
      expected: descriptor('r1-bytes\n'),
      actual: descriptor('r1-tampered\n'),
    });
    // Root scope still reports the same corruption — scoping hides nothing
    // from the whole-workdir diagnosis.
    expect(codes(doctorDoc(runDoctor(root, wd)))).toContain('PUBLICATION_CHANGED_BYTES');
  }, 120_000);
});

// ---------------------------------------------------------------------------
// evidence loss — missing evidence stays unknown, never healthy
// ---------------------------------------------------------------------------

describe('doctor — evidence loss (unknown, never healthy)', () => {
  test('a deleted evidence file is a verification blocker in result and root scopes', () => {
    const root = tmp();
    const { wd, r1 } = verifiedFixture(root);

    const before = runDoctor(root, wd, ['--axis', 'main', '--result', 'report']);
    expect(before.code).toBe(0);
    expect(doctorDoc(before).findings).toEqual([]);

    const evidence = join(revisionDirOf(wd, r1), 'verification', 'evidence', 'row-count', 'observed.json');
    rmSync(evidence);

    const resultScope = runDoctor(root, wd, ['--axis', 'main', '--result', 'report']);
    expect(resultScope.code).toBe(1);
    const doc = doctorDoc(resultScope);
    expect(doc.scope).toBe('result');
    expect(doc.axis).toBe('main');
    expect(doc.result).toBe('report');
    expect(doc.blockers).toBe(1);
    expect(doc.findings[0]).toMatchObject({
      code: 'VERIFICATION_EVIDENCE_MISSING_BYTES',
      severity: 'blocker',
      subject: `main/report@${r1}`,
      actual: 'missing',
    });
    expect(codes(doctorDoc(runDoctor(root, wd)))).toContain('VERIFICATION_EVIDENCE_MISSING_BYTES');
    // Read-only: doctor recreates nothing and removes nothing else.
    expect(existsSync(evidence)).toBe(false);
    expect(existsSync(join(revisionDirOf(wd, r1), 'verification', 'evidence', 'row-count'))).toBe(true);
    expect(existsSync(join(revisionDirOf(wd, r1), 'verification', 'checks', 'row-count.json'))).toBe(true);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// immutable corruption — integrity findings without repair
// ---------------------------------------------------------------------------

describe('doctor — immutable corruption (blockers, never repaired)', () => {
  test('changed published bytes block every scope and doctor leaves all bytes and metadata unchanged', () => {
    const root = tmp();
    const { wd, r1 } = publishedFixture(root);
    const member = join(revisionDirOf(wd, r1), 'members', 'outputs', 'report.csv');
    writeFileSync(member, 'tampered-bytes\n');

    const dagPath = join(wd, DAG_FILE);
    const beforeMtimes = [dagPath, member, join(revisionDirOf(wd, r1), 'manifest.json')]
      .map((p) => statSync(p).mtimeMs);
    const listing = readdirSync(wd).sort();

    for (const scopeArgs of [[], ['--axis', 'main'], ['--axis', 'main', '--result', 'report']]) {
      const r = runDoctor(root, wd, scopeArgs);
      expect(r.code).toBe(1);
      const doc = doctorDoc(r);
      expect(doc.ok).toBe(false);
      expect(doc.blockers).toBe(1);
      expect(doc.findings[0]).toMatchObject({
        code: 'PUBLICATION_CHANGED_BYTES',
        severity: 'blocker',
        scope: 'root',
        target: 'main/report',
        subject: `main/report@${r1}`,
        expected: descriptor('r1-bytes\n'),
        actual: descriptor('tampered-bytes\n'),
        reason: 'a published member changed after registration',
      });
      expect(doc.findings[0].required_action).toContain('doctor never repairs');
    }

    const human = runCli(['doctor', '--workdir', wd], root);
    expect(human.code).toBe(1);
    expect(human.stdout).toContain('[blocker] PUBLICATION_CHANGED_BYTES target=main/report');
    expect(human.stdout).toContain(`expected: ${descriptor('r1-bytes\n')}`);
    expect(human.stdout).toContain(`actual: ${descriptor('tampered-bytes\n')}`);
    expect(human.stdout).toContain('doctor: 1 blocker(s)');

    // Nothing was repaired, rewrote or touched: bytes, metadata values and
    // the directory listing are unchanged, and no lock file appeared.
    const afterMtimes = [dagPath, member, join(revisionDirOf(wd, r1), 'manifest.json')]
      .map((p) => statSync(p).mtimeMs);
    expect(afterMtimes).toEqual(beforeMtimes);
    expect(readdirSync(wd).sort()).toEqual(listing);
    expect(readFileSync(member, 'utf8')).toBe('tampered-bytes\n');
    expect(existsSync(join(wd, 'workdir.lock'))).toBe(false);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// late review — informational until a required-review target exists
// ---------------------------------------------------------------------------

describe('doctor — late review (informational, exit 0)', () => {
  test('a late captured intake after a resolved one reopens its own finding without blocking', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    const liveFile = join(wd, 'reviews', 'main', 'report', 'review-1', 'live', 'outputs', 'report.csv');

    expect(runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root).code).toBe(0);
    writeFileSync(liveFile, 'round one\n');
    expect(runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root).code).toBe(0);
    expect(runCli(['review', 'resolve', 'main/report/review-1/1', '--note', 'absorbed',
      '--workdir', wd, '--json'], root).code).toBe(0);

    // Late feedback: a second intake is captured — it is pending again and
    // doctor surfaces exactly that intake, informationally (exit 0).
    writeFileSync(liveFile, 'late feedback\n');
    expect(runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root).code).toBe(0);

    const rootDoc = doctorDoc(runDoctor(root, wd));
    expect(rootDoc.blockers).toBe(0);
    expect(rootDoc.ok).toBe(true);
    const unresolved = rootDoc.findings.filter((f) => f.code === 'REVIEW_INTAKE_UNRESOLVED');
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toMatchObject({
      severity: 'informational',
      scope: 'root',
      target: 'main/report',
      subject: `reviews/main/report/review-1/intake-2`,
      expected: `intake 2 reconciliation to reach 'resolved'`,
      actual: `state 'pending'`,
    });
    expect(unresolved[0].required_action).toContain('review resolve main/report/review-1/2');

    // The review is bound to the selected revision, so the selected-result
    // scope renders the same finding through the shared model.
    const resultScope = doctorDoc(runDoctor(root, wd, ['--axis', 'main', '--result', 'report']));
    expect(resultScope.scope).toBe('result');
    expect(resultScope.blockers).toBe(0);
    expect(resultScope.findings.map((f) => f.code)).toEqual(['REVIEW_INTAKE_UNRESOLVED']);

    const human = runCli(['doctor', '--workdir', wd], root);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('[informational] REVIEW_INTAKE_UNRESOLVED');
    expect(human.stdout).toContain('doctor: 0 blocker(s)');
  }, 120_000);
});

// ---------------------------------------------------------------------------
// cascaded causes — root-cause links over the dependency path
// ---------------------------------------------------------------------------

describe('doctor — cascaded root causes', () => {
  test('a stale chain links each consumer finding to its upstream cause', () => {
    const root = tmp();
    const { wd, outputs } = cascadeFixture(root);

    // The producer bytes regenerate down the chain: root changed, base's
    // output regenerated, mid's output regenerated. Each consumer's recorded
    // fingerprints go stale, and the doctor links the cascade.
    writeFileSync(join(wd, ...outputs.root.split('/')), 'root-2\n');
    writeFileSync(join(wd, ...outputs.base.split('/')), 'base-2\n');
    writeFileSync(join(wd, ...outputs.mid.split('/')), 'mid-2\n');

    const doc = doctorDoc(runDoctor(root, wd));
    expect(doc.blockers).toBe(3);
    const stale = doc.findings.filter((f) => f.code === 'STEP_INPUT_STALE');
    expect(stale).toHaveLength(3);

    // Base consumes root: stale with no upstream finding — the external change.
    expect(stale[0]).toMatchObject({
      target: 'main/step-01-base',
      subject: 'main/step-00-root:root',
      path: outputs.root,
      expected: descriptor('root-1\n'),
      actual: descriptor('root-2\n'),
    });
    expect(stale[0].root_causes).toBeUndefined();

    // Mid consumes base: stale, linked to base's finding.
    expect(stale[1]).toMatchObject({
      target: 'main/step-02-mid',
      subject: 'main/step-01-base:base',
      path: outputs.base,
      expected: descriptor('base-1\n'),
      actual: descriptor('base-2\n'),
    });
    expect(stale[1].root_causes).toEqual([{
      code: 'STEP_INPUT_STALE',
      target: 'main/step-01-base',
      subject: 'main/step-00-root:root',
      path: outputs.root,
    }]);

    // End consumes mid: stale, linked onward — the cascade is traceable to
    // the earliest visible cause instead of three unrelated stale rows.
    expect(stale[2]).toMatchObject({
      target: 'main/step-03-end',
      subject: 'main/step-02-mid:mid',
      path: outputs.mid,
      expected: descriptor('mid-1\n'),
      actual: descriptor('mid-2\n'),
    });
    expect(stale[2].root_causes).toEqual([{
      code: 'STEP_INPUT_STALE',
      target: 'main/step-02-mid',
      subject: 'main/step-01-base:base',
      path: outputs.base,
    }]);

    // The axis scope renders the same linked findings; the human output shows
    // each finding's root-cause line — the cause's own code/subject/path,
    // traceable to the earliest visible cause through the mid link.
    expect(codes(doctorDoc(runDoctor(root, wd, ['--axis', 'main']))))
      .toEqual(['STEP_INPUT_STALE', 'STEP_INPUT_STALE', 'STEP_INPUT_STALE']);
    const human = runCli(['doctor', '--workdir', wd], root);
    expect(human.stdout).toContain(
      `root causes: STEP_INPUT_STALE@main/step-00-root:root (${outputs.root})`,
    );
    expect(human.stdout).toContain(
      `root causes: STEP_INPUT_STALE@main/step-01-base:base (${outputs.base})`,
    );
    expect(human.stdout).toContain('dependency path: main/step-01-base -> main/step-02-mid');
  }, 60_000);
});

// ---------------------------------------------------------------------------
// independent side axes — scoped exclusion, root visibility
// ---------------------------------------------------------------------------

describe('doctor — independent side axes', () => {
  test('a side axis problem never blocks the main axis scope but stays visible at root', () => {
    const root = tmp();
    const wd = newV4(root, 'side-axes');
    const side = runCli(['axis', 'new', 'side', '--purpose', 'supporting experiments',
      '--workdir', wd, '--json'], root);
    expect(side.code).toBe(0);
    for (const name of ['probe', 'analyze']) {
      expect(runCli(['step', 'new', name, '--axis', 'side', '--workdir', wd, '--json'], root).code).toBe(0);
    }
    const probeOut = 'axis-2-side/step-00-probe/outputs/data.csv';
    mkdirSync(join(wd, 'axis-2-side', 'step-00-probe', 'outputs'), { recursive: true });
    writeFileSync(join(wd, ...probeOut.split('/')), 'probe-1\n');
    expect(runCli(['step', 'io', 'side/step-00-probe', '--output', 'probe',
      '--members', 'outputs/data.csv', '--workdir', wd, '--json'], root).code).toBe(0);
    expect(runCli(['step', 'io', 'side/step-01-analyze', '--use', 'step-00-probe:probe',
      '--workdir', wd, '--json'], root).code).toBe(0);
    expect(runCli(['step', 'io', 'side/step-01-analyze', '--capture', '--workdir', wd, '--json'], root).code).toBe(0);

    // Main scope is clean: the side axis is independent and excluded.
    const mainScope = runDoctor(root, wd, ['--axis', 'main']);
    expect(mainScope.code).toBe(0);
    expect(doctorDoc(mainScope)).toMatchObject({ scope: 'axis', axis: 'main', blockers: 0, findings: [] });

    // The side axis scope reports its own staleness.
    writeFileSync(join(wd, ...probeOut.split('/')), 'probe-2\n');
    const sideScope = runDoctor(root, wd, ['--axis', 'side']);
    expect(sideScope.code).toBe(1);
    expect(doctorDoc(sideScope).findings[0]).toMatchObject({
      code: 'STEP_INPUT_STALE',
      target: 'side/step-01-analyze',
      subject: 'side/step-00-probe:probe',
      dependency_path: ['side/step-00-probe', 'side/step-01-analyze'],
    });

    // Whole-workdir diagnosis keeps the unrelated axis visible (exit 1).
    const rootDoc = doctorDoc(runDoctor(root, wd));
    expect(rootDoc.scope).toBe('root');
    expect(rootDoc.blockers).toBe(1);
    expect(rootDoc.findings[0].target).toBe('side/step-01-analyze');
    // status renders the same findings for the same scopes.
    expect(jsonDoc(runCli(['status', '--axis', 'main', '--workdir', wd, '--json'], root)).findings)
      .toEqual(doctorDoc(runDoctor(root, wd, ['--axis', 'main'])).findings);
    expect(jsonDoc(runCli(['status', '--workdir', wd, '--json'], root)).findings).toEqual(rootDoc.findings);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// one findings model — scoped forms, refusals and corrupt state
// ---------------------------------------------------------------------------

describe('doctor — scoped forms share one structured model', () => {
  test('status and doctor render identical findings for root, axis and result scopes', () => {
    const root = tmp();
    const { wd, r1 } = publishedFixture(root);
    writeFileSync(join(revisionDirOf(wd, r1), 'README.md'), 'tampered readme\n');

    for (const scopeArgs of [[], ['--axis', 'main'], ['--axis', 'main', '--result', 'report']]) {
      const doctor = doctorDoc(runDoctor(root, wd, scopeArgs));
      const status = jsonDoc(runCli(['status', ...scopeArgs, '--workdir', wd, '--json'], root));
      expect(status.findings).toEqual(doctor.findings);
      expect(status.scope).toBe(doctor.scope);
      if (doctor.axis !== undefined) expect(status.axis).toBe(doctor.axis);
      if (doctor.result !== undefined) expect(status.result).toBe(doctor.result);
      // The result scope narrows to the selected result's closure — the same
      // finding here because the corruption belongs to `report`.
      expect(doctor.blockers).toBe(1);
      expect(doctor.findings[0].code).toBe('PUBLICATION_CHANGED_BYTES');
    }
    // Scoped status summarizes only the scoped axis.
    const scopedStatus = jsonDoc(runCli(['status', '--axis', 'main', '--workdir', wd, '--json'], root));
    // CLI stdout is the boundary: the axes ids are read off the parsed document.
    const scopedAxes = scopedStatus.axes as Array<{ id: string }>;
    expect(scopedAxes.map((a) => a.id)).toEqual(['main']);
  }, 60_000);

  test('scope selection refusals are usage errors (exit 2)', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    const cases: Array<[string[], string]> = [
      [['--result', 'report'], '--result requires --axis'],
      [['--axis', 'ghost'], 'no such axis'],
      [['--axis', 'main', '--result', 'ghost'], 'no such result on axis main'],
    ];
    for (const cmd of ['doctor', 'status']) {
      for (const [args, needle] of cases) {
        const r = runCli([cmd, ...args, '--workdir', wd, '--json'], root);
        expect(r.code).toBe(2);
        refused(jsonDoc(r));
        expect(jsonDoc(r).error).toContain(needle);
      }
    }
  }, 60_000);

  test('corrupt or unreadable v4 workflow state exits 4', () => {
    const root = tmp();
    const stateDir = mkdtempSync(join(root, 'state-'));
    const corrupt = join(stateDir, 'corrupt-state');
    mkdirSync(corrupt, { recursive: true });
    writeFileSync(join(corrupt, DAG_FILE), 'version: 4\nworkdir: corrupt\naxes: "not-a-list"\n');
    const corruptDoc = runCli(['doctor', '--workdir', corrupt, '--json'], root);
    expect(corruptDoc.code).toBe(4);
    expect(jsonDoc(corruptDoc)).toMatchObject({ ok: false, committed: false, reason: 'corrupt-state' });
    const corruptStatus = runCli(['status', '--workdir', corrupt, '--json'], root);
    expect(corruptStatus.code).toBe(4);
    expect(jsonDoc(corruptStatus).reason).toBe('corrupt-state');

    const unparseable = join(stateDir, 'unparseable');
    mkdirSync(unparseable, { recursive: true });
    writeFileSync(join(unparseable, DAG_FILE), '{{{{ not yaml\n');
    const unreadable = runCli(['doctor', '--workdir', unparseable, '--json'], root);
    expect(unreadable.code).toBe(4);
    expect(jsonDoc(unreadable).reason).toBe('corrupt-state');

    // A v4 root whose dag parses strict runs clean — exit 0.
    const wd = newV4(root, 'healthy');
    const healthy = runDoctor(root, wd);
    expect(healthy.code).toBe(0);
    expect(doctorDoc(healthy)).toMatchObject({ ok: true, scope: 'root', blockers: 0, findings: [] });
  }, 60_000);
});
