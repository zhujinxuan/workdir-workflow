import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse, stringify } from 'yaml';

// Consumer-visible v4 result publication tests (ticket 05): `result
// publish/show/select/supersede` against the public CLI + filesystem seam.
// Every scenario runs the public workdir CLI against isolated workdir roots
// and asserts exit codes, the single JSON document, committed root state and
// filesystem visibility. Revision identity is checked against an independent
// RFC 8785 canonicalizer implemented in this file — never against the
// implementation's own serializer.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const DAG_FILE = 'workdir-dag.yaml';

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string): CliResult {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-results-'));
}

function newV4(root: string, caseName = 'results-case'): string {
  const r = runCli(['new', caseName, '--root', root, '--json'], root);
  if (r.code !== 0) throw new Error(`workdir new failed: ${r.stderr}`);
  return JSON.parse(r.stdout).dir as string;
}

const readDag = (wd: string) => parse(readFileSync(join(wd, DAG_FILE), 'utf8')) as Record<string, unknown>;
const dagBytes = (wd: string) => readFileSync(join(wd, DAG_FILE));
const writeDag = (wd: string, dag: unknown) => writeFileSync(join(wd, DAG_FILE), stringify(dag));
const jsonDoc = (r: CliResult) => JSON.parse(r.stdout) as Record<string, unknown>;
const refused = (doc: Record<string, unknown>) =>
  expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });

const sha = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');

/**
 * Independent RFC 8785 canonicalization written from the spec (JCS): sorted
 * keys, no whitespace, ECMAScript string/number serialization. Deliberately
 * not imported from the implementation — it is the test's source of truth.
 */
function canon(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  switch (typeof value) {
    case 'object': {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(record[k])}`).join(',')}}`;
    }
    case 'number':
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    default:
      throw new TypeError(`not JSON: ${String(value)}`);
  }
}

const REPORT_A = 'report-a-bytes\n';
const REPORT_B = 'report-b-bytes\n';
const SUMMARY = 'summary bytes\n';
const README = '# consumer README\n\nUse these members.\n';
const CONTRACT = '{"checks":["row-count"]}\n';

/** One producer step declaring `report` over two members (summary declared
 *  first, so canonical manifest ordering is observable), plus a second
 *  member-free step for producer-identity comparisons. */
function producerFixture(root: string, opts: { reportA?: string } = {}): string {
  const wd = newV4(root, 'results');
  runCli(['step', 'new', 'producer', '--axis', 'main', '--workdir', wd, '--json'], root);
  runCli(['step', 'new', 'plain', '--axis', 'main', '--workdir', wd, '--json'], root);
  const stepDir = join(wd, 'axis-1-main', 'step-00-producer');
  mkdirSync(join(stepDir, 'outputs'), { recursive: true });
  writeFileSync(join(stepDir, 'outputs', 'report.csv'), opts.reportA ?? REPORT_A);
  writeFileSync(join(stepDir, 'outputs', 'summary.md'), SUMMARY);
  runCli(['step', 'io', 'main/step-00-producer', '--output', 'report',
    '--members', 'outputs/summary.md;outputs/report.csv', '--workdir', wd, '--json'], root);
  return wd;
}

function publish(root: string, wd: string, extra: string[] = []): CliResult {
  writeFileSync(join(root, 'README-src.md'), README);
  return runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
    '--readme', 'README-src.md', ...extra, '--workdir', wd, '--json'], root);
}

const revisionsDir = (wd: string, result = 'report') =>
  join(wd, 'publications', 'main', result, 'revisions');

/** Full content snapshot of a directory tree: sorted `rel:sha` lines — the
 *  read-only-doctor byte comparison. */
function snapshotDir(dir: string): string {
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

// ---------------------------------------------------------------------------
// Canonical identity and the settled self-contained layout
// ---------------------------------------------------------------------------

describe('result publish — canonical identity and settled layout', () => {
  test('publishes a complete manual revision and binds identity to the canonical manifest', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'contract.json'), CONTRACT);

    const r = publish(root, wd, ['--contracts', join(root, 'contract.json'), '--note', 'assembled by hand']);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc.ok).toBe(true);
    expect(doc.committed).toBe(true);
    expect(typeof doc.operation).toBe('string');

    // Independent identity check: build the expected manifest from known
    // bytes, canonicalize it here, and require the exact id to follow.
    const expectedManifest = {
      consumed: [],
      contracts: [{ path: 'contract.json', length: Buffer.byteLength(CONTRACT), sha256: sha(CONTRACT) }],
      inputs: [],
      members: [
        { path: 'outputs/report.csv', length: Buffer.byteLength(REPORT_A), sha256: sha(REPORT_A) },
        { path: 'outputs/summary.md', length: Buffer.byteLength(SUMMARY), sha256: sha(SUMMARY) },
      ],
      method: { kind: 'manual', note: 'assembled by hand' },
      readme: { path: 'README.md', length: Buffer.byteLength(README), sha256: sha(README) },
      version: 1,
    };
    const expectedBytes = Buffer.from(canon(expectedManifest), 'utf8');
    const expectedHash = sha(expectedBytes);
    const expectedRevision = `r1:sha256:${expectedHash}`;
    expect(doc.revision).toBe(expectedRevision);
    expect(doc.manifest_sha256).toBe(expectedHash);
    expect(doc.current_revision).toBe(expectedRevision);

    // Colon-safe directory token; settled self-contained layout on disk.
    expect(doc.path).toBe(`publications/main/report/revisions/r1-sha256-${expectedHash}`);
    expect(String(doc.path).includes(':')).toBe(false);
    const revDir = join(wd, String(doc.path));
    expect(readdirSync(revDir).sort()).toEqual(['README.md', 'contracts', 'manifest.json', 'members']);
    expect(readdirSync(join(revDir, 'members', 'outputs')).sort()).toEqual(['report.csv', 'summary.md']);
    expect(readFileSync(join(revDir, 'members', 'outputs', 'report.csv'), 'utf8')).toBe(REPORT_A);
    expect(readFileSync(join(revDir, 'README.md'), 'utf8')).toBe(README);
    expect(readFileSync(join(revDir, 'contracts', 'contract.json'), 'utf8')).toBe(CONTRACT);

    // The manifest bytes on disk are exactly the canonical preimage.
    const manifestOnDisk = readFileSync(join(revDir, 'manifest.json'));
    expect(manifestOnDisk.equals(expectedBytes)).toBe(true);
    const manifest = JSON.parse(manifestOnDisk.toString('utf8')) as Record<string, unknown>;
    expect(manifest.method).toEqual({ kind: 'manual', note: 'assembled by hand' });

    // Producer axis/step is registered but never entered the preimage: the
    // registry record carries it while the manifest does not.
    expect(Object.keys(manifest).sort())
      .toEqual(['consumed', 'contracts', 'inputs', 'members', 'method', 'readme', 'version']);
    const dag = readDag(wd) as { axes: Array<{ results?: Array<Record<string, unknown>> }> };
    const registry = dag.axes[0].results![0] as {
      name: string;
      current_revision: string;
      revisions: Array<Record<string, unknown>>;
    };
    expect(registry.name).toBe('report');
    expect(registry.current_revision).toBe(expectedRevision);
    expect(registry.revisions).toHaveLength(1);
    expect(registry.revisions[0]).toMatchObject({
      revision: expectedRevision,
      produced_by: { axis: 'main', step: 'step-00-producer' },
      path: String(doc.path),
      manifest_sha256: expectedHash,
    });
    expect(typeof registry.revisions[0].created).toBe('string');

    const human = runCli(['result', 'show', 'main/report', '--workdir', wd], root);
    expect(human.stdout).toContain('result: main/report');
    expect(human.stdout).toContain(`current: ${expectedRevision}`);
    expect(runCli(['result', 'show', 'main/report', '--workdir', wd, '--json'], root).code).toBe(0);
  });

  test('producer identity stays outside the hash preimage — same bytes from another producer hash identically', () => {
    const root = tmp();
    const wd = producerFixture(root);
    const r1 = publish(root, wd);
    expect(r1.code).toBe(0);

    // Same member/readme bytes published from step-01-plain under another
    // result name: identical manifest (no producer fields, no consumed input)
    // means an identical hash — produced_by lives only in the registry.
    const plainDir = join(wd, 'axis-1-main', 'step-01-plain');
    mkdirSync(join(plainDir, 'outputs'), { recursive: true });
    writeFileSync(join(plainDir, 'outputs', 'report.csv'), REPORT_A);
    writeFileSync(join(plainDir, 'outputs', 'summary.md'), SUMMARY);
    runCli(['step', 'io', 'main/step-01-plain', '--output', 'report',
      '--members', 'outputs/summary.md;outputs/report.csv', '--workdir', wd, '--json'], root);
    writeFileSync(join(root, 'README-src.md'), README);
    const r2 = runCli(['result', 'publish', '--step', 'main/step-01-plain', '--output', 'report',
      '--as', 'plain', '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    expect(r2.code).toBe(0);
    const d1 = jsonDoc(r1);
    const d2 = jsonDoc(r2);
    expect(d2.manifest_sha256).toBe(d1.manifest_sha256);
    const dag = readDag(wd) as { axes: Array<{ results?: Array<{ name: string; revisions: Array<{ produced_by: { step: string }; manifest_sha256: string }> }> }> };
    const results = dag.axes[0].results!;
    expect(results.map((x) => x.name).sort()).toEqual(['plain', 'report']);
    expect(results.find((x) => x.name === 'report')!.revisions[0].produced_by.step).toBe('step-00-producer');
    expect(results.find((x) => x.name === 'plain')!.revisions[0].produced_by.step).toBe('step-01-plain');
    expect(results.find((x) => x.name === 'plain')!.revisions[0].manifest_sha256).toBe(d1.manifest_sha256);
  });

  test('binds recorded consumed fingerprints and refuses publication before capture', () => {
    const root = tmp();
    const wd = newV4(root, 'results');
    runCli(['step', 'new', 'upstream', '--axis', 'main', '--workdir', wd, '--json'], root);
    runCli(['step', 'new', 'producer', '--axis', 'main', '--workdir', wd, '--json'], root);
    const upstream = join(wd, 'axis-1-main', 'step-00-upstream');
    const producer = join(wd, 'axis-1-main', 'step-01-producer');
    mkdirSync(join(upstream, 'outputs'), { recursive: true });
    mkdirSync(join(producer, 'outputs'), { recursive: true });
    writeFileSync(join(upstream, 'outputs', 'interim.csv'), 'interim-bytes\n');
    writeFileSync(join(producer, 'outputs', 'report.csv'), REPORT_A);
    runCli(['step', 'io', 'main/step-00-upstream', '--output', 'interim',
      '--members', 'outputs/interim.csv', '--workdir', wd, '--json'], root);
    runCli(['step', 'io', 'main/step-01-producer', '--output', 'report',
      '--members', 'outputs/report.csv', '--use', 'step-00-upstream:interim', '--workdir', wd, '--json'], root);
    writeFileSync(join(root, 'README-src.md'), README);

    // Uncaptured typed input: unknown evidence — publication refuses with the
    // capture action and creates nothing.
    const refusedR = runCli(['result', 'publish', '--step', 'main/step-01-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    expect(refusedR.code).toBe(2);
    refused(jsonDoc(refusedR));
    expect(jsonDoc(refusedR).error).toContain('--capture');
    expect(existsSync(join(wd, 'publications'))).toBe(false);

    const cap = runCli(['step', 'io', 'main/step-01-producer', '--capture', '--workdir', wd, '--json'], root);
    expect(cap.code).toBe(0);
    const r = runCli(['result', 'publish', '--step', 'main/step-01-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    const manifestAbs = join(wd, String(doc.path), 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestAbs, 'utf8')) as {
      consumed: Array<{ path: string; length: number; sha256: string }>;
    };
    expect(manifest.consumed).toEqual([{
      path: 'axis-1-main/step-00-upstream/outputs/interim.csv',
      length: Buffer.byteLength('interim-bytes\n'),
      sha256: sha('interim-bytes\n'),
    }]);

    // Recorded fingerprints are part of the preimage: re-capturing after the
    // upstream bytes change changes the next revision's hash even though the
    // published member bytes are identical.
    writeFileSync(join(upstream, 'outputs', 'interim.csv'), 'interim-bytes-v2\n');
    runCli(['step', 'io', 'main/step-01-producer', '--capture', '--workdir', wd, '--json'], root);
    const r2 = runCli(['result', 'publish', '--step', 'main/step-01-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    expect(r2.code).toBe(0);
    expect(jsonDoc(r2).manifest_sha256).not.toBe(doc.manifest_sha256);
  });
});

// ---------------------------------------------------------------------------
// Member selection, README and contract binding
// ---------------------------------------------------------------------------

describe('result publish — member selection and binding refusals', () => {
  test('publishes an explicit subset of the declared members only', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    const r = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--members', 'outputs/report.csv', '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(existsSync(join(wd, String(doc.path), 'members', 'outputs', 'report.csv'))).toBe(true);
    expect(existsSync(join(wd, String(doc.path), 'members', 'outputs', 'summary.md'))).toBe(false);
    const manifest = JSON.parse(readFileSync(join(wd, String(doc.path), 'manifest.json'), 'utf8')) as {
      members: Array<{ path: string }>;
    };
    expect(manifest.members.map((m) => m.path)).toEqual(['outputs/report.csv']);
  });

  test('refuses undeclared members, missing member bytes and duplicate contract names without staging', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    const x = join(root, 'x.json');
    writeFileSync(x, '{}\n');

    const undeclared = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--members', 'outputs/secret.txt', '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    expect(undeclared.code).toBe(2);
    refused(jsonDoc(undeclared));
    expect(jsonDoc(undeclared).error).toContain('not declared');

    rmSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'report.csv'));
    const missing = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    expect(missing.code).toBe(2);
    expect(jsonDoc(missing).error).toContain('missing on disk');
    writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'report.csv'), REPORT_A);

    // Both contract files exist; the collision is on the basename under contracts/.
    mkdirSync(join(root, 'dup'), { recursive: true });
    writeFileSync(join(root, 'dup', 'x.json'), '{}\n');
    const dupContracts = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--contracts', `${x};${join(root, 'dup', 'x.json')}`,
      '--workdir', wd, '--json'], root);
    expect(dupContracts.code).toBe(2);
    expect(jsonDoc(dupContracts).error).toContain('contract file name');

    const badName = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--as', 'Not_A_Slug', '--workdir', wd, '--json'], root);
    expect(badName.code).toBe(2);
    expect(jsonDoc(badName).error).toContain('invalid result name');

    // Nothing was staged or committed anywhere.
    expect(existsSync(join(wd, 'publications'))).toBe(false);
  });

  test('requires a consumer README (missing option and missing file both refuse)', () => {
    const root = tmp();
    const wd = producerFixture(root);
    const noOption = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--workdir', wd, '--json'], root);
    expect(noOption.code).toBe(2);

    const missingFile = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', join(root, 'nope.md'), '--workdir', wd, '--json'], root);
    expect(missingFile.code).toBe(2);
    expect(jsonDoc(missingFile).error).toContain('consumer README not found');
    expect(existsSync(join(wd, 'publications'))).toBe(false);
  });

  test('refuses publishing into a superseded result name', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    expect(runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root).code).toBe(0);
    expect(runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--as', 'report-v2', '--readme', 'README-src.md', '--workdir', wd, '--json'], root).code).toBe(0);
    const sup = runCli(['result', 'supersede', 'main/report', 'main/report-v2', '--workdir', wd, '--json'], root);
    expect(sup.code).toBe(0);
    const again = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    expect(again.code).toBe(2);
    expect(jsonDoc(again).error).toContain('report-v2');
  });
});

// ---------------------------------------------------------------------------
// Monotonic indices, identical hashes, colon-safe tokens, orphan paths
// ---------------------------------------------------------------------------

describe('revision indices, tokens and unregistered directories', () => {
  test('allocates monotonic indices; identical bytes under different indices stay distinct events', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    const args = ['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'];

    const r1 = jsonDoc(runCli(args, root));
    expect(r1.revision).toBe(`r1:sha256:${r1.manifest_sha256}`);

    writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'report.csv'), REPORT_B);
    const r2 = jsonDoc(runCli(args, root));
    expect(r2.revision).toBe(`r2:sha256:${r2.manifest_sha256}`);
    expect(r2.manifest_sha256).not.toBe(r1.manifest_sha256);

    writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'report.csv'), REPORT_A);
    const r3 = jsonDoc(runCli(args, root));
    expect(r3.revision).toBe(`r3:sha256:${r3.manifest_sha256}`);
    expect(r3.manifest_sha256).toBe(r1.manifest_sha256); // identical bytes → identical hash
    expect(r3.revision).not.toBe(r1.revision); // …but a distinct revision event
    expect(String(r3.path).includes(':')).toBe(false);

    const dag = readDag(wd) as { axes: Array<{ results?: Array<{ current_revision: string; revisions: Array<{ revision: string }> }> }> };
    const registry = dag.axes[0].results![0];
    expect(registry.revisions.map((x) => x.revision))
      .toEqual([r1.revision, r2.revision, r3.revision]);
    expect(registry.current_revision).toBe(r3.revision); // publication advances current by default
    expect(readdirSync(revisionsDir(wd)).every((n) => !n.includes(':'))).toBe(true);
  });

  test('allocation skips an existing orphan path without overwriting it; the orphan stays invisible', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    const args = ['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'];
    const r1 = jsonDoc(runCli(args, root));

    // Predict the next publication's exact token from the registered hash and
    // plant an orphan directory there, as an interrupted publication would.
    const orphanToken = `r2-sha256-${r1.manifest_sha256}`;
    const orphanDir = join(revisionsDir(wd), orphanToken);
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, 'junk.txt'), 'orphan bytes');

    const r2 = jsonDoc(runCli(args, root));
    expect(r2.revision).toBe(`r3:sha256:${r2.manifest_sha256}`); // index 2 skipped
    expect(r2.manifest_sha256).toBe(r1.manifest_sha256);
    expect(readFileSync(join(orphanDir, 'junk.txt'), 'utf8')).toBe('orphan bytes'); // never overwritten

    // The orphan is invisible to consumers: not listed, not selectable.
    const show = jsonDoc(runCli(['result', 'show', 'main/report', '--workdir', wd, '--json'], root));
    expect((show.result as { revisions: unknown[] }).revisions).toHaveLength(2);
    const fakeRevision = `r2:sha256:${r1.manifest_sha256}`;
    const selectOrphan = runCli(['result', 'select', `main/report@${fakeRevision}`, '--workdir', wd, '--json'], root);
    expect(selectOrphan.code).toBe(2);
    refused(jsonDoc(selectOrphan));

    // Doctor reports it informationally without blocking (exit 0).
    const doc = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(doc.code).toBe(0);
    const doctorDoc = jsonDoc(doc);
    expect(doctorDoc.blockers).toBe(0);
    const finding = (doctorDoc.findings as Array<{ code: string; severity: string; path?: string }>)
      .find((f) => f.code === 'PUBLICATION_UNREGISTERED_DIRECTORY');
    expect(finding).toBeDefined();
    expect(finding!.severity).toBe('informational');
    expect(finding!.path).toBe(`publications/main/report/revisions/${orphanToken}`);
  });

  test('interrupted staging directories stay invisible to show/select', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    mkdirSync(join(revisionsDir(wd), '.staging-interrupted'), { recursive: true });
    const show = jsonDoc(runCli(['result', 'show', 'main/report', '--workdir', wd, '--json'], root));
    expect((show.result as { revisions: unknown[] }).revisions).toHaveLength(1);
    const doc = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(doc.code).toBe(0);
    expect(JSON.stringify(jsonDoc(doc).findings)).toContain('.staging-interrupted');
  });
});

// ---------------------------------------------------------------------------
// Current selection
// ---------------------------------------------------------------------------

describe('result select — explicit current revision', () => {
  test('reselects an existing revision and reports the previous current', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    const args = ['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'];
    const r1 = jsonDoc(runCli(args, root));
    writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'report.csv'), REPORT_B);
    const r2 = jsonDoc(runCli(args, root));

    const sel = runCli(['result', 'select', `main/report@${r1.revision}`, '--workdir', wd, '--json'], root);
    expect(sel.code).toBe(0);
    const doc = jsonDoc(sel);
    expect(doc).toMatchObject({
      ok: true,
      committed: true,
      axis: 'main',
      result: 'report',
      previous_current: r2.revision,
      current_revision: r1.revision,
    });
    expect(typeof doc.operation).toBe('string');
    const dag = readDag(wd) as { axes: Array<{ results?: Array<{ current_revision: string }> }> };
    expect(dag.axes[0].results![0].current_revision).toBe(r1.revision);
    const human = runCli(['result', 'select', `main/report@${r1.revision}`, '--workdir', wd], root);
    expect(human.stdout).toContain(`selected: main/report@${r1.revision}`);

    // Exact historical reference persists the full id even when selected
    // through show: the registry still lists it under its full id.
    const show = jsonDoc(runCli(['result', 'show', 'main/report', '--workdir', wd, '--json'], root));
    expect((show.result as { current_revision: string }).current_revision).toBe(r1.revision);
  });

  test('selection requires an exact revision, an existing result and a registered id', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    const args = ['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'];
    const r1 = jsonDoc(runCli(args, root));
    const before = dagBytes(wd);

    const bare = runCli(['result', 'select', 'main/report', '--workdir', wd, '--json'], root);
    expect(bare.code).toBe(2);
    refused(jsonDoc(bare));
    expect(jsonDoc(bare).error).toContain('@');

    const unknownResult = runCli(['result', 'select', `main/ghost@${r1.revision}`, '--workdir', wd, '--json'], root);
    expect(unknownResult.code).toBe(2);

    const unregistered = runCli(['result', 'select', `main/report@r9:sha256:${'a'.repeat(64)}`, '--workdir', wd, '--json'], root);
    expect(unregistered.code).toBe(2);
    expect(jsonDoc(unregistered).error).toContain('existing revisions');

    const malformed = runCli(['result', 'select', 'main/report@r1:sha256:NOHASH', '--workdir', wd, '--json'], root);
    expect(malformed.code).toBe(2);

    expect(dagBytes(wd).equals(before)).toBe(true); // nothing committed
  });
});

// ---------------------------------------------------------------------------
// Result-name supersession
// ---------------------------------------------------------------------------

describe('result supersede — corrected names hide from pickers, history persists', () => {
  function supersededFixture(root: string): string {
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    const args = ['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'];
    runCli(args, root);
    writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'report.csv'), REPORT_B);
    runCli(args, root);
    expect(runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--as', 'report-v2', '--readme', 'README-src.md', '--workdir', wd, '--json'], root).code).toBe(0);
    expect(runCli(['result', 'supersede', 'main/report', 'main/report-v2', '--workdir', wd, '--json'], root).code).toBe(0);
    return wd;
  }

  test('marks the old name, keeps every historical revision and explicit selection', () => {
    const root = tmp();
    const wd = supersededFixture(root);
    const dag = readDag(wd) as { axes: Array<{ results?: Array<{ name: string; superseded_by?: string; revisions: unknown[] }> }> };
    const results = dag.axes[0].results!;
    const old = results.find((x) => x.name === 'report')!;
    expect(old.superseded_by).toBe('report-v2');
    expect(old.revisions).toHaveLength(2); // history preserved

    // Old name still inspects fully, with the supersession noted.
    const show = runCli(['result', 'show', 'main/report', '--workdir', wd], root);
    expect(show.stdout).toContain('superseded by report-v2');
    expect(show.stdout).toContain('revisions: 2');

    // Explicit selection of a historical revision stays valid.
    const malformed = runCli(['result', 'select', 'main/report@r1:sha256:zzz', '--workdir', wd, '--json'], root);
    expect(malformed.code).toBe(2);
    const revisions = old.revisions as Array<{ revision: string }>;
    const okSel = runCli(['result', 'select', `main/report@${revisions[0].revision}`, '--workdir', wd, '--json'], root);
    expect(okSel.code).toBe(0);
    expect(jsonDoc(okSel).current_revision).toBe(revisions[0].revision);

    // Current pickers hide the superseded name by default.
    const axisShow = jsonDoc(runCli(['axis', 'show', 'main', '--workdir', wd, '--json'], root));
    expect((axisShow.results as Array<{ name: string }>).map((r) => r.name)).toEqual(['report-v2']);
    const human = runCli(['axis', 'show', 'main', '--workdir', wd], root);
    expect(human.stdout).toContain('results:');
    expect(human.stdout).toContain('report-v2');
  });

  test('refuses unknown targets, cross-axis targets and self-supersession without commit', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    expect(runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root).code).toBe(0);
    const before = dagBytes(wd);

    const missingTarget = runCli(['result', 'supersede', 'main/report', 'main/ghost', '--workdir', wd, '--json'], root);
    expect(missingTarget.code).toBe(2);
    expect(jsonDoc(missingTarget).error).toContain('does not exist yet');

    const crossAxis = runCli(['result', 'supersede', 'main/report', 'side/report-v2', '--workdir', wd, '--json'], root);
    expect(crossAxis.code).toBe(2);
    expect(jsonDoc(crossAxis).error).toContain('one axis');

    const unknownSource = runCli(['result', 'supersede', 'main/ghost', 'main/report', '--workdir', wd, '--json'], root);
    expect(unknownSource.code).toBe(2);

    const self = runCli(['result', 'supersede', 'main/report', 'main/report', '--workdir', wd, '--json'], root);
    expect(self.code).toBe(2);

    expect(dagBytes(wd).equals(before)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Doctor: publication integrity findings, never repair
// ---------------------------------------------------------------------------

describe('doctor — immutable publication bytes (read-only)', () => {
  function publishedFixture(root: string): string {
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    const r = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    return wd;
  }

  const findingCodes = (root: string, wd: string) => {
    const r = runCli(['doctor', '--workdir', wd, '--json'], root);
    const doc = jsonDoc(r);
    return {
      code: r.code,
      blockers: doc.blockers as number,
      findings: doc.findings as Array<{ code: string; severity: string; path?: string; expected?: string; actual?: string }>,
    };
  };

  test('clean publication has no findings; doctor leaves every byte untouched', () => {
    const root = tmp();
    const wd = publishedFixture(root);
    const revDir = readdirSync(revisionsDir(wd)).map((n) => join(revisionsDir(wd), n))[0];
    const before = `${snapshotDir(revDir)}|${sha(dagBytes(wd))}`;
    const { code, blockers, findings } = findingCodes(root, wd);
    expect(code).toBe(0);
    expect(blockers).toBe(0);
    expect(findings).toEqual([]);
    expect(`${snapshotDir(revDir)}|${sha(dagBytes(wd))}`).toBe(before); // read-only: nothing repaired or rewritten
  });

  test('changed member bytes are a blocker finding with expected and actual digests', () => {
    const root = tmp();
    const wd = publishedFixture(root);
    const revDir = readdirSync(revisionsDir(wd)).map((n) => join(revisionsDir(wd), n))[0];
    writeFileSync(join(revDir, 'members', 'outputs', 'report.csv'), 'tampered\n');
    const { code, blockers, findings } = findingCodes(root, wd);
    expect(code).toBe(1);
    expect(blockers).toBe(1);
    const f = findings.find((x) => x.code === 'PUBLICATION_CHANGED_BYTES');
    expect(f!.path).toContain('members/outputs/report.csv');
    expect(f!.expected).toContain('sha256:');
    expect(f!.actual).toContain('sha256:');
    expect(f!.severity).toBe('blocker');
    // Doctor never repairs: the tampered byte is still there.
    expect(readFileSync(join(revDir, 'members', 'outputs', 'report.csv'), 'utf8')).toBe('tampered\n');
  });

  test('missing member, manifest and whole revision directories are missing-byte findings', () => {
    // Three independent workdir roots: each sub-scenario publishes into its own
    // dated directory (same-name same-day creation in one root is refused).
    // missing member
    const root1 = tmp();
    const wd1 = publishedFixture(root1);
    const rev1 = readdirSync(revisionsDir(wd1)).map((n) => join(revisionsDir(wd1), n))[0];
    rmSync(join(rev1, 'members', 'outputs', 'summary.md'));
    const d1 = findingCodes(root1, wd1);
    expect(d1.code).toBe(1);
    expect(d1.findings.some((f) => f.code === 'PUBLICATION_MISSING_BYTES' && f.path!.endsWith('members/outputs/summary.md'))).toBe(true);

    // missing manifest
    const root2 = tmp();
    const wd2 = publishedFixture(root2);
    const rev2 = readdirSync(revisionsDir(wd2)).map((n) => join(revisionsDir(wd2), n))[0];
    rmSync(join(rev2, 'manifest.json'));
    const d2 = findingCodes(root2, wd2);
    expect(d2.code).toBe(1);
    expect(d2.findings.some((f) => f.code === 'PUBLICATION_MISSING_BYTES' && f.path!.endsWith('manifest.json'))).toBe(true);

    // missing whole revision directory
    const root3 = tmp();
    const wd3 = publishedFixture(root3);
    const rev3 = readdirSync(revisionsDir(wd3)).map((n) => join(revisionsDir(wd3), n))[0];
    rmSync(rev3, { recursive: true });
    const d3 = findingCodes(root3, wd3);
    expect(d3.code).toBe(1);
    expect(d3.findings.some((f) => f.code === 'PUBLICATION_MISSING_BYTES' && f.path!.startsWith('publications/'))).toBe(true);
  }, 20000);

  test('unexpected bytes outside the settled layout are integrity findings', () => {
    const root = tmp();
    const wd = publishedFixture(root);
    const revDir = readdirSync(revisionsDir(wd)).map((n) => join(revisionsDir(wd), n))[0];
    writeFileSync(join(revDir, 'extra.txt'), 'stray');
    writeFileSync(join(revDir, 'members', 'outputs', 'undeclared.csv'), 'stray member');
    mkdirSync(join(revDir, 'contracts'), { recursive: true });
    writeFileSync(join(revDir, 'contracts', 'stray.json'), '{}');
    const { code, findings } = findingCodes(root, wd);
    expect(code).toBe(1);
    const unexpected = findings.filter((f) => f.code === 'PUBLICATION_UNEXPECTED_BYTES');
    expect(unexpected.some((f) => f.path!.endsWith('extra.txt'))).toBe(true);
    expect(unexpected.some((f) => f.path!.endsWith('undeclared.csv'))).toBe(true);
    expect(unexpected.some((f) => f.path!.endsWith('stray.json'))).toBe(true);
    expect(findings.every((f) => f.code !== 'PUBLICATION_MISSING_BYTES' && f.code !== 'PUBLICATION_CHANGED_BYTES')).toBe(true);
  });

  test('manifest identity is content-based: reformatting is not a finding, editing content is', () => {
    const root = tmp();
    const wd = publishedFixture(root);
    const revDir = readdirSync(revisionsDir(wd)).map((n) => join(revisionsDir(wd), n))[0];
    const original = JSON.parse(readFileSync(join(revDir, 'manifest.json'), 'utf8')) as unknown;
    writeFileSync(join(revDir, 'manifest.json'), JSON.stringify(original, null, 2));
    const reformatted = findingCodes(root, wd);
    expect(reformatted.code).toBe(0);
    expect(reformatted.blockers).toBe(0);

    writeFileSync(join(revDir, 'manifest.json'), JSON.stringify(
      { ...(original as { members: Array<{ path: string; length: number; sha256: string }> }),
        members: (original as { members: Array<{ path: string; length: number; sha256: string }> }).members.slice(1) },
    ));
    const edited = findingCodes(root, wd);
    expect(edited.code).toBe(1);
    expect(edited.findings.some((f) => f.code === 'PUBLICATION_CHANGED_BYTES' && f.path!.endsWith('manifest.json'))).toBe(true);

    writeFileSync(join(revDir, 'manifest.json'), '{not json');
    const unparseable = findingCodes(root, wd);
    expect(unparseable.code).toBe(1);
    expect(unparseable.findings.some((f) => f.code === 'PUBLICATION_CHANGED_BYTES' && (f.actual ?? '').startsWith('unparseable:'))).toBe(true);
  });

  test('dangling current-revision and supersession references are registry findings', () => {
    const root = tmp();
    const wd = publishedFixture(root);
    const dag = readDag(wd) as { axes: Array<{ results?: Array<Record<string, unknown>> }> };
    const registry = (dag.axes[0].results as Array<Record<string, unknown>>)[0];
    registry.current_revision = `r9:sha256:${'0'.repeat(64)}`;
    registry.superseded_by = 'ghost';
    writeDag(wd, dag);
    const { code, findings } = findingCodes(root, wd);
    expect(code).toBe(1);
    expect(findings.some((f) => f.code === 'RESULT_CURRENT_REVISION_MISSING')).toBe(true);
    expect(findings.some((f) => f.code === 'RESULT_SUPERSEDED_TARGET_MISSING')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// CLI contract edges
// ---------------------------------------------------------------------------

describe('result commands — scope and format refusals', () => {
  test('refuses legacy roots with the conversion instruction', () => {
    const root = tmp();
    const legacy = join(mkdtempSync(join(tmpdir(), 'workdir-results-legacy-')), '2026-08-15-legacy');
    mkdirSync(join(legacy, 'step-00-raw-data'), { recursive: true });
    writeFileSync(join(legacy, DAG_FILE), `version: 3
workdir: 2026-08-15-legacy
steps:
  - id: step-00-raw-data
    status: done
    inputs: []
    outputs: []
`);
    writeFileSync(join(root, 'README-src.md'), README);
    const r = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', legacy, '--json'], root);
    expect(r.code).toBe(2);
    refused(jsonDoc(r));
    expect(jsonDoc(r).error).toContain('workdir convert');
  });

  test('unknown results and unknown axes refuse with exit 2', () => {
    const root = tmp();
    const wd = producerFixture(root);
    const unknownResult = runCli(['result', 'show', 'main/ghost', '--workdir', wd, '--json'], root);
    expect(unknownResult.code).toBe(2);
    expect(jsonDoc(unknownResult).error).toContain('no such result');

    const badSelector = runCli(['result', 'show', 'report', '--workdir', wd, '--json'], root);
    expect(badSelector.code).toBe(2);
    expect(jsonDoc(badSelector).error).toContain('AXIS/RESULT');

    const unknownAxis = runCli(['result', 'show', 'ghost/report', '--workdir', wd, '--json'], root);
    expect(unknownAxis.code).toBe(2);
    expect(jsonDoc(unknownAxis).error).toContain('no such axis');
  });

  test('publishing with the cwd inside the producer step resolves the step without a selector', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);
    const r = runCli(['result', 'publish', '--output', 'report', '--readme', join(root, 'README-src.md'),
      '--workdir', wd, '--json'], join(wd, 'axis-1-main', 'step-00-producer'));
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc.step).toBe('step-00-producer');
    expect(doc.axis).toBe('main');
  });
});

// ---------------------------------------------------------------------------
// Exact published-input revision bindings (ticket 14, spec §3/§24)
// ---------------------------------------------------------------------------

describe('result publish — manifest binds exact published-input revisions', () => {
  test('a producer consuming an intake binds the exact resolved revision into its identity', () => {
    const root = tmp();
    const wd = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);

    // A second axis publishes the upstream result the producer will consume.
    runCli(['axis', 'new', 'side', '--purpose', 'side inputs', '--workdir', wd, '--json'], root);
    runCli(['step', 'new', 'upstream', '--axis', 'side', '--workdir', wd, '--json'], root);
    const upDir = join(wd, 'axis-2-side', 'step-00-upstream', 'outputs');
    mkdirSync(upDir, { recursive: true });
    writeFileSync(join(upDir, 'data.csv'), 'side-bytes\n');
    runCli(['step', 'io', 'side/step-00-upstream', '--output', 'outsided',
      '--members', 'outputs/data.csv', '--workdir', wd, '--json'], root);
    writeFileSync(join(root, 'side-README.md'), '# side\n');
    const up = runCli(['result', 'publish', '--step', 'side/step-00-upstream', '--output', 'outsided',
      '--readme', 'side-README.md', '--workdir', wd, '--json'], root);
    expect(up.code).toBe(0);
    const upstreamRevision = jsonDoc(up).revision as string;

    // The main-axis producer consumes the cross-axis intake and publishes.
    runCli(['intake', 'add', 'side-src', '--from', 'side/outsided', '--axis', 'main', '--workdir', wd, '--json'], root);
    runCli(['step', 'io', 'main/step-00-producer', '--use-intake', 'side-src', '--workdir', wd, '--json'], root);
    const r = publish(root, wd, ['--note', 'assembled with the side input']);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);

    // The manifest on disk binds the intake name, source pair and the exact
    // resolved revision id — and the registered identity hash follows.
    const manifest = JSON.parse(
      readFileSync(join(wd, String(doc.path), 'manifest.json'), 'utf8')) as {
      inputs: Array<{ intake: string; source: { axis: string; result: string }; revision: string }>;
    };
    expect(manifest.inputs).toEqual([
      { intake: 'side-src', source: { axis: 'side', result: 'outsided' }, revision: upstreamRevision },
    ]);
    const expectedHash = sha(readFileSync(join(wd, String(doc.path), 'manifest.json')));
    expect(doc.manifest_sha256).toBe(expectedHash);
    expect(doc.revision).toBe(`r1:sha256:${expectedHash}`);

    // Re-pinning the intake changes the exact-input binding, so the next
    // publication of the same bytes carries a different identity.
    runCli(['intake', 'pin', 'side-src', '--revision', upstreamRevision,
      '--reason', 'explicit freeze', '--axis', 'main', '--workdir', wd, '--json'], root);
    runCli(['result', 'select', `${doc.axis}/report@${doc.revision}`, '--workdir', wd, '--json'], root);
    // Same bytes, same note, same binding ⇒ identical manifest hash (the
    // manual-method note is part of the preimage, so it must not drift).
    const r2 = publish(root, wd, ['--note', 'assembled with the side input']);
    expect(r2.code).toBe(0);
    const doc2 = jsonDoc(r2);
    expect(doc2.revision).toBe(`r2:sha256:${expectedHash}`); // identical hash, distinct index

    // An unresolved intake input refuses publication (exact inputs or
    // nothing). `intake pin` only binds registered revisions, so the fixture
    // hand-edits the committed pin onto a schema-valid but unregistered
    // revision — a genuinely unresolved registered intake (the doctor-
    // reportable hand-edit state).
    const broken = readDag(wd);
    const mainAxisEd = (broken['axes'] as Array<Record<string, unknown>>).find((a) => a['id'] === 'main')!;
    const intakeEd = (mainAxisEd['intakes'] as Array<Record<string, unknown>>).find((i) => i['name'] === 'side-src')!;
    intakeEd['pin'] = { revision: `r9:sha256:${'0'.repeat(64)}`, reason: 'broken on purpose' };
    writeDag(wd, broken);
    const bad = publish(root, wd, ['--note', 'must refuse']);
    expect(bad.code).toBe(2);
    refused(jsonDoc(bad));
    expect(jsonDoc(bad).error).toContain('cannot resolve');
    expect(jsonDoc(bad).error).toContain('side-src');
  }, 90_000);
});
