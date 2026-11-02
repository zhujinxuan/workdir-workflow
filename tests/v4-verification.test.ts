import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse, stringify } from 'yaml';

// Command methods and verification evidence (ticket 06): `result publish
// --command` binds complete producer provenance (VCS commit/tree + hashed
// dirty overlays/deletions, or canonical non-VCS code files, plus ordered
// argv and the applicable runtime/platform/dependency-lock environment), and
// revision-bound contracts run required checks against the staged publication
// bytes before registration. Every scenario runs the public workdir CLI
// against isolated workdir roots and asserts exit codes, the single JSON
// document, committed root state and filesystem visibility — the same public
// seam as the ticket-05 suite. Identity expectations are computed with an
// independent RFC 8785 canonicalizer and independent directory walks; the
// implementation's own helpers are never imported.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const DAG_FILE = 'workdir-dag.yaml';

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string): CliResult {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 120_000 });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-verif-'));
}

interface NewOpts {
  flags?: string[];
}

function newV4(root: string, caseName = 'verification', opts: NewOpts = {}): string {
  const r = runCli(['new', caseName, '--root', root, ...(opts.flags ?? []), '--json'], root);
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
 * Independent RFC 8785 canonicalization written from the spec (JCS) — the
 * test's source of truth for list hashes and identity expectations.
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
const README = '# consumer README\n\nUse these members.\n';

/** Declared producer step: `report` over two members (summary declared first
 *  so canonical ordering stays observable). */
function declareProducer(root: string, wd: string): string {
  runCli(['step', 'new', 'producer', '--axis', 'main', '--workdir', wd, '--json'], root);
  const stepDir = join(wd, 'axis-1-main', 'step-00-producer');
  mkdirSync(join(stepDir, 'outputs'), { recursive: true });
  writeFileSync(join(stepDir, 'outputs', 'report.csv'), REPORT_A);
  writeFileSync(join(stepDir, 'outputs', 'summary.md'), 'summary bytes\n');
  runCli(['step', 'io', 'main/step-00-producer', '--output', 'report',
    '--members', 'outputs/summary.md;outputs/report.csv', '--workdir', wd, '--json'], root);
  return stepDir;
}

function producerFixture(root: string): { wd: string; stepDir: string } {
  const wd = newV4(root, 'verification');
  const stepDir = declareProducer(root, wd);
  return { wd, stepDir };
}

function publish(root: string, wd: string, extra: string[] = []): CliResult {
  writeFileSync(join(root, 'README-src.md'), README);
  return runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
    '--readme', 'README-src.md', ...extra, '--workdir', wd, '--json'], root);
}

const revisionsDir = (wd: string, result = 'report') =>
  join(wd, 'publications', 'main', result, 'revisions');

const revDirOf = (wd: string, doc: Record<string, unknown>) => join(wd, String(doc.path));

interface ManifestDoc {
  consumed: unknown[];
  contracts: Array<{ path: string; length: number; sha256: string }>;
  members: Array<{ path: string; length: number; sha256: string }>;
  method: MethodShape;
  readme: { path: string; length: number; sha256: string };
  version: number;
}

function manifestOf(wd: string, doc: Record<string, unknown>): ManifestDoc {
  return JSON.parse(readFileSync(join(revDirOf(wd, doc), 'manifest.json'), 'utf8')) as ManifestDoc;
}

/** The method descriptor shape the tests assert against (loose on purpose —
 *  assertions pin facts, not the implementation's TS types). */
interface MethodShape {
  kind: string;
  argv?: string[];
  vcs?: {
    repo: string;
    commit: string;
    tree: string;
    dirty_overlays: Array<{ path: string; length: number; sha256: string }>;
    dirty_overlays_sha256: string;
    dirty_deletions: string[];
    dirty_deletions_sha256: string;
  };
  code_files?: Array<{ path: string; length: number; sha256: string }>;
  environment?: {
    runtime: string;
    platform: string;
    dependency_lock?: { path: string; sha256: string };
  };
  note?: string;
}

interface RecordShape {
  version: number;
  check: string;
  revision: string;
  manifest_sha256: string;
  outcome: string;
  verifier: { kind: string; argv: string[]; env?: Record<string, string>; exit_code: number | null; signal?: string };
  evidence: Array<{ path: string; length: number; sha256: string }>;
}

const readRecord = (wd: string, doc: Record<string, unknown>, check = 'row-count'): RecordShape =>
  JSON.parse(readFileSync(join(revDirOf(wd, doc), 'verification', 'checks', `${check}.json`), 'utf8')) as RecordShape;

/** Independent sorted descriptor walk of a directory, prefixed for
 *  revision-relative paths — the test's own evidence expectations. */
function walkDesc(dir: string, prefix: string): Array<{ path: string; length: number; sha256: string }> {
  const out: Array<{ path: string; length: number; sha256: string }> = [];
  const visit = (cur: string, rel: string): void => {
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const child = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) visit(join(cur, e.name), child);
      else {
        const bytes = readFileSync(join(cur, e.name));
        out.push({ path: `${prefix}/${child}`, length: bytes.length, sha256: sha(bytes) });
      }
    }
  };
  visit(dir, '');
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Full content snapshot of a directory tree — the read-only-doctor compare. */
function snapshotDir(dir: string): string {
  const lines: string[] = [];
  const visit = (cur: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) visit(join(cur, e.name), rel);
      else lines.push(`${rel}:${sha(readFileSync(join(cur, e.name)))}`);
    }
  };
  visit(dir, '');
  return lines.sort().join('\n');
}

// -- git fixtures -------------------------------------------------------------

function gitRepo(): { repo: string; git: (args: string[]) => string } {
  const repo = mkdtempSync(join(tmpdir(), 'workdir-verif-repo-'));
  const git = (args: string[]): string => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout;
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'test']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'core.autocrlf', 'false']);
  return { repo, git };
}

// -- check fixtures -----------------------------------------------------------

const CHECK_PASS_JS = [
  "const fs = require('node:fs');",
  "const join = require('node:path').join;",
  "const bytes = fs.readFileSync('members/outputs/report.csv', 'utf8');",
  "fs.mkdirSync(process.env.WORKDIR_EVIDENCE_DIR, { recursive: true });",
  "fs.writeFileSync(join(process.env.WORKDIR_EVIDENCE_DIR, 'observed.json'), JSON.stringify({ length: bytes.length }));",
  "process.stdout.write('row-count ok\\n');",
  '',
].join('\n');

const CHECK_FAIL_JS = [
  "const fs = require('node:fs');",
  "const join = require('node:path').join;",
  "const bytes = fs.readFileSync('members/outputs/report.csv', 'utf8');",
  "fs.mkdirSync(process.env.WORKDIR_EVIDENCE_DIR, { recursive: true });",
  "fs.writeFileSync(join(process.env.WORKDIR_EVIDENCE_DIR, 'attempt.json'), JSON.stringify({ length: bytes.length }));",
  "process.stderr.write('row mismatch\\n');",
  'process.exit(1);',
  '',
].join('\n');

const declaringContract = (argv: string[]) =>
  JSON.stringify({ version: 1, checks: [{ id: 'row-count', argv }] }, null, 2) + '\n';

/** Write a self-contained checking bundle into root: contract.json declares
 *  `row-count` via the staged contract file check-<kind>.js. */
function writeCheckBundle(root: string, kind: 'pass' | 'fail', argv?: string[]): string[] {
  const script = kind === 'pass' ? CHECK_PASS_JS : CHECK_FAIL_JS;
  writeFileSync(join(root, `check-${kind}.js`), script);
  writeFileSync(join(root, 'contract.json'), declaringContract(argv ?? ['bun', `contracts/check-${kind}.js`]));
  return [join(root, 'contract.json'), join(root, `check-${kind}.js`)];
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

// ---------------------------------------------------------------------------
// Command method descriptors
// ---------------------------------------------------------------------------

describe('result publish — command method descriptors', () => {
  test('binds ordered argv, canonical non-VCS code files and the environment', () => {
    const root = tmp();
    const { wd, stepDir } = producerFixture(root);
    writeFileSync(join(wd, 'bun.lock'), 'lock-bytes\n');
    writeFileSync(join(root, 'gen.py'), 'print("producing")\n');

    const r = publish(root, wd, ['--command', 'bun;gen.py;--mode;full']);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc.committed).toBe(true);

    const manifest = manifestOf(wd, doc);
    const method = manifest.method;
    expect(method.kind).toBe('command');
    expect(method.argv).toEqual(['bun', 'gen.py', '--mode', 'full']); // order preserved
    expect(method.note).toBeUndefined();
    expect(method.vcs).toBeUndefined(); // tmp root is not a git checkout
    // Canonical non-VCS code identity: the independent walk of the producer
    // step directory must match exactly.
    expect(method.code_files).toEqual(walkDesc(stepDir, '.').map((d) => ({ ...d, path: d.path.slice(2) })));

    // Applicable environment: runtime of the publishing CLI, platform, and
    // the nearest dependency lock between the step and the workdir root.
    expect(method.environment).toBeDefined();
    expect(method.environment!.runtime).toMatch(/^(bun|node)\//);
    expect(method.environment!.platform).toBe(`${process.platform}/${process.arch}`);
    expect(method.environment!.dependency_lock).toEqual({ path: 'bun.lock', sha256: sha('lock-bytes\n') });

    // The method is bound by identity: the same bytes published manually
    // produce a different manifest hash.
    const manual = publish(root, wd);
    expect(manual.code).toBe(0);
    expect(jsonDoc(manual).manifest_sha256).not.toBe(doc.manifest_sha256);
  });

  test('refuses --command together with --note and empty argv without staging', () => {
    const root = tmp();
    const { wd } = producerFixture(root);

    const both = publish(root, wd, ['--command', 'bun;gen.py', '--note', 'by hand']);
    expect(both.code).toBe(2);
    refused(jsonDoc(both));
    expect(jsonDoc(both).error).toContain('--command');

    const empty = publish(root, wd, ['--command', ';']);
    expect(empty.code).toBe(2);
    refused(jsonDoc(empty));
    expect(jsonDoc(empty).error).toContain('--command');

    expect(existsSync(join(wd, 'publications'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// VCS command methods: clean and dirty
// ---------------------------------------------------------------------------

describe('result publish — VCS command methods', () => {
  test('clean tree binds commit, tree, origin identity and hash-clean dirty state', () => {
    const { repo, git } = gitRepo();
    git(['remote', 'add', 'origin', 'https://example.com/org/repo.git']);
    const wd = newV4(repo, 'verified', { flags: ['--branch-coupled'] });
    declareProducer(repo, wd);
    // The README the publish helper rewrites must be tracked, or the method's
    // whole-dirty-tree binding records it as an untracked overlay (spec §3
    // binds the entire tree state, not a scoped subset).
    writeFileSync(join(repo, 'README-src.md'), README);
    git(['add', '-A']);
    git(['commit', '-m', 'baseline']);

    const r = publish(repo, wd, ['--command', 'bun;gen.py']);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    const method = manifestOf(wd, doc).method;

    const head = git(['rev-parse', 'HEAD']).trim();
    const tree = git(['rev-parse', 'HEAD^{tree}']).trim();
    expect(method.vcs).toBeDefined();
    expect(method.vcs!.repo).toBe('https://example.com/org/repo.git');
    expect(method.vcs!.commit).toBe(head);
    expect(method.vcs!.tree).toBe(tree);
    // A clean tree binds empty hashed overlay/deletion lists — emptiness is
    // proven, not omitted.
    expect(method.vcs!.dirty_overlays).toEqual([]);
    expect(method.vcs!.dirty_deletions).toEqual([]);
    expect(method.vcs!.dirty_overlays_sha256).toBe(sha(Buffer.from(canon([]))));
    expect(method.vcs!.dirty_deletions_sha256).toBe(sha(Buffer.from(canon([]))));
    expect(method.code_files).toBeUndefined();
    expect(method.environment!.dependency_lock).toBeUndefined();
  });

  test('dirty tree hashes overlays and deletions against the committed tree', () => {
    const { repo, git } = gitRepo();
    const wd = newV4(repo, 'dirty', { flags: ['--branch-coupled'] });
    const stepDir = declareProducer(repo, wd);
    writeFileSync(join(stepDir, 'tracked.txt'), 'tracked-v1\n');
    // Tracked before the baseline so only the deliberate dirt below shows up.
    writeFileSync(join(repo, 'README-src.md'), README);
    git(['add', '-A']);
    git(['commit', '-m', 'baseline']);

    // Dirty the tree: modify a member and a tracked file, delete the other
    // declared member, add an untracked file.
    writeFileSync(join(stepDir, 'outputs', 'report.csv'), REPORT_B);
    writeFileSync(join(stepDir, 'tracked.txt'), 'tracked-v2\n');
    rmSync(join(stepDir, 'outputs', 'summary.md'));
    writeFileSync(join(stepDir, 'untracked.txt'), 'untracked\n');

    const r = publish(repo, wd, ['--members', 'outputs/report.csv', '--command', 'bun;gen.py']);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    const method = manifestOf(wd, doc).method;

    expect(method.vcs).toBeDefined();
    expect(method.vcs!.commit).toBe(git(['rev-parse', 'HEAD']).trim());
    expect(method.vcs!.tree).toBe(git(['rev-parse', 'HEAD^{tree}']).trim());
    const prefix = `${basename(wd)}/axis-1-main/step-00-producer`;
    const overlays = method.vcs!.dirty_overlays;
    expect(overlays).toEqual(expect.arrayContaining([
      { path: `${prefix}/outputs/report.csv`, length: Buffer.byteLength(REPORT_B), sha256: sha(REPORT_B) },
      { path: `${prefix}/tracked.txt`, length: Buffer.byteLength('tracked-v2\n'), sha256: sha('tracked-v2\n') },
      { path: `${prefix}/untracked.txt`, length: Buffer.byteLength('untracked\n'), sha256: sha('untracked\n') },
    ]));
    expect(method.vcs!.dirty_deletions).toEqual([`${prefix}/outputs/summary.md`]);
    const overlayPaths = overlays.map((o) => o.path);
    expect(overlayPaths).toEqual([...overlayPaths].sort()); // canonical order
    expect(method.vcs!.dirty_overlays_sha256).toBe(sha(Buffer.from(canon(overlays))));
    expect(method.vcs!.dirty_deletions_sha256).toBe(sha(Buffer.from(canon(method.vcs!.dirty_deletions))));
  });
});

// ---------------------------------------------------------------------------
// Contract-required checks and immutable per-check records
// ---------------------------------------------------------------------------

describe('result publish — contract-required checks', () => {
  test('runs a passing check against staged bytes and binds the full evidence chain', () => {
    const root = tmp();
    const { wd } = producerFixture(root);
    const files = writeCheckBundle(root, 'pass');

    const r = publish(root, wd, ['--contracts', files.join(';')]);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc.committed).toBe(true);
    expect(doc.verification).toEqual([{ check: 'row-count', outcome: 'pass' }]);

    // Settled verification layout on disk.
    const revDir = revDirOf(wd, doc);
    expect(readdirSync(revDir).sort())
      .toEqual(['README.md', 'contracts', 'manifest.json', 'members', 'verification']);

    // The per-check record binds revision id, producer manifest hash,
    // outcome and verifier method.
    const record = readRecord(wd, doc);
    expect(record.version).toBe(1);
    expect(record.check).toBe('row-count');
    expect(record.revision).toBe(doc.revision);
    expect(record.manifest_sha256).toBe(doc.manifest_sha256);
    expect(record.outcome).toBe('pass');
    expect(record.verifier).toEqual({ kind: 'command', argv: ['bun', 'contracts/check-pass.js'], exit_code: 0 });

    // Evidence hashes are an independent walk of the evidence directory;
    // captured stdout is deterministic.
    const evDir = join(revDir, 'verification', 'evidence', 'row-count');
    expect(record.evidence).toEqual(walkDesc(evDir, 'verification/evidence/row-count'));
    expect(readFileSync(join(evDir, 'stdout.txt'), 'utf8')).toBe('row-count ok\n');

    // The root registration binds the record by path, length and SHA-256.
    const dag = readDag(wd) as {
      axes: Array<{ results?: Array<{ revisions: Array<{
        verification?: Array<{ check: string; path: string; length: number; sha256: string }>;
      }> }> }>;
    };
    const binding = dag.axes[0].results![0].revisions[0].verification!;
    const recordBytes = readFileSync(join(revDir, 'verification', 'checks', 'row-count.json'));
    expect(binding).toEqual([{
      check: 'row-count',
      path: 'verification/checks/row-count.json',
      length: recordBytes.length,
      sha256: sha(recordBytes),
    }]);

    // The registered binding survives an unrelated mutation (serializer).
    expect(runCli(['step', 'status', 'main/step-00-producer', 'done', '--workdir', wd, '--json'], root).code).toBe(0);
    const dag2 = readDag(wd) as typeof dag;
    expect(dag2.axes[0].results![0].revisions[0].verification).toEqual(binding);

    // show reports the bound record with its on-disk outcome.
    const show = jsonDoc(runCli(['result', 'show', 'main/report', '--workdir', wd, '--json'], root));
    const detail = show.revision as { verification?: Array<Record<string, unknown>> };
    expect(detail.verification).toEqual([{
      check: 'row-count',
      path: 'verification/checks/row-count.json',
      sha256: sha(recordBytes),
      outcome: 'pass',
      exit_code: 0,
      evidence: record.evidence.length,
    }]);

    // Human output names the check outcome.
    const human = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', join(root, 'README-src.md'), '--contracts', files.join(';'), '--workdir', wd], root);
    expect(human.stdout).toContain('verification: row-count pass');
  });

  test('failed required checks refuse the publication and never register or advance current', () => {
    const root = tmp();
    const { wd } = producerFixture(root);
    const files = writeCheckBundle(root, 'fail');

    const r = publish(root, wd, ['--contracts', files.join(';')]);
    // Ticket 14 (spec §3: all required checks must pass): the publication is
    // refused as a gate blocker — nothing registers, current never advances,
    // and the failed run stays private removed staging, never visible state.
    expect(r.code).toBe(1);
    const doc = jsonDoc(r);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'verification-blocked' });
    expect(doc.checks).toEqual([{ check: 'row-count', outcome: 'fail', exit_code: 1 }]);

    // No revision directory, no registry, no current selector — the dag is
    // byte-identical on the results surface.
    const dag = readDag(wd) as { axes: Array<{ results?: unknown[] }> };
    expect(dag.axes[0].results).toBeUndefined();
    const revisionsDir = join(wd, 'publications', 'main', 'report', 'revisions');
    expect(existsSync(revisionsDir) ? readdirSync(revisionsDir).filter((d) => !d.startsWith('.staging-')) : []).toEqual([]);

    // Doctor reports no verification finding — the failed evidence never
    // became consumer-visible state.
    const { code, findings } = findingCodes(root, wd);
    expect(code).toBe(0);
    expect(findings.find((f) => f.code === 'VERIFICATION_FAILED')).toBeUndefined();
  });

  test('spawn failures refuse the publication instead of registering failed evidence', () => {
    const root = tmp();
    const { wd } = producerFixture(root);
    const files = writeCheckBundle(root, 'pass', ['definitely-missing-binary-xyz']);

    const r = publish(root, wd, ['--contracts', files.join(';')]);
    expect(r.code).toBe(1);
    const doc = jsonDoc(r);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'verification-blocked' });
    expect((doc.checks as Array<Record<string, unknown>>)[0]).toMatchObject({ check: 'row-count', outcome: 'fail' });
    // Nothing registered; staging (including the spawn-error evidence) removed.
    const dag = readDag(wd) as { axes: Array<{ results?: unknown[] }> };
    expect(dag.axes[0].results).toBeUndefined();
    const stagingLeftovers = existsSync(join(wd, 'publications', 'main', 'report', 'revisions'))
      ? readdirSync(join(wd, 'publications', 'main', 'report', 'revisions'))
      : [];
    expect(stagingLeftovers).toEqual([]);
  });

  test('contract shape rules: malformed v1 contracts and duplicate ids refuse; opaque bytes stay legal', () => {
    const root = tmp();
    const { wd } = producerFixture(root);
    writeFileSync(join(root, 'README-src.md'), README);

    // A v1-shaped contract that fails validation refuses (no argv).
    writeFileSync(join(root, 'bad.json'), JSON.stringify({ version: 1, checks: [{ id: 'row-count' }] }));
    const bad = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--contracts', join(root, 'bad.json'), '--workdir', wd, '--json'], root);
    expect(bad.code).toBe(2);
    refused(jsonDoc(bad));
    expect(jsonDoc(bad).error).toContain('bad.json');

    // Duplicate check ids across contract files refuse.
    writeFileSync(join(root, 'a.json'), declaringContract(['bun', 'contracts/check-pass.js']));
    writeFileSync(join(root, 'b.json'), declaringContract(['bun', 'contracts/check-pass.js']));
    const dup = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--contracts', `${join(root, 'a.json')};${join(root, 'b.json')}`,
      '--workdir', wd, '--json'], root);
    expect(dup.code).toBe(2);
    expect(jsonDoc(dup).error).toContain('row-count');

    // Pre-v1 opaque bytes declare nothing: the publication succeeds with no
    // verification at all (ticket-05 contract files stay legal).
    writeFileSync(join(root, 'opaque.json'), '{"checks":["row-count"]}\n');
    const ok = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'report',
      '--readme', 'README-src.md', '--contracts', join(root, 'opaque.json'), '--workdir', wd, '--json'], root);
    expect(ok.code).toBe(0);
    const doc = jsonDoc(ok);
    expect(doc.verification).toBeUndefined();
    expect(existsSync(join(revDirOf(wd, doc), 'verification'))).toBe(false);
    expect(findingCodes(root, wd).blockers).toBe(0);

    // Nothing from the refused attempts was staged.
    expect(readdirSync(revisionsDir(wd))).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Doctor: missing, changed and unexpected records and payloads
// ---------------------------------------------------------------------------

describe('doctor — verification evidence chains (read-only)', () => {
  function publishedWithCheck(root: string): { wd: string; doc: Record<string, unknown>; evDir: string } {
    const { wd } = producerFixture(root);
    const files = writeCheckBundle(root, 'pass');
    const r = publish(root, wd, ['--contracts', files.join(';')]);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    return { wd, doc, evDir: join(revDirOf(wd, doc), 'verification', 'evidence', 'row-count') };
  }

  test('missing required evidence is unknown — never healthy', () => {
    const root = tmp();
    const { wd } = publishedWithCheck(root);
    const dag = readDag(wd) as {
      axes: Array<{ results?: Array<{ revisions: Array<{ verification?: unknown }> }> }>;
    };
    delete dag.axes[0].results![0].revisions[0].verification;
    writeDag(wd, dag);

    const { code, findings } = findingCodes(root, wd);
    expect(code).toBe(1);
    const missing = findings.find((f) => f.code === 'VERIFICATION_RECORD_MISSING');
    expect(missing).toBeDefined();
    expect(missing!.expected).toContain('row-count');
    expect(missing!.actual).toContain('unknown');
    // The now-unbound record file on disk is unexpected bytes.
    expect(findings.some((f) => f.code === 'VERIFICATION_RECORD_UNEXPECTED'
      && f.path!.endsWith('verification/checks/row-count.json'))).toBe(true);
  });

  test('record and evidence tampering produce targeted findings without repair', () => {
    // deleted record file
    const rootA = tmp();
    const a = publishedWithCheck(rootA);
    rmSync(join(revDirOf(a.wd, a.doc), 'verification', 'checks', 'row-count.json'));
    const dA = findingCodes(rootA, a.wd);
    expect(dA.code).toBe(1);
    expect(dA.findings.some((f) => f.code === 'VERIFICATION_RECORD_MISSING_BYTES'
      && f.path!.endsWith('verification/checks/row-count.json'))).toBe(true);

    // edited record file (hash mismatch, still valid JSON)
    const rootB = tmp();
    const b = publishedWithCheck(rootB);
    const recordAbs = join(revDirOf(b.wd, b.doc), 'verification', 'checks', 'row-count.json');
    const edited = JSON.parse(readFileSync(recordAbs, 'utf8')) as RecordShape;
    edited.outcome = 'fail';
    writeFileSync(recordAbs, JSON.stringify(edited));
    const dB = findingCodes(rootB, b.wd);
    expect(dB.code).toBe(1);
    expect(dB.findings.some((f) => f.code === 'VERIFICATION_RECORD_CHANGED_BYTES')).toBe(true);
    // the integrity finding takes precedence: no bogus VERIFICATION_FAILED
    expect(dB.findings.every((f) => f.code !== 'VERIFICATION_FAILED')).toBe(true);

    // transplanted record: valid shape, binds another revision
    const rootB2 = tmp();
    const b2 = publishedWithCheck(rootB2);
    const recordAbs2 = join(revDirOf(b2.wd, b2.doc), 'verification', 'checks', 'row-count.json');
    const transplant = JSON.parse(readFileSync(recordAbs2, 'utf8')) as RecordShape;
    transplant.revision = `r9:sha256:${'b'.repeat(64)}`;
    writeFileSync(recordAbs2, JSON.stringify(transplant));
    const dB2 = findingCodes(rootB2, b2.wd);
    expect(dB2.code).toBe(1);
    expect(dB2.findings.some((f) => f.code === 'VERIFICATION_RECORD_CHANGED_BYTES'
      && (f.reason ?? '').includes('transplanted'))).toBe(true);

    // deleted evidence file
    const rootC = tmp();
    const c = publishedWithCheck(rootC);
    rmSync(join(c.evDir, 'stdout.txt'));
    const dC = findingCodes(rootC, c.wd);
    expect(dC.code).toBe(1);
    expect(dC.findings.some((f) => f.code === 'VERIFICATION_EVIDENCE_MISSING_BYTES'
      && f.path!.endsWith('stdout.txt'))).toBe(true);

    // changed evidence payload
    const rootD = tmp();
    const d = publishedWithCheck(rootD);
    writeFileSync(join(d.evDir, 'observed.json'), '{"length": 999}');
    const dD = findingCodes(rootD, d.wd);
    expect(dD.code).toBe(1);
    expect(dD.findings.some((f) => f.code === 'VERIFICATION_EVIDENCE_CHANGED_BYTES'
      && f.path!.endsWith('observed.json'))).toBe(true);

    // unexpected verification bytes: stray file outside the settled layout
    // and an unbound file inside a bound check's evidence directory
    const rootE = tmp();
    const e = publishedWithCheck(rootE);
    writeFileSync(join(revDirOf(e.wd, e.doc), 'verification', 'extra.txt'), 'stray');
    writeFileSync(join(e.evDir, 'stray.txt'), 'stray evidence');
    const dE = findingCodes(rootE, e.wd);
    expect(dE.code).toBe(1);
    expect(dE.findings.some((f) => f.code === 'VERIFICATION_RECORD_UNEXPECTED'
      && f.path!.endsWith('verification/extra.txt'))).toBe(true);
    expect(dE.findings.some((f) => f.code === 'VERIFICATION_EVIDENCE_UNEXPECTED'
      && f.path!.endsWith('stray.txt'))).toBe(true);
    expect(dE.findings.every((f) => !f.code.startsWith('PUBLICATION_'))).toBe(true);
  }, 20000);

  test('later working-source changes never retroactively invalidate intact evidence', () => {
    const root = tmp();
    const { wd, doc, evDir } = publishedWithCheck(root);
    const revDir = revDirOf(wd, doc);

    // The producer's working sources move on after publication.
    const stepDir = join(wd, 'axis-1-main', 'step-00-producer');
    writeFileSync(join(stepDir, 'outputs', 'report.csv'), REPORT_B);
    writeFileSync(join(stepDir, 'outputs', 'late.txt'), 'late bytes\n');

    const before = `${snapshotDir(revDir)}|${sha(dagBytes(wd))}`;
    const { code, blockers, findings } = findingCodes(root, wd);
    expect(code).toBe(0);
    expect(blockers).toBe(0);
    expect(findings).toEqual([]);
    // Doctor left every immutable byte untouched.
    expect(`${snapshotDir(revDir)}|${sha(dagBytes(wd))}`).toBe(before);
    expect(existsSync(join(evDir, 'observed.json'))).toBe(true);
  });

  test('verification is excluded from revision identity — evidence tampering cannot move an id', () => {
    const root = tmp();
    const { wd, doc: r1 } = publishedWithCheck(root);

    // Identical bytes, identical manifest — verification never enters the
    // preimage, so the second publication keeps the same hash under a new index.
    const files = [join(root, 'contract.json'), join(root, 'check-pass.js')];
    const r2 = jsonDoc(publish(root, wd, ['--contracts', files.join(';')]));
    expect(r2.revision).not.toBe(r1.revision);
    expect(String(r2.revision).startsWith('r2:')).toBe(true);
    expect(r2.manifest_sha256).toBe(r1.manifest_sha256);

    // Tamper r1's evidence: the finding names r1 only, and neither revision
    // id nor any registered manifest hash moves.
    const evDir1 = join(revDirOf(wd, r1), 'verification', 'evidence', 'row-count');
    writeFileSync(join(evDir1, 'observed.json'), '{"tampered": true}');
    const { code, findings } = findingCodes(root, wd);
    expect(code).toBe(1);
    const evidenceFindings = findings.filter((f) => f.code === 'VERIFICATION_EVIDENCE_CHANGED_BYTES');
    expect(evidenceFindings).toHaveLength(1);
    expect(evidenceFindings[0].path).toContain(String(r1.path).split('/').pop());

    const dag = readDag(wd) as {
      axes: Array<{ results?: Array<{ revisions: Array<{ revision: string; manifest_sha256: string }> }> }>;
    };
    const revisions = dag.axes[0].results![0].revisions;
    expect(revisions.map((x) => x.manifest_sha256)).toEqual([r1.manifest_sha256, r2.manifest_sha256]);
    expect(revisions.map((x) => x.revision)).toEqual([r1.revision, r2.revision]);
    expect(runCli(['result', 'select', `main/report@${r1.revision}`, '--workdir', wd, '--json'], root).code).toBe(0);
  });
});
