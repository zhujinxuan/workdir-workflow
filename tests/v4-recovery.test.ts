import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync, type Dirent } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

// Complete orphan recovery (ticket 11, spec §6): every controlled interruption
// lands in exactly one observable artifact class — a private staging orphan, an
// installed-but-unregistered final-path orphan, or a complete committed root —
// and `workdir recover orphans/resume/discard` inventories, completes or
// removes them explicitly. Recovery never modifies registered publications,
// integrations, intakes or deliveries, never overwrites an existing orphan
// path (a never-registered index is reusable only after explicit discard),
// never performs age-based cleanup and never repairs. Every scenario runs the
// public workdir CLI against isolated workdir roots — the CLI + filesystem
// seam only.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const DAG_FILE = 'workdir-dag.yaml';
const README_SRC = '# consumer README\n\nUse these members.\n';

interface CliResult { code: number | null; stdout: string; stderr: string }

function runCli(args: string[], cwd: string, env: Record<string, string> = {}): CliResult {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env } });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-recovery-'));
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
  reason: string;
  required_action: string;
}
const findingsOf = (doc: Record<string, unknown>): Finding[] => (doc.findings ?? []) as Finding[];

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
  as?: string,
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
    ...(as !== undefined ? ['--as', as] : []), '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
  if (pub.code !== 0) throw new Error(`result publish failed: ${pub.stderr}`);
  return String(jsonDoc(pub).revision);
}

/** Two-axis fixture: main publishes `report` r1; the consumer axis `cons`
 *  follows it through intake `src`, publishes `final` r1, registers the exact
 *  integration and the delivery target. */
function recoveryFixture(root: string): { root: string; wd: string; mainR1: string; finalR1: string } {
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
  must(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', wd, '--json'], root);
  must(['delivery', 'target', 'cons-final', '--result', 'cons/final', '--workdir', wd, '--json'], root);
  return { root, wd, mainR1, finalR1 };
}

function newV4(root: string, caseName = 'recovery-e2e'): string {
  const r = runCli(['new', caseName, '--root', root, '--json'], root);
  if (r.code !== 0) throw new Error(`workdir new failed: ${r.stderr}`);
  return String(jsonDoc(r).dir);
}

const revisionsDir = (wd: string, result: string) => join(wd, 'publications', 'main', result, 'revisions');
const orphanTokenOf = (revision: string) => revision.replaceAll(':', '-');

interface OrphanDoc { ok: boolean; count: number; orphans: Array<{ kind: string; path: string; resumable: boolean; discardable: boolean; note: string }> }
const orphansOf = (root: string, wd: string): OrphanDoc => {
  const r = runCli(['recover', 'orphans', '--workdir', wd, '--json'], root);
  if (r.code !== 0) throw new Error(`recover orphans failed (${r.code}): ${r.stderr}`);
  return jsonDoc(r) as unknown as OrphanDoc;
};

/** Hash every registered revision tree + the root dag — the immutability
 *  evidence for "recovery never modifies registered state". */
function registeredFingerprint(wd: string): string {
  const parts: string[] = [readFileSync(join(wd, DAG_FILE), 'utf8')];
  const visit = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) visit(abs);
      else parts.push(`${abs}:${sha(readFileSync(abs))}`);
    }
  };
  visit(join(wd, 'publications'));
  return sha(parts.join('\n'));
}

// ---------------------------------------------------------------------------

describe('controlled interruption: publication outcomes', () => {
  test('death mid-staging leaves a private staging orphan; nothing registers; discard clears it', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    const crashed = runCli(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root,
    { WORKDIR_PUBLISH_CRASH_POINT: 'staging' });
    expect(crashed.code).toBe(90);

    // Registry-last visibility held: only r1 is registered and visible.
    const dag = dagOf(fx.wd) as { axes: Array<{ id: string; results?: Array<{ name: string; revisions: unknown[] }> }> };
    const report = dag.axes.find((a) => a.id === 'main')!.results!.find((r) => r.name === 'report')!;
    expect(report.revisions).toHaveLength(1);
    const tokens = readdirSync(revisionsDir(fx.wd, 'report')).sort();
    expect(tokens.filter((t) => t.startsWith('.staging-'))).toHaveLength(1);
    const staging = join(revisionsDir(fx.wd, 'report'), tokens.find((t) => t.startsWith('.staging-'))!);
    expect(existsSync(join(staging, 'members', 'outputs', 'report.csv'))).toBe(true);
    expect(existsSync(join(staging, 'manifest.json'))).toBe(false); // manifest written last

    // Doctor reports the orphan informationally and repairs nothing.
    const doctor = runCli(['doctor', '--workdir', fx.wd, '--json'], root);
    expect(doctor.code).toBe(0);
    const finding = findingsOf(jsonDoc(doctor)).find((f) => f.code === 'PUBLICATION_UNREGISTERED_DIRECTORY');
    expect(finding?.path).toBe(`publications/main/report/revisions/${tokens.find((t) => t.startsWith('.staging-'))}`);

    // Inventory: staging is not resumable (bytes cannot be proven complete).
    const inv = orphansOf(root, fx.wd);
    expect(inv.count).toBe(1);
    expect(inv.orphans[0]).toMatchObject({ kind: 'publication-staging', resumable: false, discardable: true });

    // Consumers see no revision for it; the re-run publishes r2 beside the orphan.
    const republish = must(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root);
    expect(String(republish.revision).startsWith('r2:sha256:')).toBe(true);
    expect(existsSync(staging)).toBe(true); // no age-based cleanup — the orphan stays

    // Explicit discard is the only removal path.
    const disc = must(['recover', 'discard', `publications/main/report/revisions/${tokens.find((t) => t.startsWith('.staging-'))}`,
      '--workdir', fx.wd, '--json'], root);
    expect(disc).toMatchObject({ ok: true, discarded: true, kind: 'publication-staging' });
    expect(existsSync(staging)).toBe(false);
    expect(orphansOf(root, fx.wd).count).toBe(0);
  }, 90_000);

  test('death after installation leaves an invisible final-path orphan; resume registers it exactly', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    const fingerprintBefore = registeredFingerprint(fx.wd);
    const crashed = runCli(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root,
    { WORKDIR_PUBLISH_CRASH_POINT: 'after-install' });
    expect(crashed.code).toBe(90);
    // A real death leaves the lock behind for recovery.
    expect(existsSync(join(fx.wd, 'workdir.lock'))).toBe(true);

    const tokens = readdirSync(revisionsDir(fx.wd, 'report')).sort();
    expect(tokens).toHaveLength(2); // r1 registered + r2 installed orphan
    const orphanToken = tokens.find((t) => t.startsWith('r2-'))!;
    const orphanRel = `publications/main/report/revisions/${orphanToken}`;
    expect(existsSync(join(fx.wd, ...orphanRel.split('/'), 'manifest.json'))).toBe(true);

    // Consumers cannot see or select it: the registry still names only r1.
    const show = runCli(['result', 'show', 'main/report', '--workdir', fx.wd, '--json'], root);
    expect(show.code).toBe(0);
    const result = (jsonDoc(show) as { result: { revisions: Array<{ revision: string }> } }).result;
    expect(result.revisions.map((r) => r.revision)).toEqual([fx.mainR1]);

    const inv = orphansOf(root, fx.wd);
    expect(inv.count).toBe(1);
    expect(inv.orphans[0]).toMatchObject({ kind: 'publication-revision', path: orphanRel, resumable: true, discardable: true });

    // Resume requires the provenance the manifest deliberately excludes.
    const noProducer = runCli(['recover', 'resume', orphanRel, '--workdir', fx.wd, '--json'], root);
    expect(noProducer.code).toBe(2);
    refused(jsonDoc(noProducer));

    const resumed = must(['recover', 'resume', orphanRel, '--producer', 'main/step-00-produce',
      '--workdir', fx.wd, '--json'], root);
    expect(resumed).toMatchObject({ ok: true, resumed: orphanRel, kind: 'publication-revision' });
    const reg = resumed.registration as { revision: string; manifest_sha256: string; current_revision: string };
    expect(reg.revision).toBe(`r2:sha256:${reg.manifest_sha256}`);
    expect(reg.current_revision).toBe(reg.revision);
    expect(orphanToken).toBe(`${orphanToken.split('-').slice(0, 1)}-sha256-${reg.manifest_sha256}`);

    // The resumed revision is fully visible; r1 bytes stayed untouched.
    expect(registeredFingerprint(fx.wd)).not.toBe(fingerprintBefore); // root gained the registration…
    const showAfter = runCli(['result', 'show', 'main/report', '--workdir', fx.wd, '--json'], root);
    const after = (jsonDoc(showAfter) as { result: { revisions: Array<{ revision: string }> } }).result;
    expect(after.revisions.map((r) => r.revision)).toEqual([fx.mainR1, reg.revision]);
    const r1Dir = join(revisionsDir(fx.wd, 'report'), orphanTokenOf(fx.mainR1));
    expect(readFileSync(join(r1Dir, 'members', 'outputs', 'report.csv'), 'utf8')).toBe('r1-report\n');
    expect(readFileSync(join(r1Dir, 'members', 'outputs', 'summary.md'), 'utf8')).toBe('r1-summary\n');
    expect(orphansOf(root, fx.wd).count).toBe(0);
    // The next CLI mutation quarantined the crashed lock (dead pid).
    expect(existsSync(join(fx.wd, 'workdir.lock'))).toBe(false);
  }, 90_000);

  test('damaged orphan bytes refuse resume; discard frees the never-registered index for reuse', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    const crashed = runCli(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root,
    { WORKDIR_PUBLISH_CRASH_POINT: 'after-install' });
    expect(crashed.code).toBe(90);
    const orphanToken = readdirSync(revisionsDir(fx.wd, 'report')).find((t) => t.startsWith('r2-'))!;
    const orphanRel = `publications/main/report/revisions/${orphanToken}`;
    writeFileSync(join(fx.wd, ...orphanRel.split('/'), 'members', 'outputs', 'report.csv'), 'tampered\n');

    const resume = runCli(['recover', 'resume', orphanRel, '--producer', 'main/step-00-produce',
      '--workdir', fx.wd, '--json'], root);
    expect(resume.code).toBe(2);
    refused(jsonDoc(resume));
    expect(jsonDoc(resume).error).toContain('cannot be revalidated');
    const dag = dagOf(fx.wd) as { axes: Array<{ id: string; results?: Array<{ name: string; revisions: unknown[] }> }> };
    expect(dag.axes.find((a) => a.id === 'main')!.results!.find((r) => r.name === 'report')!.revisions).toHaveLength(1);

    // Explicit discard — and only that — makes the index reusable again.
    must(['recover', 'discard', orphanRel, '--workdir', fx.wd, '--json'], root);
    const republish = must(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root);
    expect(String(republish.revision)).toMatch(/^r2:sha256:[0-9a-f]{64}$/);
  }, 90_000);

  test('resume refuses when the producer precondition no longer holds', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    const crashed = runCli(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root,
    { WORKDIR_PUBLISH_CRASH_POINT: 'after-install' });
    expect(crashed.code).toBe(90);
    const orphanRel = `publications/main/report/revisions/${
      readdirSync(revisionsDir(fx.wd, 'report')).find((t) => t.startsWith('r2-'))!}`;

    must(['step', 'io', 'main/step-00-produce', '--rm-output', 'report', '--workdir', fx.wd, '--json'], root);
    const resume = runCli(['recover', 'resume', orphanRel, '--producer', 'main/step-00-produce',
      '--workdir', fx.wd, '--json'], root);
    expect(resume.code).toBe(2);
    refused(jsonDoc(resume));
    expect(jsonDoc(resume).error).toContain('declares no output');
    expect(existsSync(join(fx.wd, ...orphanRel.split('/'), 'manifest.json'))).toBe(true);
  }, 90_000);

  test('death after registration leaves the complete committed revision — never partial state', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    const crashed = runCli(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root,
    { WORKDIR_PUBLISH_CRASH_POINT: 'after-register' });
    expect(crashed.code).toBe(90);

    const show = runCli(['result', 'show', 'main/report', '--workdir', fx.wd, '--json'], root);
    expect(show.code).toBe(0);
    const result = (jsonDoc(show) as { result: { revisions: Array<{ revision: string }>; current_revision: string } }).result;
    expect(result.revisions).toHaveLength(2);
    expect(result.current_revision).toBe(result.revisions[1].revision);
    expect(orphansOf(root, fx.wd).count).toBe(0);
    // The next publish continues the monotonic indices without reuse.
    const again = must(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root);
    expect(String(again.revision).startsWith('r3:sha256:')).toBe(true);
  }, 90_000);
});

describe('controlled interruption: integration outcomes', () => {
  test('death before registration leaves the output unintegrated and delivery blocked', () => {
    const root = tmp();
    const wd = newV4(root, 'integrate-crash');
    must(['step', 'new', 'produce', '--axis', 'main', '--workdir', wd, '--json'], root);
    publishOutput(root, wd, 'main/step-00-produce', 'axis-1-main/step-00-produce', 'report', {
      'report.csv': 'r1-report\n',
    });
    const axis = must(['axis', 'new', 'cons', '--purpose', 'consumer axis', '--workdir', wd, '--json'], root);
    const consPath = String(axis.path);
    must(['intake', 'add', 'src', '--from', 'main/report', '--axis', 'cons', '--workdir', wd, '--json'], root);
    must(['step', 'new', 'assemble', '--axis', 'cons', '--workdir', wd, '--json'], root);
    must(['step', 'io', 'cons/step-00-assemble', '--use-intake', 'src', '--workdir', wd, '--json'], root);
    publishOutput(root, wd, 'cons/step-00-assemble', `${consPath}/step-00-assemble`, 'final', {
      'final.csv': 'final-r1\n',
    });
    must(['delivery', 'target', 'cons-final', '--result', 'cons/final', '--workdir', wd, '--json'], root);

    const crashed = runCli(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', wd, '--json'], root,
      { WORKDIR_INTEGRATE_CRASH_POINT: 'before-register' });
    expect(crashed.code).toBe(90);

    // The published output is visible but unintegrated: no partial record.
    const dag = dagOf(wd) as { axes: Array<{ steps: Array<{ id: string; integrations?: unknown[] }> }> };
    const assemble = dag.axes.find((a) => a.id === 'cons')!.steps.find((s) => s.id === 'step-00-assemble')!;
    expect(assemble.integrations).toBeUndefined();

    const doctor = runCli(['doctor', '--delivery-target', 'cons-final', '--workdir', wd, '--json'], root);
    expect(doctor.code).toBe(1);
    expect(findingsOf(jsonDoc(doctor)).some((f) => f.code === 'DELIVERY_UNINTEGRATED')).toBe(true);
    const deliver = runCli(['delivery', 'deliver', 'cons-final', '--workdir', wd, '--json'], root);
    expect(deliver.code).toBe(1);
    const dagAfter = dagOf(wd) as { deliveries?: unknown[] };
    expect(dagAfter.deliveries).toBeUndefined();

    // The plain rerun integrates; delivery then proceeds.
    must(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', wd, '--json'], root);
    const deliver2 = must(['delivery', 'deliver', 'cons-final', '--workdir', wd, '--json'], root);
    expect(deliver2).toMatchObject({ committed: true, delivery: 1 });
  }, 90_000);

  test('death after integration registration leaves the exact integration registered', () => {
    const root = tmp();
    const wd = newV4(root, 'integrate-after');
    must(['step', 'new', 'produce', '--axis', 'main', '--workdir', wd, '--json'], root);
    publishOutput(root, wd, 'main/step-00-produce', 'axis-1-main/step-00-produce', 'report', {
      'report.csv': 'r1-report\n',
    });
    const axis = must(['axis', 'new', 'cons', '--purpose', 'consumer axis', '--workdir', wd, '--json'], root);
    const consPath = String(axis.path);
    must(['intake', 'add', 'src', '--from', 'main/report', '--axis', 'cons', '--workdir', wd, '--json'], root);
    must(['step', 'new', 'assemble', '--axis', 'cons', '--workdir', wd, '--json'], root);
    must(['step', 'io', 'cons/step-00-assemble', '--use-intake', 'src', '--workdir', wd, '--json'], root);
    const finalR1 = publishOutput(root, wd, 'cons/step-00-assemble', `${consPath}/step-00-assemble`, 'final', {
      'final.csv': 'final-r1\n',
    });
    const crashed = runCli(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', wd, '--json'], root,
      { WORKDIR_INTEGRATE_CRASH_POINT: 'after-register' });
    expect(crashed.code).toBe(90);
    const dag = dagOf(wd) as { axes: Array<{ steps: Array<{ id: string; integrations?: Array<{ output: { revision: string } }> }> }> };
    const integrations = dag.axes.find((a) => a.id === 'cons')!.steps.find((s) => s.id === 'step-00-assemble')!.integrations;
    expect(integrations?.map((i) => i.output.revision)).toEqual([finalR1]);
    const doctor = runCli(['doctor', '--delivery-target', 'cons-final', '--workdir', wd, '--json'], root);
    // No target registered yet — register one and deliver to prove readiness.
    must(['delivery', 'target', 'cons-final', '--result', 'cons/final', '--workdir', wd, '--json'], root);
    const deliver = must(['delivery', 'deliver', 'cons-final', '--workdir', wd, '--json'], root);
    expect(deliver).toMatchObject({ committed: true, revision: finalR1 });
  }, 90_000);
});

describe('controlled interruption: delivery outcomes', () => {
  test('death mid-staging leaves a staging orphan; re-delivery allocates beside it; discard clears it', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    const crashed = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root,
      { WORKDIR_DELIVER_CRASH_POINT: 'staging' });
    expect(crashed.code).toBe(90);
    expect(dagOf(fx.wd)['deliveries']).toBeUndefined();
    const targetDir = join(fx.wd, 'deliveries', 'cons-final');
    const staging = readdirSync(targetDir).find((d) => d.startsWith('.staging-'))!;
    expect(existsSync(join(targetDir, staging, 'outputs', 'final.csv'))).toBe(true);

    const inv = orphansOf(root, fx.wd);
    expect(inv.orphans.some((o) => o.kind === 'delivery-staging' && o.path === `deliveries/cons-final/${staging}`)).toBe(true);

    // Unrelated operations are not blocked: delivery re-runs as delivery 1.
    const retry = must(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(retry).toMatchObject({ committed: true, delivery: 1 });
    expect(existsSync(join(targetDir, staging))).toBe(true);

    const resume = runCli(['recover', 'resume', `deliveries/cons-final/${staging}`, '--workdir', fx.wd, '--json'], root);
    expect(resume.code).toBe(2);
    refused(jsonDoc(resume));
    must(['recover', 'discard', `deliveries/cons-final/${staging}`, '--workdir', fx.wd, '--json'], root);
    expect(orphansOf(root, fx.wd).count).toBe(0);
  }, 90_000);

  test('interrupted installation: resume registers the orphan bundle with its exact members', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    const crashed = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root,
      { WORKDIR_DELIVER_CRASH_POINT: 'after-install' });
    expect(crashed.code).toBe(4);
    const orphanRel = 'deliveries/cons-final/delivery-1';
    expect(existsSync(join(fx.wd, 'deliveries', 'cons-final', 'delivery-1', 'outputs', 'final.csv'))).toBe(true);

    const inv = orphansOf(root, fx.wd);
    const entry = inv.orphans.find((o) => o.path === orphanRel);
    expect(entry).toMatchObject({ kind: 'delivery-bundle', resumable: true, discardable: true });

    const resumed = must(['recover', 'resume', orphanRel, '--workdir', fx.wd, '--json'], root);
    expect(resumed).toMatchObject({ ok: true, resumed: orphanRel, kind: 'delivery-bundle' });
    const reg = resumed.registration as { delivery: number; revision: string; members: Array<{ path: string; sha256: string }> };
    expect(reg.delivery).toBe(1);
    expect(reg.revision).toBe(fx.finalR1);
    expect(reg.members).toEqual([{ path: 'outputs/final.csv', length: 'final-r1\n'.length, sha256: sha('final-r1\n') }]);

    const dag = dagOf(fx.wd) as { deliveries: Array<{ delivery: number; path: string; target: string }> };
    expect(dag.deliveries.map((d) => d.delivery)).toEqual([1]);
    expect(orphansOf(root, fx.wd).count).toBe(0);
  }, 90_000);

  test('delivery resume refuses when the bundle no longer matches the gated revision', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    const crashed = runCli(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root,
      { WORKDIR_DELIVER_CRASH_POINT: 'after-install' });
    expect(crashed.code).toBe(4);
    // The target moves to a new integrated revision before the resume.
    const path = join(fx.wd, 'axis-2-cons', 'step-00-assemble', 'outputs', 'final.csv');
    writeFileSync(path, 'final-r2\n');
    const pub = runCli(['result', 'publish', '--step', 'cons/step-00-assemble', '--output', 'final',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root);
    if (pub.code !== 0) throw new Error(`result publish failed: ${pub.stderr}`);
    must(['integrate', 'cons/step-00-assemble', '--output', 'final', '--workdir', fx.wd, '--json'], root);

    const resume = runCli(['recover', 'resume', 'deliveries/cons-final/delivery-1', '--workdir', fx.wd, '--json'], root);
    expect(resume.code).toBe(2);
    refused(jsonDoc(resume));
    expect(jsonDoc(resume).error).toContain('no longer match');
    const dag = dagOf(fx.wd) as { deliveries?: unknown[] };
    expect(dag.deliveries).toBeUndefined();
    // Discard remains available; the retry delivers the new revision.
    must(['recover', 'discard', 'deliveries/cons-final/delivery-1', '--workdir', fx.wd, '--json'], root);
    const retry = must(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(retry).toMatchObject({ committed: true, delivery: 1 });
  }, 90_000);
});

describe('controlled interruption: conversion journal outcomes', () => {
  test('an interrupted conversion journals as retained evidence; recovery is v4-only and convert resumes', () => {
    const root = tmp();
    const wd = newV4(root, 'convert-crash');
    // A legacy v3 root is what `convert` operates on: `new` claims the dated
    // directory, then the dag is rewritten to the v3 shape (same seam as the
    // migration-safety suites).
    writeFileSync(join(wd, 'workdir-dag.yaml'), `version: 3\nworkdir: ${wd.split(/[\\/]/).pop()}\nsteps: []\n`);
    // `new-step` is the legacy v3 step mutation — `step new` is v4-only and
    // refuses the legacy root this conversion starts from.
    must(['new-step', 'produce', '--workdir', wd, '--json'], root);
    const crashed = runCli(['convert', '--workdir', wd, '--json'], root, { WORKDIR_CONVERT_CRASH: 'before-commit' });
    expect(crashed.code).toBe(90);
    const journal = JSON.parse(readFileSync(join(wd, 'workdir-convert-journal', 'journal.json'), 'utf8')) as { state: string };
    expect(journal.state).toBe('candidate');

    // Recovery is v4-only (ADR-0008, ticket 14): on the legacy root every
    // recover form refuses with the conversion instruction — it never
    // inventories journals, and journals are never runtime-read anywhere.
    const orphans = runCli(['recover', 'orphans', '--workdir', wd, '--json'], root);
    expect(orphans.code).toBe(2);
    refused(jsonDoc(orphans));
    expect(jsonDoc(orphans).error).toContain('workdir convert');
    const discard = runCli(['recover', 'discard', 'workdir-convert-journal', '--workdir', wd, '--json'], root);
    expect(discard.code).toBe(2);
    refused(jsonDoc(discard));

    // The resume path is `workdir convert` alone; the journal stays retained.
    const converted = must(['convert', '--workdir', wd, '--json'], root);
    expect(converted).toMatchObject({ ok: true, action: 'converted', axis: 'main' });
    expect(existsSync(join(wd, 'workdir-convert-journal', 'journal.json'))).toBe(true);

    // On the now-v4 root the journal is retained evidence, never listed as an
    // orphan and never read: `recover orphans` reports no journal entry.
    const v4Inv = must(['recover', 'orphans', '--workdir', wd, '--json'], root);
    expect((v4Inv.orphans as Array<{ kind: string }>).some((o) => o.kind === 'conversion-journal')).toBe(false);
    expect(v4Inv.count).toBe(0);
    // Re-running convert on the committed root observes already-converted.
    const again = must(['convert', '--workdir', wd, '--json'], root);
    expect(again).toMatchObject({ ok: true, action: 'already-converted' });
  }, 90_000);
});

describe('review and intake orphan resume', () => {
  test('an interrupted review creation resumes with the explicit source revision', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    // Plant the review instance exactly as an interrupted `review new` leaves it:
    // a complete live/ copy installed at the final path, never registered.
    const orphanRel = 'reviews/main/report/review-1';
    const liveDir = join(fx.wd, 'reviews', 'main', 'report', 'review-1', 'live');
    mkdirSync(join(liveDir, 'outputs'), { recursive: true });
    writeFileSync(join(liveDir, 'outputs', 'report.csv'), 'r1-report\n');
    writeFileSync(join(liveDir, 'outputs', 'summary.md'), 'r1-summary\n');

    const inv = orphansOf(root, fx.wd);
    expect(inv.orphans.find((o) => o.path === orphanRel))
      .toMatchObject({ kind: 'review-instance', resumable: true, discardable: true });

    const noRev = runCli(['recover', 'resume', orphanRel, '--workdir', fx.wd, '--json'], root);
    expect(noRev.code).toBe(2);
    refused(jsonDoc(noRev));

    const wrongRev = runCli(['recover', 'resume', orphanRel, '--revision', 'r9:sha256:' + '0'.repeat(64),
      '--workdir', fx.wd, '--json'], root);
    expect(wrongRev.code).toBe(2);
    refused(jsonDoc(wrongRev));

    const resumed = must(['recover', 'resume', orphanRel, '--revision', fx.mainR1, '--workdir', fx.wd, '--json'], root);
    expect(resumed).toMatchObject({ ok: true, resumed: orphanRel, kind: 'review-instance' });
    const show = runCli(['review', 'show', 'main/report', '--workdir', fx.wd, '--json'], root);
    expect(show.code).toBe(0);
    const reviews = (jsonDoc(show) as { reviews: Array<{ review: number; source_revision: string }> }).reviews;
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ review: 1, source_revision: fx.mainR1 });
    expect(orphansOf(root, fx.wd).count).toBe(0);
  }, 90_000);

  test('an interrupted intake snapshot resumes as a pending intake and blocks review_required delivery', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    // The review_required target points at the integrable result (cons/final):
    // the review must bind the exact revision delivery would select.
    must(['review', 'new', 'cons/final', '--workdir', fx.wd, '--json'], root);
    must(['delivery', 'target', 'revreq', '--result', 'cons/final', '--review-required', '--workdir', fx.wd, '--json'], root);

    // Plant the snapshot exactly as an interrupted capture leaves it: complete
    // staged bytes installed at intakes/<n>, no intake record registered.
    const orphanRel = 'reviews/cons/final/review-1/intakes/1';
    const snapDir = join(fx.wd, ...orphanRel.split('/'));
    mkdirSync(join(snapDir, 'outputs'), { recursive: true });
    writeFileSync(join(snapDir, 'outputs', 'final.csv'), 'final-r1\n');

    const inv = orphansOf(root, fx.wd);
    expect(inv.orphans.find((o) => o.path === orphanRel))
      .toMatchObject({ kind: 'intake-snapshot', resumable: true, discardable: true });

    const resumed = must(['recover', 'resume', orphanRel, '--workdir', fx.wd, '--json'], root);
    expect(resumed).toMatchObject({ ok: true, resumed: orphanRel, kind: 'intake-snapshot' });

    // The resumed intake is a real pending intake: review_required delivery blocks on it.
    const blocked = runCli(['doctor', '--delivery-target', 'revreq', '--workdir', fx.wd, '--json'], root);
    expect(blocked.code).toBe(1);
    const reviewBlocker = findingsOf(jsonDoc(blocked)).find((f) => f.code === 'DELIVERY_REVIEW_UNRESOLVED');
    expect(reviewBlocker?.actual).toContain('review-1/1 (pending)');
    const deliver = runCli(['delivery', 'deliver', 'revreq', '--workdir', fx.wd, '--json'], root);
    expect(deliver.code).toBe(1);

    must(['review', 'resolve', 'cons/final/review-1/1', '--workdir', fx.wd, '--json'], root);
    const ready = must(['delivery', 'deliver', 'revreq', '--workdir', fx.wd, '--json'], root);
    expect(ready).toMatchObject({ committed: true, revision: fx.finalR1 });
  }, 90_000);
});

describe('recovery boundaries', () => {
  test('registered artifacts refuse resume and discard; recovery never modifies registered state', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    const r1Token = orphanTokenOf(fx.mainR1);
    const registeredRel = `publications/main/report/revisions/${r1Token}`;
    const fingerprint = registeredFingerprint(fx.wd);

    const discard = runCli(['recover', 'discard', registeredRel, '--workdir', fx.wd, '--json'], root);
    expect(discard.code).toBe(2);
    refused(jsonDoc(discard));
    const resume = runCli(['recover', 'resume', registeredRel, '--producer', 'main/step-00-produce',
      '--workdir', fx.wd, '--json'], root);
    expect(resume.code).toBe(2);
    refused(jsonDoc(resume));
    expect(jsonDoc(resume).error).toContain('not an unregistered orphan path');

    // Read-only recovery leaves every registered byte and the root untouched.
    must(['recover', 'orphans', '--workdir', fx.wd, '--json'], root);
    expect(registeredFingerprint(fx.wd)).toBe(fingerprint);
    expect(existsSync(join(fx.wd, ...registeredRel.split('/'), 'manifest.json'))).toBe(true);
  }, 90_000);

  test('no age-based cleanup: old orphans stay inventoried and untouched', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    const crashed = runCli(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root,
    { WORKDIR_PUBLISH_CRASH_POINT: 'after-install' });
    expect(crashed.code).toBe(90);
    const orphanToken = readdirSync(revisionsDir(fx.wd, 'report')).find((t) => t.startsWith('r2-'))!;
    const orphanAbs = join(revisionsDir(fx.wd, 'report'), orphanToken);
    utimesSync(orphanAbs, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));

    must(['recover', 'orphans', '--workdir', fx.wd, '--json'], root);
    must(['recover', 'orphans', '--workdir', fx.wd, '--json'], root);
    expect(existsSync(join(orphanAbs, 'manifest.json'))).toBe(true);
    expect(orphansOf(root, fx.wd).orphans.some((o) => o.path.endsWith(orphanToken))).toBe(true);
    rmSync(orphanAbs, { recursive: true, force: true }); // fixture cleanup only
  }, 90_000);

  test('orphans never block unrelated operations and are never overwritten by allocation', () => {
    const root = tmp();
    const fx = recoveryFixture(root);
    // A genuine r2-shaped final orphan comes from a real interrupted publish —
    // its token carries the exact manifest hash the retry would take.
    const crashed = runCli(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root,
    { WORKDIR_PUBLISH_CRASH_POINT: 'after-install' });
    expect(crashed.code).toBe(90);
    const finalOrphanToken = readdirSync(revisionsDir(fx.wd, 'report')).find((t) => t.startsWith('r2-'))!;
    const finalOrphan = join(revisionsDir(fx.wd, 'report'), finalOrphanToken);
    // Plus one private staging orphan and one delivery staging orphan.
    const stagingDir = join(revisionsDir(fx.wd, 'report'), '.staging-00000000-0000-4000-8000-000000000000');
    mkdirSync(join(stagingDir, 'members'), { recursive: true });
    writeFileSync(join(stagingDir, 'members', 'junk.csv'), 'partial\n');
    const delStaging = join(fx.wd, 'deliveries', 'cons-final', '.staging-11111111-1111-4111-8111-111111111111');
    mkdirSync(delStaging, { recursive: true });
    writeFileSync(join(delStaging, 'partial.csv'), 'partial\n');

    // Unrelated operations all commit while the orphans sit there.
    must(['step', 'status', 'main/step-00-produce', 'done', '--workdir', fx.wd, '--json'], root);
    const del = must(['delivery', 'deliver', 'cons-final', '--workdir', fx.wd, '--json'], root);
    expect(del).toMatchObject({ committed: true, delivery: 1 });
    const pub = must(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', fx.wd, '--json'], root);
    // Publication allocation skips the existing final path — index 2 is never
    // taken while the r2-shaped orphan directory exists.
    expect(String(pub.revision).startsWith('r3:sha256:')).toBe(true);

    // The orphans survived byte-identically.
    expect(existsSync(join(finalOrphan, 'manifest.json'))).toBe(true);
    expect(readFileSync(join(stagingDir, 'members', 'junk.csv'), 'utf8')).toBe('partial\n');
    expect(readFileSync(join(delStaging, 'partial.csv'), 'utf8')).toBe('partial\n');
    expect(orphansOf(root, fx.wd).count).toBe(3);
  }, 90_000);
});

// ---------------------------------------------------------------------------
// Import orphans (ticket 14): atomic staged install, inventory, resume, discard
// ---------------------------------------------------------------------------

describe('interrupted import orphans', () => {
  /** A minimal source workdir: dag marker + one step with an outputs/ unit. */
  function importSource(dir: string, name: string, data: string): string {
    const src = join(dir, name);
    mkdirSync(join(src, 'step-00-raw', 'outputs'), { recursive: true });
    writeFileSync(join(src, 'workdir-dag.yaml'), `version: 3\nworkdir: ${name}\nsteps: []\n`);
    writeFileSync(join(src, 'step-00-raw', 'outputs', 'data.csv'), data);
    return src;
  }

  test('a crash before installation leaves a resumable staging orphan; nothing lands at the final path', () => {
    const root = tmp();
    const wd = newV4(root, 'import-crash');
    must(['step', 'new', 'raw-load', '--axis', 'main', '--workdir', wd, '--json'], root);
    const srcRoot = tmp();
    importSource(srcRoot, 'src-wd', 'payload-a\n');

    const crashed = runCli(['import', join(srcRoot, 'src-wd'), 'step-00-raw', '--workdir', wd, '--json'], root,
      { WORKDIR_IMPORT_CRASH_POINT: 'before-install' });
    expect(crashed.code).toBe(90);

    // The final path never received partial bytes; a private staging shell
    // with the completeness manifest is the only artifact.
    const destRel = 'axis-1-main/step-00-raw-load/imported/src-wd/step-00-raw';
    expect(existsSync(join(wd, ...destRel.split('/')))).toBe(false);
    const inv = orphansOf(root, wd);
    const staging = inv.orphans.find((o) => o.kind === 'import-staging');
    expect(staging).toBeDefined();
    expect(String(staging!.path)).toContain('imported/.staging-');
    expect(staging!.resumable).toBe(true);

    // Resume completes the original operation: bytes install, provenance lands.
    const resumed = must(['recover', 'resume', String(staging!.path), '--workdir', wd, '--json'], root);
    expect(resumed).toMatchObject({ ok: true, kind: 'import-staging' });
    expect(readFileSync(join(wd, ...destRel.split('/'), 'outputs', 'data.csv'), 'utf8')).toBe('payload-a\n');
    const dag = dagOf(wd) as { axes: Array<{ steps: Array<{ imported_from?: Array<Record<string, string>> }> }> };
    const edges = dag.axes[0].steps[0].imported_from ?? [];
    expect(edges).toEqual([{ workdir: 'src-wd', step: 'step-00-raw', path: 'outputs/data.csv', copied_at: expect.any(String) }]);
    expect(orphansOf(root, wd).count).toBe(0);

    // The registered destination is never overwritten: a re-import refuses.
    writeFileSync(join(srcRoot, 'src-wd', 'step-00-raw', 'outputs', 'data.csv'), 'payload-b\n');
    const again = runCli(['import', join(srcRoot, 'src-wd'), 'step-00-raw', '--workdir', wd, '--json'], root);
    expect(again.code).toBe(2);
    refused(jsonDoc(again));
    expect(readFileSync(join(wd, ...destRel.split('/'), 'outputs', 'data.csv'), 'utf8')).toBe('payload-a\n');
  }, 90_000);

  test('a crash after installation leaves a complete unprovenanced tree, resumable via its manifest', () => {
    const root = tmp();
    const wd = newV4(root, 'import-crash-2');
    must(['step', 'new', 'raw-load', '--axis', 'main', '--workdir', wd, '--json'], root);
    const srcRoot = tmp();
    importSource(srcRoot, 'src-wd', 'payload-c\n');

    const crashed = runCli(['import', join(srcRoot, 'src-wd'), 'step-00-raw', '--workdir', wd, '--json'], root,
      { WORKDIR_IMPORT_CRASH_POINT: 'after-install' });
    expect(crashed.code).toBe(90);

    // Complete bytes at the final path, zero provenance in the root: the
    // invisible final-path orphan class (consumer-invisible, doctor-reported).
    const destRel = 'axis-1-main/step-00-raw-load/imported/src-wd/step-00-raw';
    expect(readFileSync(join(wd, ...destRel.split('/'), 'outputs', 'data.csv'), 'utf8')).toBe('payload-c\n');
    const dag = dagOf(wd) as { axes: Array<{ steps: Array<{ imported_from?: unknown[] }> }> };
    expect(dag.axes[0].steps[0].imported_from).toBeUndefined();

    const inv = orphansOf(root, wd);
    const installed = inv.orphans.find((o) => o.path === destRel);
    expect(installed).toMatchObject({ kind: 'import-installation', resumable: true, discardable: true });

    // Resume through the destination path correlates the staging manifest,
    // revalidates every byte, registers the provenance edges and cleans up.
    const resumed = must(['recover', 'resume', destRel, '--workdir', wd, '--json'], root);
    expect(resumed).toMatchObject({ ok: true, kind: 'import-staging' });
    const dag2 = dagOf(wd) as { axes: Array<{ steps: Array<{ imported_from?: Array<Record<string, string>> }> }> };
    expect(dag2.axes[0].steps[0].imported_from).toHaveLength(1);
    expect(orphansOf(root, wd).count).toBe(0);
  }, 90_000);

  test('an unprovenanced tree without a correlated manifest is discard-only', () => {
    const root = tmp();
    const wd = newV4(root, 'import-crash-3');
    must(['step', 'new', 'raw-load', '--axis', 'main', '--workdir', wd, '--json'], root);
    // Plant exactly what a crash-with-lost-staging leaves: the tree, no shell.
    const destRel = 'axis-1-main/step-00-raw-load/imported/src-wd/step-00-raw';
    mkdirSync(join(wd, ...destRel.split('/'), 'outputs'), { recursive: true });
    writeFileSync(join(wd, ...destRel.split('/'), 'outputs', 'data.csv'), 'orphan\n');

    const inv = orphansOf(root, wd);
    expect(inv.orphans.find((o) => o.path === destRel))
      .toMatchObject({ kind: 'import-installation', resumable: false, discardable: true });

    const resume = runCli(['recover', 'resume', destRel, '--workdir', wd, '--json'], root);
    expect(resume.code).toBe(2);
    refused(jsonDoc(resume));

    const discard = must(['recover', 'discard', destRel, '--workdir', wd, '--json'], root);
    expect(discard).toMatchObject({ ok: true, kind: 'import-installation' });
    expect(existsSync(join(wd, ...destRel.split('/')))).toBe(false);
    expect(orphansOf(root, wd).count).toBe(0);
  }, 90_000);
});
