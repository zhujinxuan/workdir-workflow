import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { parse, stringify } from 'yaml';

// Consumer-visible human review tests (ticket 07): `review new/show/intake/
// resolve` against the public CLI + filesystem seam. Every scenario runs the
// public workdir CLI against isolated workdir roots and asserts exit codes,
// the single JSON document, committed root state and filesystem visibility.
//
// Review live copies must be independent ordinary files (never hardlinks),
// intake snapshots immutable and transitively hash-bound, Office/sharing
// locks and mid-capture changes safe non-commits, and reconciliation
// independent per intake (a resolved intake never resolves a later one).

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const DAG_FILE = 'workdir-dag.yaml';

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string, env: Record<string, string> = {}): CliResult {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } });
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

/** Poll until fn() holds, rejecting at the deadline. */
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
  return mkdtempSync(join(tmpdir(), 'workdir-reviews-'));
}

function newV4(root: string, caseName = 'reviews-case'): string {
  const r = runCli(['new', caseName, '--root', root, '--json'], root);
  if (r.code !== 0) throw new Error(`workdir new failed: ${r.stderr}`);
  return JSON.parse(r.stdout).dir as string;
}

const readDag = (wd: string): TestDag => parse(readFileSync(join(wd, DAG_FILE), 'utf8')) as TestDag;
const writeDag = (wd: string, dag: TestDag) => writeFileSync(join(wd, DAG_FILE), stringify(dag));
interface DoctorDoc {
  ok: boolean;
  blockers: number;
  findings: Array<{ code: string; severity: string; path?: string; subject?: string; actual?: string }>;
}
interface ShowDoc {
  ok: boolean;
  axis: string;
  result: string;
  reviews: Array<{ review: number; source_revision: string; path: string; created: string; intakes: Array<{ intake: number; state: string; created: string }> }>;
  review?: TestReviewRec;
  live?: { baseline: string; members: Array<{ path: string; status: string }>; edits: string };
  intake?: TestIntakeRec;
}

const dagBytes = (wd: string) => readFileSync(join(wd, DAG_FILE));
const jsonDoc = (r: CliResult) => JSON.parse(r.stdout) as Record<string, unknown>;
const doctorDoc = (r: CliResult): DoctorDoc => JSON.parse(r.stdout) as DoctorDoc;
const showDoc = (r: CliResult): ShowDoc => JSON.parse(r.stdout) as ShowDoc;
const findingCodes = (doc: DoctorDoc): string[] => doc.findings.map((f) => f.code);
const refused = (doc: Record<string, unknown>) =>
  expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });

const sha = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');

// Typed view of the committed root for assertions and hand-edits — the tests
// know the exact v4 shape; the single named cast keeps yaml's untyped parse
// out of every assertion below.
interface TestByteDesc { path: string; length: number; sha256: string }
interface TestIntakeRec {
  intake: number;
  created: string;
  source_revision: string;
  snapshot: string;
  members: TestByteDesc[];
  working_baseline: TestByteDesc[];
  reconciliation: {
    state: 'pending' | 'in-progress' | 'resolved';
    note?: string;
    dispositions: Array<{ member: string; kind: 'comment' | 'conflict'; note?: string }>;
    references: string[];
    resolved_at?: string;
  };
}
interface TestReviewRec {
  review: number;
  source_revision: string;
  members: TestByteDesc[];
  path: string;
  created: string;
  intakes: TestIntakeRec[];
}
interface TestDag {
  axes: Array<{
    id: string;
    results?: Array<{ name: string; revisions: Array<{ revision: string; path: string }> }>;
    reviews?: Array<{ result: string; reviews: TestReviewRec[] }>;
  }>;
}

const REPORT_A = 'report-a-bytes\n';
const REPORT_B = 'report-b-bytes\n';
const SUMMARY = 'summary bytes\n';
const README = '# consumer README\n\nUse these members.\n';

/** One producer step declaring `report` over two members plus a published
 *  revision of it — the minimum standing setup for every review scenario. */
function publishedFixture(root: string, opts: { reportA?: string } = {}): { wd: string; revision: string; revPath: string } {
  const wd = newV4(root, 'reviews');
  runCli(['step', 'new', 'producer', '--axis', 'main', '--workdir', wd, '--json'], root);
  const stepDir = join(wd, 'axis-1-main', 'step-00-producer');
  mkdirSync(join(stepDir, 'outputs'), { recursive: true });
  writeFileSync(join(stepDir, 'outputs', 'report.csv'), opts.reportA ?? REPORT_A);
  writeFileSync(join(stepDir, 'outputs', 'summary.md'), SUMMARY);
  runCli(['step', 'io', 'main/step-00-producer', '--output', 'report',
    '--members', 'outputs/summary.md;outputs/report.csv', '--workdir', wd, '--json'], root);
  writeFileSync(join(root, 'README-src.md'), README);
  const r = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
    '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
  if (r.code !== 0) throw new Error(`result publish failed: ${r.stderr}`);
  const doc = jsonDoc(r);
  return { wd, revision: doc.revision as string, revPath: doc.path as string };
}

const reviewDir = (wd: string, n = 1) => join(wd, 'reviews', 'main', 'report', `review-${n}`);
const liveFile = (wd: string, member: string, n = 1) => join(reviewDir(wd, n), 'live', ...member.split('/'));
const intakeDir = (wd: string, n: number, review = 1) => join(reviewDir(wd, review), 'intakes', String(n));

/** Full content snapshot of a directory tree: sorted `rel:sha` lines — the
 *  read-only-doctor byte comparison. Missing directory → 'absent'. */
function snapshotDir(dir: string): string {
  if (!existsSync(dir)) return 'absent';
  const lines: string[] = [];
  const visit = (cur: string, prefix: string): void => {
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) visit(join(cur, e.name), rel);
      else lines.push(`${rel}:${sha(readFileSync(join(cur, e.name)))}`);
    }
  };
  visit(dir, '');
  return lines.sort().join('\n');
}

/** The registered review record of the fixture's single result. */
function reviewRecord(wd: string, review = 1): TestReviewRec {
  const dag = readDag(wd);
  const registry = dag.axes[0].reviews?.find((r) => r.result === 'report');
  if (!registry) throw new Error(`no review registry in ${wd}`);
  const rec = registry.reviews.find((r) => r.review === review);
  if (!rec) throw new Error(`no review-${review} registered in ${wd}`);
  return rec;
}

/** Workdir-root-relative path of a published member of the fixture revision. */
function revMemberPath(wd: string, member: string): string {
  const dag = readDag(wd);
  const revPath = dag.axes[0].results?.[0].revisions[0].path;
  if (!revPath) throw new Error(`no registered revision in ${wd}`);
  return [revPath, 'members', member].join('/');
}

// ---------------------------------------------------------------------------
// review new — provenance, independent live copies
// ---------------------------------------------------------------------------

describe('review new — exact provenance and independent live copies', () => {
  test('creates a review instance bound to the exact revision with independent live copies', () => {
    const root = tmp();
    const { wd, revision } = publishedFixture(root);

    const before = readFileSync(join(wd, ...revMemberPath(wd, 'outputs/report.csv').split('/')));
    const r = runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc).toMatchObject({
      ok: true,
      committed: true,
      axis: 'main',
      result: 'report',
      review: 1,
      source_revision: revision,
      path: 'reviews/main/report/review-1',
    });
    expect(typeof doc.operation).toBe('string');

    // Exact member provenance: descriptors carry the published bytes' hashes.
    const members = doc.members as TestByteDesc[];
    expect(members.map((m) => m.path).sort()).toEqual(['outputs/report.csv', 'outputs/summary.md']);
    const report = members.find((m) => m.path === 'outputs/report.csv')!;
    expect(report.sha256).toBe(sha(REPORT_A));
    expect(report.length).toBe(REPORT_A.length);

    // Live copies exist with exact published bytes and are ordinary files.
    expect(readFileSync(liveFile(wd, 'outputs/report.csv'), 'utf8')).toBe(REPORT_A);
    expect(readFileSync(liveFile(wd, 'outputs/summary.md'), 'utf8')).toBe(SUMMARY);
    expect(statSync(liveFile(wd, 'outputs/report.csv')).nlink).toBe(1);

    // Editing the live copy never touches the authoritative revision bytes —
    // hardlinks would change both.
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'reviewer edits freely\n');
    expect(readFileSync(join(wd, ...revMemberPath(wd, 'outputs/report.csv').split('/')))).toEqual(before);

    // The root registry anchors the exact source provenance.
    const rec = reviewRecord(wd);
    expect(rec.source_revision).toBe(revision);
    expect(rec.members.map((m: { path: string }) => m.path).sort())
      .toEqual(['outputs/report.csv', 'outputs/summary.md']);
    expect(rec.intakes).toEqual([]);
  }, 60_000);

  test('a bare selector follows current and an exact @revision pins the source', () => {
    const root = tmp();
    const { wd, revision } = publishedFixture(root);
    // Second publication: r2 becomes current.
    writeFileSync(join(root, 'README-src.md'), '# readme r2\n');
    writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'report.csv'), REPORT_B);
    const p2 = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    expect(p2.code).toBe(0);
    const r2 = jsonDoc(p2).revision as string;
    expect(r2).not.toBe(revision);

    // Bare form follows the explicit current selector.
    const bare = runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    expect(bare.code).toBe(0);
    expect(jsonDoc(bare).source_revision).toBe(r2);

    // Exact form pins the older revision.
    const pinned = runCli(['review', 'new', `main/report@${revision}`, '--workdir', wd, '--json'], root);
    expect(pinned.code).toBe(0);
    expect(jsonDoc(pinned)).toMatchObject({ review: 2, source_revision: revision });
    expect(readFileSync(liveFile(wd, 'outputs/report.csv', 2), 'utf8')).toBe(REPORT_A);
  }, 60_000);

  test('refuses unknown results, unknown revisions, unknown members and damaged source bytes', () => {
    const root = tmp();
    const { wd, revision } = publishedFixture(root);

    const noResult = runCli(['review', 'new', 'main/other', '--workdir', wd, '--json'], root);
    expect(noResult.code).toBe(2);
    refused(jsonDoc(noResult));

    const badRevision = runCli(['review', 'new', 'main/report@r9:sha256:' + 'a'.repeat(64), '--workdir', wd, '--json'], root);
    expect(badRevision.code).toBe(2);
    refused(jsonDoc(badRevision));

    const badMember = runCli(['review', 'new', 'main/report', '--members', 'outputs/phantom.csv', '--workdir', wd, '--json'], root);
    expect(badMember.code).toBe(2);
    refused(jsonDoc(badMember));

    // A subset selects only the named members.
    const subset = runCli(['review', 'new', 'main/report', '--members', 'outputs/summary.md', '--workdir', wd, '--json'], root);
    expect(subset.code).toBe(0);
    expect((jsonDoc(subset).members as TestByteDesc[]).map((m) => m.path)).toEqual(['outputs/summary.md']);
    expect(existsSync(liveFile(wd, 'outputs/summary.md'))).toBe(true);
    expect(existsSync(liveFile(wd, 'outputs/report.csv'))).toBe(false);

    // Damaged revision bytes refuse the review — provenance stays exact.
    writeFileSync(join(wd, ...revMemberPath(wd, 'outputs/report.csv').split('/')), 'tampered\n');
    const damaged = runCli(['review', 'new', `main/report@${revision}`, '--workdir', wd, '--json'], root);
    expect(damaged.code).toBe(2);
    refused(jsonDoc(damaged));
    expect(existsSync(join(wd, 'reviews', 'main', 'report', 'review-2'))).toBe(false);
  }, 60_000);

  test('multiple reviews share one source revision with independent live copies', () => {
    const root = tmp();
    const { wd, revision } = publishedFixture(root);
    const r1 = runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    const r2 = runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    expect(r1.code).toBe(0);
    expect(r2.code).toBe(0);
    expect(jsonDoc(r2)).toMatchObject({ review: 2, source_revision: revision });

    writeFileSync(liveFile(wd, 'outputs/summary.md', 1), 'reviewer one notes\n');
    expect(readFileSync(liveFile(wd, 'outputs/summary.md', 2), 'utf8')).toBe(SUMMARY);
    const rec1 = reviewRecord(wd, 1);
    const rec2 = reviewRecord(wd, 2);
    expect(rec1.source_revision).toBe(rec2.source_revision);
    expect(rec1.path).toBe('reviews/main/report/review-1');
    expect(rec2.path).toBe('reviews/main/report/review-2');
  }, 60_000);

  test('review numbering is monotonic without reuse — orphan paths are skipped, not overwritten', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    // Simulate an interrupted creation: an unregistered review-2 directory.
    mkdirSync(join(reviewDir(wd, 2), 'live'), { recursive: true });

    const r = runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    expect(jsonDoc(r).review).toBe(3);
    expect(existsSync(join(reviewDir(wd, 2)))).toBe(true); // orphan kept, never overwritten

    const d = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(d.code).toBe(0); // informational only
    const doc = doctorDoc(d);
    const finding = doc.findings.find((f) => f.code === 'REVIEW_UNREGISTERED_DIRECTORY');
    expect(finding).toBeDefined();
    expect(finding).toMatchObject({ severity: 'informational', path: 'reviews/main/report/review-2' });
  }, 60_000);
});

// ---------------------------------------------------------------------------
// review intake — explicit capture of saved feedback
// ---------------------------------------------------------------------------

describe('review intake — immutable numbered snapshots with transitive hash binding', () => {
  test('captures saved live bytes into intake 1 without touching live bytes', () => {
    const root = tmp();
    const { wd, revision } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'feedback round one\n');

    const liveBefore = snapshotDir(join(reviewDir(wd), 'live'));
    const r = runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc).toMatchObject({
      ok: true,
      committed: true,
      review: 1,
      intake: 1,
      source_revision: revision,
      snapshot: 'intakes/1',
      state: 'pending',
    });
    expect(typeof doc.operation).toBe('string');

    // Live bytes unchanged by the capture.
    expect(snapshotDir(join(reviewDir(wd), 'live'))).toBe(liveBefore);

    // The intake record transitively binds the snapshot bytes: every member
    // descriptor matches the file the CLI actually installed.
    const rec = reviewRecord(wd).intakes[0];
    expect(rec.source_revision).toBe(revision);
    expect(rec.snapshot).toBe('intakes/1');
    expect(rec.reconciliation.state).toBe('pending');
    expect(rec.working_baseline).toEqual(rec.members);
    for (const m of rec.members) {
      const bytes = readFileSync(join(intakeDir(wd, 1), ...m.path.split('/')));
      expect(sha(bytes)).toBe(m.sha256);
      expect(bytes.length).toBe(m.length);
    }
    expect(rec.members.find((m: { path: string }) => m.path === 'outputs/report.csv').sha256)
      .toBe(sha('feedback round one\n'));
    expect(rec.members.find((m: { path: string }) => m.path === 'outputs/summary.md').sha256)
      .toBe(sha(SUMMARY));
  }, 60_000);

  test('repeated intakes allocate successive immutable snapshots without rewriting history', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'round one\n');
    expect(runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root).code).toBe(0);

    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'round two\n');
    const r2 = runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);
    expect(r2.code).toBe(0);
    expect(jsonDoc(r2)).toMatchObject({ intake: 2, snapshot: 'intakes/2' });

    // Snapshot 1 kept its original bytes; snapshot 2 holds round two.
    expect(readFileSync(join(intakeDir(wd, 1), 'outputs', 'report.csv'), 'utf8')).toBe('round one\n');
    expect(readFileSync(join(intakeDir(wd, 2), 'outputs', 'report.csv'), 'utf8')).toBe('round two\n');
    expect(reviewRecord(wd).intakes.map((i: { intake: number }) => i.intake)).toEqual([1, 2]);
  }, 60_000);

  test('intake numbering skips existing orphan snapshot paths — never reuses a number', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    // An unregistered orphan snapshot from an interrupted intake.
    mkdirSync(join(intakeDir(wd, 1), 'outputs'), { recursive: true });

    const r = runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    expect(jsonDoc(r).intake).toBe(2);
    expect(existsSync(join(intakeDir(wd, 1)))).toBe(true);

    const d = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(findingCodes(doctorDoc(d))).toContain('REVIEW_UNREGISTERED_DIRECTORY');
  }, 60_000);

  test('a missing live member refuses the intake without creating a snapshot', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    rmSync(liveFile(wd, 'outputs/report.csv'));

    const r = runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(2);
    refused(jsonDoc(r));
    expect(existsSync(join(reviewDir(wd), 'intakes'))).toBe(false);
    expect(reviewRecord(wd).intakes).toEqual([]);
  }, 60_000);

  test('a sharing lock aborts the intake as a non-commit — no snapshot, untouched live bytes', async () => {
    // Windows-only by design: FileShare.None is the Office/sharing-lock model.
    if (process.platform !== 'win32') return;
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'saved feedback\n');

    const liveBefore = snapshotDir(join(reviewDir(wd), 'live'));
    const marker = join(root, 'lock-marker.txt');
    const lockedAbs = liveFile(wd, 'outputs/report.csv');
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$fs=[System.IO.File]::Open('${lockedAbs.replace(/'/g, "''")}','Open','Read','None');`
      + `Set-Content -LiteralPath '${marker.replace(/'/g, "''")}' -Value 'locked';`
      + 'Start-Sleep -Seconds 6; $fs.Close()'], { cwd: root, stdio: 'ignore' });
    const closed = Promise.withResolvers<void>();
    ps.on('exit', () => closed.resolve());

    try {
      // Wait for the marker before running the intake: the file is then held
      // with FileShare.None (the Office/sharing-lock model).
      await waitUntil(() => existsSync(marker), 20_000);
      const r = runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);
      expect(r.code).toBe(3);
      const doc = jsonDoc(r);
      expect(doc).toMatchObject({ ok: false, committed: false, reason: 'capture-aborted' });
      expect(existsSync(join(reviewDir(wd), 'intakes'))).toBe(false);
      expect(reviewRecord(wd).intakes).toEqual([]);
      // Release the holder before asserting live bytes — the test itself
      // must not read through the sharing lock it created.
      await closed.promise;
      expect(snapshotDir(join(reviewDir(wd), 'live'))).toBe(liveBefore);
    } finally {
      await closed.promise;
    }
  }, 60_000);

  test('a mid-capture live change aborts the intake — no usable snapshot, live bytes kept', async () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'still saving\n');

    // Widen the capture window (test instrumentation), then change a live
    // member the moment staging appears — between the pre-hash and the
    // post-capture verification.
    const kid = spawnCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root,
      { WORKDIR_INTAKE_RACE_MS: '3000' });
    const stagingDir = join(reviewDir(wd), 'intakes');
    await waitUntil(() => existsSync(stagingDir) && readdirSync(stagingDir).some((n) => n.startsWith('.staging-')));
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'final saved bytes\n');

    const r = await settle(kid);
    expect(r.code).toBe(3);
    expect(jsonDoc(r)).toMatchObject({ ok: false, committed: false, reason: 'capture-aborted' });
    // No usable snapshot: only the aborted staging existed and it is gone.
    expect(existsSync(stagingDir)).toBe(false);
    expect(reviewRecord(wd).intakes).toEqual([]);
    // The live edit survives — the CLI never rewrote it.
    expect(readFileSync(liveFile(wd, 'outputs/report.csv'), 'utf8')).toBe('final saved bytes\n');
  }, 60_000);

  test('concurrent intakes serialize under the lock and allocate unique snapshot numbers', async () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);

    const results = await Promise.all([
      settle(spawnCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root)),
      settle(spawnCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root)),
    ]);
    expect(results.map((r) => r.code)).toEqual([0, 0]);
    const numbers = results.map((r) => jsonDoc(r).intake as number).sort();
    expect(numbers).toEqual([1, 2]);
    expect(reviewRecord(wd).intakes.map((i: { intake: number }) => i.intake)).toEqual([1, 2]);
    for (const n of numbers) {
      const rec = reviewRecord(wd).intakes.find((i: { intake: number }) => i.intake === n);
      for (const m of rec.members) {
        const bytes = readFileSync(join(intakeDir(wd, n), ...m.path.split('/')));
        expect(sha(bytes)).toBe(m.sha256);
      }
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// review resolve — explicit reconciliation dispositions
// ---------------------------------------------------------------------------

describe('review resolve — independent reconciliation state', () => {
  test('records comment/conflict dispositions, references and a terminal resolution', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);

    const r = runCli(['review', 'resolve', 'main/report/review-1/1',
      '--comment', 'outputs/summary.md=wording is fine',
      '--conflict', 'outputs/report.csv=numbers disagree with step data',
      '--note', 'absorbed round one',
      '--reference', 'axis-1-main/step-01-rework',
      '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc).toMatchObject({ ok: true, committed: true, review: 1, intake: 1, state: 'resolved' });

    const rec = reviewRecord(wd).intakes[0].reconciliation;
    expect(rec.state).toBe('resolved');
    expect(rec.resolved_at).toBeDefined();
    expect(rec.note).toBe('absorbed round one');
    expect(rec.references).toEqual(['axis-1-main/step-01-rework']);
    expect(rec.dispositions).toEqual([
      { member: 'outputs/summary.md', kind: 'comment', note: 'wording is fine' },
      { member: 'outputs/report.csv', kind: 'conflict', note: 'numbers disagree with step data' },
    ]);

    // Resolution is terminal.
    const again = runCli(['review', 'resolve', 'main/report/review-1/1', '--workdir', wd, '--json'], root);
    expect(again.code).toBe(2);
    refused(jsonDoc(again));
  }, 60_000);

  test('--state in-progress records ongoing reconciliation without resolving', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);

    const r = runCli(['review', 'resolve', 'main/report/review-1/1', '--state', 'in-progress',
      '--comment', 'outputs/report.csv', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    expect(jsonDoc(r).state).toBe('in-progress');
    let rec = reviewRecord(wd).intakes[0].reconciliation;
    expect(rec.state).toBe('in-progress');
    expect(rec.resolved_at).toBeUndefined();
    expect(rec.dispositions).toEqual([{ member: 'outputs/report.csv', kind: 'comment' }]);

    // Dispositions accumulate explicitly; a duplicate kind is refused.
    const dup = runCli(['review', 'resolve', 'main/report/review-1/1', '--comment', 'outputs/report.csv', '--workdir', wd, '--json'], root);
    expect(dup.code).toBe(2);
    refused(jsonDoc(dup));

    const final = runCli(['review', 'resolve', 'main/report/review-1/1', '--note', 'done', '--workdir', wd, '--json'], root);
    expect(final.code).toBe(0);
    rec = reviewRecord(wd).intakes[0].reconciliation;
    expect(rec.state).toBe('resolved');
    expect(rec.note).toBe('done');

    const badState = runCli(['review', 'resolve', 'main/report/review-1/1', '--state', 'pending', '--workdir', wd, '--json'], root);
    expect(badState.code).toBe(2);
  }, 60_000);

  test('dispositions must bind snapshot members and unknown selectors refuse', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);

    const unknownMember = runCli(['review', 'resolve', 'main/report/review-1/1', '--comment', 'phantom.csv=x', '--workdir', wd, '--json'], root);
    expect(unknownMember.code).toBe(2);
    refused(jsonDoc(unknownMember));
    expect(reviewRecord(wd).intakes[0].reconciliation.state).toBe('pending');

    const noIntake = runCli(['review', 'resolve', 'main/report/review-1/9', '--workdir', wd, '--json'], root);
    expect(noIntake.code).toBe(2);
    const noReview = runCli(['review', 'resolve', 'main/report/review-9/1', '--workdir', wd, '--json'], root);
    expect(noReview.code).toBe(2);
    const bare = runCli(['review', 'resolve', 'main/report/review-1', '--workdir', wd, '--json'], root);
    expect(bare.code).toBe(2);
  }, 60_000);

  test('resolving one intake never resolves a later intake — late intake stays pending', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'round one\n');
    runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'late feedback\n');
    runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);

    expect(runCli(['review', 'resolve', 'main/report/review-1/1', '--note', 'round one absorbed', '--workdir', wd, '--json'], root).code).toBe(0);

    const states = reviewRecord(wd).intakes.map((i) => i.reconciliation.state);
    expect(states).toEqual(['resolved', 'pending']);

    const show = runCli(['review', 'show', 'main/report', '--workdir', wd, '--json'], root);
    expect(show.code).toBe(0);
    expect(showDoc(show).reviews[0].intakes.map((i) => i.state)).toEqual(['resolved', 'pending']);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// review show — registry, review detail, intake detail
// ---------------------------------------------------------------------------

describe('review show — registry, live status and intake detail', () => {
  test('reports the registry, derived live status and one intake record', () => {
    const root = tmp();
    const { wd, revision } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'uncaptured edits\n');
    runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);

    const reg = showDoc(runCli(['review', 'show', 'main/report', '--workdir', wd, '--json'], root));
    expect(reg).toMatchObject({ ok: true, axis: 'main', result: 'report' });
    expect(reg.reviews[0]).toMatchObject({ review: 1, source_revision: revision, path: 'reviews/main/report/review-1' });
    expect(reg.reviews[0].intakes.map((i) => ({ intake: i.intake, state: i.state })))
      .toEqual([{ intake: 1, state: 'pending' }]);

    const detail = showDoc(runCli(['review', 'show', 'main/report/review-1', '--workdir', wd, '--json'], root));
    expect(detail.review?.source_revision).toBe(revision);
    // After intake 1 the baseline is the captured snapshot; the post-intake
    // live bytes are unchanged against it.
    expect(detail.live).toMatchObject({ baseline: 'intake-1', edits: 'none' });

    // Uncaptured live edits are visible and informational — never blockers.
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'more editing\n');
    const drifted = showDoc(runCli(['review', 'show', 'main/report/review-1', '--workdir', wd, '--json'], root));
    expect(drifted.live?.edits).toBe('uncaptured');
    expect(drifted.live?.members.find((m) => m.path === 'outputs/report.csv')?.status).toBe('changed');
    const doc = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(doc.code).toBe(0);

    const intake = showDoc(runCli(['review', 'show', 'main/report/review-1/1', '--workdir', wd, '--json'], root));
    expect(intake.intake).toMatchObject({ intake: 1, snapshot: 'intakes/1', source_revision: revision });
    expect(intake.intake?.reconciliation.state).toBe('pending');

    const missing = runCli(['review', 'show', 'main/report/review-9', '--workdir', wd, '--json'], root);
    expect(missing.code).toBe(2);
    refused(jsonDoc(missing));
  }, 60_000);
});

// ---------------------------------------------------------------------------
// doctor — expected live/reconciliation changes vs intake/provenance corruption
// ---------------------------------------------------------------------------

describe('doctor — distinguishes expected drift from corruption and never repairs', () => {
  test('live drift stays informational while snapshot corruption blocks', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);
    expect(runCli(['doctor', '--workdir', wd, '--json'], root).code).toBe(0);

    // Expected live edit → informational, exit 0.
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'edited after intake\n');
    let d = doctorDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(d.blockers).toBe(0);
    expect(d.findings.filter((f) => f.code === 'REVIEW_LIVE_DRIFT').length).toBeGreaterThan(0);

    // Immutable snapshot byte change → integrity blocker, exit 1.
    writeFileSync(join(intakeDir(wd, 1), 'outputs', 'report.csv'), 'tampered snapshot\n');
    d = doctorDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(d.blockers).toBe(1);
    expect(d.findings.filter((f) => f.code === 'REVIEW_INTAKE_CHANGED_BYTES'))
      .toEqual([expect.objectContaining({ code: 'REVIEW_INTAKE_CHANGED_BYTES', severity: 'blocker' })]);
    expect(runCli(['doctor', '--workdir', wd], root).code).toBe(1);

    // Missing snapshot member → integrity blocker.
    rmSync(join(intakeDir(wd, 1), 'outputs', 'summary.md'));
    d = doctorDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(findingCodes(d)).toContain('REVIEW_INTAKE_MISSING_BYTES');
  }, 60_000);

  test('unexpected snapshot bytes and missing instance directories are blockers', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);

    writeFileSync(join(intakeDir(wd, 1), 'stowaway.txt'), 'unexpected\n');
    let d = doctorDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(d.findings).toEqual([
      expect.objectContaining({ code: 'REVIEW_INTAKE_UNEXPECTED_BYTES', severity: 'blocker' }),
      expect.objectContaining({ code: 'REVIEW_INTAKE_UNRESOLVED', severity: 'informational' }),
    ]);
    rmSync(join(intakeDir(wd, 1), 'stowaway.txt'));

    rmSync(reviewDir(wd), { recursive: true });
    d = doctorDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(d.findings).toEqual([expect.objectContaining({ code: 'REVIEW_MISSING_BYTES', severity: 'blocker' })]);
  }, 60_000);

  test('provenance corruption is a blocker: source revision, member binding, dispositions', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);

    // Source revision no longer registered.
    let dag = readDag(wd);
    dag.axes[0].reviews![0].reviews[0].source_revision = 'r9:sha256:' + 'a'.repeat(64);
    writeDag(wd, dag);
    let d = jsonDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(d.findings).toEqual([
      expect.objectContaining({ code: 'REVIEW_SOURCE_REVISION_MISSING', severity: 'blocker' }),
      expect.objectContaining({ code: 'REVIEW_INTAKE_UNRESOLVED', severity: 'informational' }),
    ]);

    // Member the source revision never published.
    dag = readDag(wd);
    const rec = dag.axes[0].reviews![0].reviews[0];
    rec.source_revision = dag.axes[0].results![0].revisions[0].revision;
    rec.members.push({ path: 'phantom.csv', length: 3, sha256: 'b'.repeat(64) });
    writeDag(wd, dag);
    d = jsonDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(d.findings).toEqual([
      expect.objectContaining({ code: 'REVIEW_MEMBER_NOT_IN_SOURCE', severity: 'blocker' }),
      expect.objectContaining({ code: 'REVIEW_INTAKE_UNRESOLVED', severity: 'informational' }),
    ]);

    // Disposition bound to an unknown snapshot member.
    dag = readDag(wd);
    const rec2 = dag.axes[0].reviews![0].reviews[0];
    rec2.members = rec2.members.slice(0, 2);
    rec2.intakes[0].reconciliation.dispositions.push({ member: 'phantom.csv', kind: 'comment' });
    writeDag(wd, dag);
    d = jsonDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(d.findings).toEqual([
      expect.objectContaining({ code: 'REVIEW_DISPOSITION_UNKNOWN_MEMBER', severity: 'blocker' }),
      expect.objectContaining({ code: 'REVIEW_INTAKE_UNRESOLVED', severity: 'informational' }),
    ]);
  }, 60_000);

  test('doctor is read-only: bytes and metadata are identical before and after', () => {
    const root = tmp();
    const { wd } = publishedFixture(root);
    runCli(['review', 'new', 'main/report', '--workdir', wd, '--json'], root);
    runCli(['review', 'intake', 'main/report/review-1', '--workdir', wd, '--json'], root);
    writeFileSync(liveFile(wd, 'outputs/report.csv'), 'live drift\n');

    const dagBefore = dagBytes(wd).toString();
    const treeBefore = snapshotDir(reviewDir(wd));
    const res = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(res.code).toBe(0);
    expect(dagBytes(wd).toString()).toBe(dagBefore);
    expect(snapshotDir(reviewDir(wd))).toBe(treeBefore);
  }, 60_000);
});
