import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

// Ticket 13 final smoke: the complete managed create→publish→review→integrate→
// deliver path over ONE fresh v4 workdir's main axis. Every scenario runs the
// public workdir CLI (spawnSync bun against src/cli/workdir.ts) against an
// isolated temp root — the CLI + filesystem seam only. No listening service is
// started and no legacy runtime path is taken: the root is created as version 4
// and stays version 4, every mutation asserts the committed JSON document
// (ok/committed true + operation uuid) and every read asserts exit 0.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const DAG_FILE = 'workdir-dag.yaml';
const README_SRC = '# smoke README\n\nConsumers start here.\n';

interface CliResult { code: number | null; stdout: string; stderr: string }

function runCli(args: string[], cwd: string): CliResult {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 120_000, env: { ...process.env } });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

const jsonDoc = (r: CliResult): Record<string, unknown> => JSON.parse(r.stdout) as Record<string, unknown>;
const sha = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
const dagOf = (wd: string): Record<string, unknown> =>
  parse(readFileSync(join(wd, DAG_FILE), 'utf8')) as Record<string, unknown>;
const OPERATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A committed v4 mutation: ok/committed true with an operation uuid. */
function committed(doc: Record<string, unknown>): void {
  expect(doc).toMatchObject({ ok: true, committed: true });
  expect(String(doc.operation)).toMatch(OPERATION_UUID);
}

/** Run a CLI mutation that must succeed; throw with stderr otherwise. */
function must(args: string[], cwd: string): Record<string, unknown> {
  const r = runCli(args, cwd);
  if (r.code !== 0) throw new Error(`workdir ${args.join(' ')} failed (${r.code}): ${r.stderr}`);
  return jsonDoc(r);
}

describe('ticket-13 final smoke: full managed path on one v4 workdir (CLI+filesystem only)', () => {
  test('create → publish → review → integrate → deliver, doctor reports no blockers', () => {
    // -- 1. create ------------------------------------------------------------
    const root = mkdtempSync(join(tmpdir(), 'workdir-smoke-'));
    const created = must(['new', 'smoke-case', '--project', 'demo', '--root', root, '--json'], root);
    committed(created);
    expect(created).toMatchObject({ ok: true, committed: true, project: 'demo', axis: 'main' });
    const wd = String(created.dir);
    expect(existsSync(wd)).toBe(true);

    // -- 2. steady state: v4 dag, v4 status (no legacy runtime path) ----------
    const dag0 = dagOf(wd) as { version: number };
    expect(dag0.version).toBe(4);
    const status0 = runCli(['status', '--workdir', wd, '--json'], root);
    expect(status0.code).toBe(0);
    expect(jsonDoc(status0)).toMatchObject({ format: 'v4', project: 'demo' });

    // -- 3. producer step with a declared output over written member files ----
    const produce = must(['step', 'new', 'produce', '--axis', 'main', '--workdir', wd, '--json'], root);
    committed(produce);
    expect(produce).toMatchObject({ axis: 'main', step: 'step-00-produce', path: 'axis-1-main/step-00-produce' });
    const REPORT_CSV = 'turbine,energy_mwh\nT1,1200\n';
    const SUMMARY_MD = '# report summary\n';
    const produceOutputs = join(wd, 'axis-1-main', 'step-00-produce', 'outputs');
    mkdirSync(produceOutputs, { recursive: true });
    writeFileSync(join(produceOutputs, 'report.csv'), REPORT_CSV);
    writeFileSync(join(produceOutputs, 'summary.md'), SUMMARY_MD);
    const io = must(['step', 'io', 'main/step-00-produce', '--output', 'report',
      '--members', 'outputs/report.csv;outputs/summary.md', '--workdir', wd, '--json'], root);
    committed(io);

    // -- 4. manual publish → immutable r1 revision with manifest + members ----
    writeFileSync(join(root, 'README-src.md'), README_SRC);
    const reportPub = must(['result', 'publish', '--step', 'main/step-00-produce', '--output', 'report',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    committed(reportPub);
    const reportR1 = String(reportPub.revision);
    expect(reportR1).toMatch(/^r1:sha256:[0-9a-f]{64}$/);
    const reportRevDir = join(wd, 'publications', 'main', 'report', 'revisions', reportR1.replaceAll(':', '-'));
    expect(JSON.parse(readFileSync(join(reportRevDir, 'manifest.json'), 'utf8'))).toMatchObject({ version: 1 });
    expect(readFileSync(join(reportRevDir, 'members', 'outputs', 'report.csv'), 'utf8')).toBe(REPORT_CSV);
    expect(readFileSync(join(reportRevDir, 'members', 'outputs', 'summary.md'), 'utf8')).toBe(SUMMARY_MD);

    // -- 5. explicit integration step: typed handoff + captured fingerprints --
    const assemble = must(['step', 'new', 'assemble', '--axis', 'main', '--workdir', wd, '--json'], root);
    committed(assemble);
    expect(assemble).toMatchObject({ step: 'step-01-assemble', path: 'axis-1-main/step-01-assemble' });
    const use = must(['step', 'io', 'main/step-01-assemble', '--use', 'step-00-produce:report',
      '--workdir', wd, '--json'], root);
    committed(use);
    const capture = must(['step', 'io', 'main/step-01-assemble', '--capture', '--workdir', wd, '--json'], root);
    committed(capture);
    expect(capture).toMatchObject({ captured: 2 });
    const declareFinal = must(['step', 'io', 'main/step-01-assemble', '--output', 'final',
      '--members', 'outputs/final.csv', '--workdir', wd, '--json'], root);
    committed(declareFinal);
    const FINAL_CSV = 'final integrated report\n';
    const assembleOutputs = join(wd, 'axis-1-main', 'step-01-assemble', 'outputs');
    mkdirSync(assembleOutputs, { recursive: true });
    writeFileSync(join(assembleOutputs, 'final.csv'), FINAL_CSV);
    const finalPub = must(['result', 'publish', '--step', 'main/step-01-assemble', '--output', 'final',
      '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
    committed(finalPub);
    const finalR1 = String(finalPub.revision);
    expect(finalR1).toMatch(/^r1:sha256:[0-9a-f]{64}$/);

    // -- 6. review cycle on main/final@finalR1: live copy, intake, resolve ----
    const review = must(['review', 'new', 'main/final', '--workdir', wd, '--json'], root);
    committed(review);
    expect(review).toMatchObject({
      axis: 'main', result: 'final', review: 1, source_revision: finalR1, path: 'reviews/main/final/review-1',
    });
    const liveAbs = join(wd, 'reviews', 'main', 'final', 'review-1', 'live', 'outputs', 'final.csv');
    expect(readFileSync(liveAbs, 'utf8')).toBe(FINAL_CSV);
    const FEEDBACK = 'review feedback: clarify the methodology\n';
    writeFileSync(liveAbs, FEEDBACK);

    const intake = must(['review', 'intake', 'main/final/review-1', '--workdir', wd, '--json'], root);
    committed(intake);
    expect(intake).toMatchObject({
      axis: 'main', result: 'final', review: 1, intake: 1, source_revision: finalR1,
      snapshot: 'intakes/1', state: 'pending',
    });
    // Capture never touched the live bytes and snapshotted the saved feedback.
    expect(readFileSync(liveAbs, 'utf8')).toBe(FEEDBACK);
    const snapshotAbs = join(wd, 'reviews', 'main', 'final', 'review-1', 'intakes', '1', 'outputs', 'final.csv');
    expect(readFileSync(snapshotAbs, 'utf8')).toBe(FEEDBACK);

    const resolve = must(['review', 'resolve', 'main/final/review-1/1',
      '--comment', 'outputs/final.csv=adopt the clarified methodology', '--workdir', wd, '--json'], root);
    committed(resolve);
    expect(resolve).toMatchObject({ state: 'resolved' });
    expect(resolve.dispositions).toEqual([
      { member: 'outputs/final.csv', kind: 'comment', note: 'adopt the clarified methodology' },
    ]);

    // -- 7. integrate: bind the exact published revision on the step ----------
    const integrate = must(['integrate', 'main/step-01-assemble', '--output', 'final', '--revision', finalR1,
      '--workdir', wd, '--json'], root);
    committed(integrate);
    expect(integrate).toMatchObject({ axis: 'main', step: 'step-01-assemble', result: 'final', revision: finalR1 });
    expect(integrate.inputs).toEqual([{
      kind: 'handoff',
      step: 'step-00-produce',
      output: 'report',
      fingerprints: [
        { path: 'axis-1-main/step-00-produce/outputs/report.csv', length: Buffer.byteLength(REPORT_CSV), sha256: sha(REPORT_CSV) },
        { path: 'axis-1-main/step-00-produce/outputs/summary.md', length: Buffer.byteLength(SUMMARY_MD), sha256: sha(SUMMARY_MD) },
      ],
    }]);

    // -- 8. review-required delivery target and managed delivery -------------
    const target = must(['delivery', 'target', 'final', '--result', 'main/final', '--review-required',
      '--workdir', wd, '--json'], root);
    committed(target);
    expect(target.target).toMatchObject({ name: 'final', axis: 'main', result: 'final', review_required: true });

    const deliver = must(['delivery', 'deliver', 'final', '--workdir', wd, '--json'], root);
    committed(deliver);
    expect(deliver).toMatchObject({
      target: 'final', delivery: 1, axis: 'main', result: 'final',
      revision: finalR1, basis: 'current', path: 'deliveries/final/delivery-1',
    });
    expect(deliver.integration).toMatchObject({
      step: 'step-01-assemble', output: { result: 'final', revision: finalR1 },
    });
    // Delivered-member descriptors carry the exact published member hash.
    const delivered = (deliver.members as Array<{ path: string; sha256: string }>)
      .find((m) => m.path === 'outputs/final.csv');
    expect(delivered?.sha256).toBe(sha(FINAL_CSV));
    // Installed bytes are byte-identical to the published revision members.
    const publishedAbs = join(wd, 'publications', 'main', 'final', 'revisions',
      finalR1.replaceAll(':', '-'), 'members', 'outputs', 'final.csv');
    const deliveredAbs = join(wd, 'deliveries', 'final', 'delivery-1', 'outputs', 'final.csv');
    expect(readFileSync(deliveredAbs)).toEqual(readFileSync(publishedAbs));

    // Human-readable output is exercised once; assertions stay on the seam.
    const shown = runCli(['delivery', 'show', 'final', '--workdir', wd], root);
    expect(shown.code).toBe(0);

    // -- 9. root registration in the dag (version still 4) --------------------
    const dag1 = dagOf(wd) as {
      version: number;
      deliveries: Array<Record<string, unknown>>;
    };
    expect(dag1.version).toBe(4);
    expect(dag1.deliveries).toHaveLength(1);
    expect(dag1.deliveries[0]).toMatchObject({
      delivery: 1, target: 'final', axis: 'main', result: 'final',
      revision: finalR1, path: 'deliveries/final/delivery-1',
    });

    // -- 10. root-scope doctor: exit 0, no blocker findings -------------------
    const doctor = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(doctor.code).toBe(0);
    const doctorDoc = jsonDoc(doctor);
    expect(doctorDoc).toMatchObject({ ok: true, scope: 'root', blockers: 0 });
    expect((doctorDoc.findings as Array<{ severity: string }>).filter((f) => f.severity === 'blocker'))
      .toEqual([]);
  }, 180_000);
});
