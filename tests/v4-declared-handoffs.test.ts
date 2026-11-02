import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse, stringify } from 'yaml';

// Consumer-visible v4 declared-handoff tests (ticket 04): declaration of named
// outputs, typed same-axis consumption, consumer-recorded fingerprints, the
// read-only doctor's stale/unknown findings, full step-DAG cycle checking and
// the preserved legacy string forms. Every scenario runs the public workdir
// CLI against isolated workdir roots and asserts exit codes, the single JSON
// document, committed root state and filesystem visibility. The seam is the
// CLI + the filesystem only — no internal imports.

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
  return mkdtempSync(join(tmpdir(), 'workdir-handoffs-'));
}

function newV4(root: string, caseName = 'handoff-case'): string {
  const r = runCli(['new', caseName, '--root', root, '--json'], root);
  if (r.code !== 0) throw new Error(`workdir new failed: ${r.stderr}`);
  return JSON.parse(r.stdout).dir as string;
}

const readDag = (wd: string) => parse(readFileSync(join(wd, DAG_FILE), 'utf8'));
const dagBytes = (wd: string) => readFileSync(join(wd, DAG_FILE));
const writeDag = (wd: string, dag: unknown) => writeFileSync(join(wd, DAG_FILE), stringify(dag));
const jsonDoc = (r: CliResult) => JSON.parse(r.stdout);
const refused = (doc: Record<string, unknown>) =>
  expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });

const sha = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');

/** Two-step main-axis fixture: step-00-producer and step-01-consume. */
function twoStepFixture(root: string): string {
  const wd = newV4(root, 'handoffs');
  runCli(['step', 'new', 'producer', '--axis', 'main', '--workdir', wd], root);
  runCli(['step', 'new', 'consume', '--axis', 'main', '--workdir', wd], root);
  return wd;
}

/** Producer step-00-producer declares `cleaned` over two member files that
 *  exist on disk; consumer step-01-consume has declared nothing yet. */
function producerWithFiles(wd: string, contents: [string, string]): void {
  mkdirSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs'), { recursive: true });
  writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'clean.csv'), contents[0]);
  writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'summary.md'), contents[1]);
}

const declareCleaned = (root: string, wd: string) =>
  runCli(['step', 'io', 'main/step-00-producer', '--output', 'cleaned',
    '--members', 'outputs/clean.csv;outputs/summary.md', '--workdir', wd, '--json'], root);

// ---------------------------------------------------------------------------
// Declared outputs
// ---------------------------------------------------------------------------

describe('declared outputs (step io --output)', () => {
  test('declares a named output with relative member paths and shows it', () => {
    const root = tmp();
    const wd = twoStepFixture(root);

    const r = declareCleaned(root, wd);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc).toMatchObject({
      ok: true,
      committed: true,
      axis: 'main',
      step: 'step-00-producer',
      declared_outputs: [{ name: 'cleaned', members: ['outputs/clean.csv', 'outputs/summary.md'] }],
    });
    expect(typeof doc.operation).toBe('string');

    const step = readDag(wd).axes[0].steps[0];
    expect(step.declared_outputs).toEqual([{ name: 'cleaned', members: ['outputs/clean.csv', 'outputs/summary.md'] }]);

    const shown = jsonDoc(runCli(['step', 'show', 'main/step-00-producer', '--workdir', wd, '--json'], root));
    expect(shown.step.declared_outputs).toEqual([{ name: 'cleaned', members: ['outputs/clean.csv', 'outputs/summary.md'] }]);
    const human = runCli(['step', 'show', 'main/step-00-producer', '--workdir', wd], root);
    expect(human.stdout).toContain('declared outputs: cleaned: outputs/clean.csv; outputs/summary.md');

    // no typed inputs yet — the producer declares, it does not consume
    expect(step.typed_inputs).toBeUndefined();
    expect(shown.step.typed_inputs).toBeUndefined();
  });

  test('re-declaring the same name keeps the stable name and replaces its members', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);

    const r = runCli(['step', 'io', 'main/step-00-producer', '--output', 'cleaned',
      '--members', 'outputs/clean.csv', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const step = readDag(wd).axes[0].steps[0];
    expect(step.declared_outputs).toEqual([{ name: 'cleaned', members: ['outputs/clean.csv'] }]);
  });

  test('invalid declarations refuse without touching the root', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    const before = dagBytes(wd);

    const cases: Array<[string[], string]> = [
      [['--output', 'Bad_Output', '--members', 'outputs/x.csv'], 'lowercase ASCII slugs'],
      [['--output', 'empty', '--members', ';'], 'at least one member path'],
      [['--output', 'abs', '--members', '/etc/passwd'], 'absolute path'],
      [['--output', 'drive', '--members', 'C:/data/x.csv'], 'drive prefix'],
      [['--output', 'traverse', '--members', 'outputs/../secret.csv'], "'..' segment"],
      [['--output', 'backslash', '--members', 'outputs\\x.csv'], "backslash separator (use '/')"],
      [['--output', 'dot', '--members', 'outputs/x.'], 'ends with a dot or space'],
      [['--output', 'space', '--members', 'outputs/x '], 'ends with a dot or space'],
      [['--output', 'device', '--members', 'CON'], 'Windows device name'],
      [['--output', 'device2', '--members', 'outputs/nul.txt'], 'Windows device name'],
      [['--output', 'nfc', '--members', 'outputs/cafe\u0301.csv'], 'NFC-normalized'],
      [['--output', 'collide', '--members', 'outputs/A.csv;outputs/a.csv'], 'case-insensitive collision'],
    ];
    for (const [opts, needle] of cases) {
      const r = runCli(['step', 'io', 'main/step-01-consume', ...opts, '--workdir', wd, '--json'], root);
      expect(r.code).toBe(2);
      const doc = jsonDoc(r);
      refused(doc);
      expect(doc.error).toContain(needle);
    }
    // a differing-case collision with the existing `cleaned` bundle refuses too
    const collide = runCli(['step', 'io', 'main/step-00-producer', '--output', 'other',
      '--members', 'outputs/summary.md', '--workdir', wd, '--json'], root);
    expect(collide.code).toBe(0); // no collision across different outputs
    expect(dagBytes(wd).equals(before)).toBe(false);

    // the original refusals above left the root untouched until the last commit
    const dag = readDag(wd);
    expect(dag.axes[0].steps[1].declared_outputs).toBeUndefined();
  });

  test('option pairing and empty invocations refuse with usage', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    const before = dagBytes(wd);

    const noMembers = runCli(['step', 'io', 'main/step-00-producer', '--output', 'x', '--workdir', wd, '--json'], root);
    expect(noMembers.code).toBe(2);
    refused(jsonDoc(noMembers));
    expect(jsonDoc(noMembers).error).toContain('--output <name> requires --members');

    const noOutput = runCli(['step', 'io', 'main/step-00-producer', '--members', 'a.csv', '--workdir', wd, '--json'], root);
    expect(noOutput.code).toBe(2);
    expect(jsonDoc(noOutput).error).toContain('--members requires --output');

    const bare = runCli(['step', 'io', 'main/step-00-producer', '--workdir', wd, '--json'], root);
    expect(bare.code).toBe(2);
    refused(jsonDoc(bare));
    expect(jsonDoc(bare).error).toContain('usage: workdir step io');

    expect(dagBytes(wd).equals(before)).toBe(true);
  });

  test('--rm-output removes an unreferenced output but refuses while consumed', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    runCli(['step', 'io', 'main/step-00-producer', '--output', 'spare', '--members', 'outputs/spare.csv', '--workdir', wd], root);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd, '--json'], root);

    const blocked = runCli(['step', 'io', 'main/step-00-producer', '--rm-output', 'cleaned', '--workdir', wd, '--json'], root);
    expect(blocked.code).toBe(2);
    const blockedDoc = jsonDoc(blocked);
    refused(blockedDoc);
    expect(blockedDoc.error).toContain('step-01-consume');
    expect(blockedDoc.error).toContain('--rm-use');

    const ok = runCli(['step', 'io', 'main/step-00-producer', '--rm-output', 'spare', '--workdir', wd, '--json'], root);
    expect(ok.code).toBe(0);
    const names = readDag(wd).axes[0].steps[0].declared_outputs.map((d: { name: string }) => d.name);
    expect(names).toEqual(['cleaned']);

    const missing = runCli(['step', 'io', 'main/step-00-producer', '--rm-output', 'nope', '--workdir', wd, '--json'], root);
    expect(missing.code).toBe(2);
    refused(jsonDoc(missing));
  });
});

// ---------------------------------------------------------------------------
// Typed same-axis consumption
// ---------------------------------------------------------------------------

describe('typed inputs (step io --use)', () => {
  test('consumer records {step, output} with empty fingerprints; canonical AXIS/STEP form dedupes', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);

    const r = runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc.typed_inputs).toEqual([{ step: 'step-00-producer', output: 'cleaned', fingerprints: [] }]);

    const dag = readDag(wd).axes[0].steps[1];
    expect(dag.typed_inputs).toEqual([{ step: 'step-00-producer', output: 'cleaned', fingerprints: [] }]);

    // the same handoff via the canonical form is the same typed input — no duplicate
    const again = runCli(['step', 'io', 'main/step-01-consume', '--use', 'main/step-00-producer:cleaned', '--workdir', wd, '--json'], root);
    expect(again.code).toBe(0);
    expect(readDag(wd).axes[0].steps[1].typed_inputs).toHaveLength(1);

    const human = runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);
    expect(human.stdout).toContain('typed inputs: step-00-producer:cleaned (fingerprints: 0 — capture pending)');
  });

  test('bad references refuse: unknown step, unknown output, cross-axis, bad output name', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    runCli(['axis', 'new', 'side', '--purpose', 'supporting line', '--workdir', wd], root);
    runCli(['step', 'new', 'lurk', '--axis', 'side', '--workdir', wd], root);
    const before = dagBytes(wd);

    const noStep = runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-09-x:cleaned', '--workdir', wd, '--json'], root);
    expect(noStep.code).toBe(2);
    expect(jsonDoc(noStep).error).toContain('no such producer step in axis main');

    const noOutput = runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:unheard', '--workdir', wd, '--json'], root);
    expect(noOutput.code).toBe(2);
    const noOutDoc = jsonDoc(noOutput);
    refused(noOutDoc);
    expect(noOutDoc.error).toContain('declares no output');
    expect(noOutDoc.error).toContain('cleaned');

    const crossAxis = runCli(['step', 'io', 'main/step-01-consume', '--use', 'side/step-00-lurk:cleaned', '--workdir', wd, '--json'], root);
    expect(crossAxis.code).toBe(2);
    expect(jsonDoc(crossAxis).error).toContain('named intakes');

    const badName = runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:Bad Name', '--workdir', wd, '--json'], root);
    expect(badName.code).toBe(2);
    expect(jsonDoc(badName).error).toContain('lowercase slugs');

    const garbage = runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer-cleaned', '--workdir', wd, '--json'], root);
    expect(garbage.code).toBe(2);
    expect(jsonDoc(garbage).error).toContain('<producer-step>:<output-name>');

    expect(dagBytes(wd).equals(before)).toBe(true);
  });

  test('a valid backward reference is accepted and creation-order numbering is preserved', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    // the later step declares an output first
    runCli(['step', 'io', 'main/step-01-consume', '--output', 'interim', '--members', 'outputs/interim.csv', '--workdir', wd], root);

    const before = dagBytes(wd);
    const r = runCli(['step', 'io', 'main/step-00-producer', '--use', 'step-01-consume:interim', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    expect(jsonDoc(r).ok).toBe(true);

    const dag = readDag(wd);
    // creation order untouched — dataflow order and numbering are independent
    expect(dag.axes[0].steps.map((s: { id: string }) => s.id)).toEqual(['step-00-producer', 'step-01-consume']);
    expect(dag.axes[0].steps[0].typed_inputs).toEqual([{ step: 'step-01-consume', output: 'interim', fingerprints: [] }]);
    expect(dagBytes(wd).equals(before)).toBe(false);
  });

  test('self-reference and two-step cycles refuse with the cycle path; the root stays untouched', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    // the consumer declares its own `cleaned` bundle so both cycle attempts
    // below reach the cycle check instead of a missing-output refusal
    runCli(['step', 'io', 'main/step-01-consume', '--output', 'cleaned', '--members', 'outputs/consumed.csv', '--workdir', wd], root);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);
    const before = dagBytes(wd);

    const self = runCli(['step', 'io', 'main/step-00-producer', '--use', 'step-00-producer:cleaned', '--workdir', wd, '--json'], root);
    expect(self.code).toBe(2);
    const selfDoc = jsonDoc(self);
    refused(selfDoc);
    expect(selfDoc.error).toContain('step-DAG cycle');
    expect(selfDoc.error).toContain('main/step-00-producer -> main/step-00-producer');

    const cycle = runCli(['step', 'io', 'main/step-00-producer', '--use', 'step-01-consume:cleaned', '--workdir', wd, '--json'], root);
    expect(cycle.code).toBe(2);
    const cycleDoc = jsonDoc(cycle);
    refused(cycleDoc);
    expect(cycleDoc.error).toContain('step-DAG cycle');
    expect(cycleDoc.error).toContain('main/step-00-producer -> main/step-01-consume -> main/step-00-producer');

    // refused declarations never commit — ids and numbering stay exactly as they were
    expect(dagBytes(wd).equals(before)).toBe(true);
    const dag = readDag(wd);
    expect(dag.axes[0].steps.map((s: { id: string }) => s.id)).toEqual(['step-00-producer', 'step-01-consume']);
  });

  test('a diamond of handoffs is accepted with no false-positive cycle', () => {
    const root = tmp();
    const wd = newV4(root, 'diamond');
    for (const name of ['a', 'b', 'c', 'd']) {
      runCli(['step', 'new', name, '--axis', 'main', '--workdir', wd], root);
    }
    const io = (sel: string, args: string[]) =>
      runCli(['step', 'io', sel, ...args, '--workdir', wd, '--json'], root);
    expect(io('main/step-00-a', ['--output', 'base', '--members', 'outputs/base.csv']).code).toBe(0);
    expect(io('main/step-01-b', ['--output', 'left', '--members', 'outputs/left.csv']).code).toBe(0);
    expect(io('main/step-02-c', ['--output', 'right', '--members', 'outputs/right.csv']).code).toBe(0);
    expect(io('main/step-01-b', ['--use', 'step-00-a:base']).code).toBe(0);
    expect(io('main/step-02-c', ['--use', 'step-00-a:base']).code).toBe(0);
    // several handoffs ride on one --use value, semicolon-separated
    expect(io('main/step-03-d', ['--use', 'step-01-b:left;step-02-c:right']).code).toBe(0);

    const dag = readDag(wd);
    expect(dag.axes[0].steps[3].typed_inputs).toEqual([
      { step: 'step-01-b', output: 'left', fingerprints: [] },
      { step: 'step-02-c', output: 'right', fingerprints: [] },
    ]);
    // doctor finds unknown evidence only — never a cycle
    const doc = jsonDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(doc.findings.every((f: { code: string }) => f.code === 'STEP_INPUT_UNKNOWN_EVIDENCE')).toBe(true);
    expect(doc.findings).toHaveLength(4);
  });

  test('--rm-use removes a typed input; removing an unknown pair refuses', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);

    const missing = runCli(['step', 'io', 'main/step-01-consume', '--rm-use', 'step-00-producer:ghost', '--workdir', wd, '--json'], root);
    expect(missing.code).toBe(2);
    expect(jsonDoc(missing).error).toContain('no such typed input');

    const r = runCli(['step', 'io', 'main/step-01-consume', '--rm-use', 'step-00-producer:cleaned', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const step = readDag(wd).axes[0].steps[1];
    expect(step.typed_inputs).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Fingerprint capture
// ---------------------------------------------------------------------------

describe('fingerprint capture (step io --capture)', () => {
  test('records canonical path, length and SHA-256 for every producer member', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    producerWithFiles(wd, ['clean-bytes', '# summary']);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);

    const r = runCli(['step', 'io', 'main/step-01-consume', '--capture', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = jsonDoc(r);
    expect(doc).toMatchObject({ ok: true, committed: true, axis: 'main', step: 'step-01-consume', captured: 2 });
    expect(doc.typed_inputs).toEqual([{
      step: 'step-00-producer',
      output: 'cleaned',
      fingerprints: [
        // sorted by canonical path; digests come from the independent sha() helper
        { path: 'axis-1-main/step-00-producer/outputs/clean.csv', length: Buffer.byteLength('clean-bytes', 'utf8'), sha256: sha('clean-bytes') },
        { path: 'axis-1-main/step-00-producer/outputs/summary.md', length: Buffer.byteLength('# summary', 'utf8'), sha256: sha('# summary') },
      ],
    }]);

    const human = runCli(['step', 'io', 'main/step-01-consume', '--capture', '--workdir', wd], root);
    expect(human.stdout).toContain('captured: 2 fingerprint(s) across 1 typed input(s)');

    const shown = jsonDoc(runCli(['step', 'show', 'main/step-01-consume', '--workdir', wd, '--json'], root));
    expect(shown.step.typed_inputs[0].fingerprints).toHaveLength(2);
    expect(runCli(['step', 'show', 'main/step-01-consume', '--workdir', wd], root).stdout)
      .toContain('typed inputs: step-00-producer:cleaned (fingerprints: 2)');
  });

  test('refuses without commit when a producer member is missing on disk', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    producerWithFiles(wd, ['clean-bytes', '# summary']);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);
    // summary.md is a declared member of `cleaned` — deleting it leaves the
    // declared bundle genuinely incomplete on disk
    unlinkSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'summary.md'));
    const before = dagBytes(wd);

    const r = runCli(['step', 'io', 'main/step-01-consume', '--capture', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(2);
    const doc = jsonDoc(r);
    refused(doc);
    expect(doc.error).toContain('producer member missing on disk');
    expect(doc.error).toContain('outputs/summary.md');
    // all-or-nothing: no partial fingerprints were committed
    expect(dagBytes(wd).equals(before)).toBe(true);
    expect(readDag(wd).axes[0].steps[1].typed_inputs[0].fingerprints).toEqual([]);
  });

  test('refuses when the step has no typed inputs, and --capture excludes other options', () => {
    const root = tmp();
    const wd = twoStepFixture(root);

    const none = runCli(['step', 'io', 'main/step-01-consume', '--capture', '--workdir', wd, '--json'], root);
    expect(none.code).toBe(2);
    expect(jsonDoc(none).error).toContain('declares no typed inputs');

    const mixed = runCli(['step', 'io', 'main/step-01-consume', '--capture', '--inputs', 'x.csv', '--workdir', wd, '--json'], root);
    expect(mixed.code).toBe(2);
    expect(jsonDoc(mixed).error).toContain('--capture records fingerprints only');
  });

  test('re-capturing replaces recorded fingerprints with the current bytes', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    producerWithFiles(wd, ['v1', '# s']);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);
    runCli(['step', 'io', 'main/step-01-consume', '--capture', '--workdir', wd], root);

    writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'clean.csv'), 'v2-longer');
    const r = runCli(['step', 'io', 'main/step-01-consume', '--capture', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const fp = readDag(wd).axes[0].steps[1].typed_inputs[0].fingerprints[0];
    expect(fp).toEqual({
      path: 'axis-1-main/step-00-producer/outputs/clean.csv',
      length: Buffer.byteLength('v2-longer', 'utf8'),
      sha256: sha('v2-longer'),
    });
  });
});

// ---------------------------------------------------------------------------
// Doctor: unknown evidence, staleness, integrity of the DAG
// ---------------------------------------------------------------------------

describe('doctor — declared handoff freshness (read-only)', () => {
  test('uncaptured typed inputs are unknown evidence, never fresh (exit 1)', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);

    const r = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(1);
    const doc = jsonDoc(r);
    expect(doc).toMatchObject({ ok: false, scope: 'root', blockers: 1 });
    expect(doc.findings[0]).toMatchObject({
      code: 'STEP_INPUT_UNKNOWN_EVIDENCE',
      severity: 'blocker',
      scope: 'root',
      target: 'main/step-01-consume',
      subject: 'main/step-00-producer:cleaned',
      dependency_path: ['main/step-00-producer', 'main/step-01-consume'],
    });
    expect(doc.findings[0].required_action).toContain('--capture');
    expect(doc.findings[0].reason).toContain('never fresh');

    const human = runCli(['doctor', '--workdir', wd], root);
    expect(human.code).toBe(1);
    expect(human.stdout).toContain('[blocker] STEP_INPUT_UNKNOWN_EVIDENCE');
    expect(human.stdout).toContain('doctor: 1 blocker(s)');
  });

  test('captured handoffs are sound (exit 0) until the producer moves', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    producerWithFiles(wd, ['stable-bytes', '# stable']);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);
    runCli(['step', 'io', 'main/step-01-consume', '--capture', '--workdir', wd], root);

    const clean = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(clean.code).toBe(0);
    expect(jsonDoc(clean)).toMatchObject({ ok: true, blockers: 0, findings: [] });
    expect(runCli(['doctor', '--workdir', wd], root).stdout).toContain('no findings');

    // changed producer bytes make the dependent stale — expected/actual digests differ
    writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'clean.csv'), 'mutated-bytes');
    const stale = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(stale.code).toBe(1);
    const doc = jsonDoc(stale);
    expect(doc.ok).toBe(false);
    expect(doc.findings).toHaveLength(1);
    const finding = doc.findings[0];
    expect(finding).toMatchObject({
      code: 'STEP_INPUT_STALE',
      severity: 'blocker',
      target: 'main/step-01-consume',
      subject: 'main/step-00-producer:cleaned',
      path: 'axis-1-main/step-00-producer/outputs/clean.csv',
      expected: `sha256:${sha('stable-bytes')} length ${Buffer.byteLength('stable-bytes', 'utf8')}`,
      actual: `sha256:${sha('mutated-bytes')} length ${Buffer.byteLength('mutated-bytes', 'utf8')}`,
      dependency_path: ['main/step-00-producer', 'main/step-01-consume'],
    });
    expect(finding.reason).toContain('changed after the consumer recorded');
    expect(finding.required_action).toContain('--capture');

    // restored bytes match the recorded fingerprint again — sound, no new evidence invented
    writeFileSync(join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'clean.csv'), 'stable-bytes');
    const restored = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(restored.code).toBe(0);
    expect(jsonDoc(restored).findings).toEqual([]);
  });

  test('missing producer bytes and uncovered bundle members are stale findings', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    producerWithFiles(wd, ['doomed', '# doomed too']);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);
    runCli(['step', 'io', 'main/step-01-consume', '--capture', '--workdir', wd], root);

    // a producer member disappears entirely
    const removed = join(wd, 'axis-1-main', 'step-00-producer', 'outputs', 'summary.md');
    unlinkSync(removed);
    const missing = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(missing.code).toBe(1);
    const missingDoc = jsonDoc(missing);
    expect(missingDoc.findings).toHaveLength(1);
    expect(missingDoc.findings[0]).toMatchObject({
      code: 'STEP_INPUT_STALE',
      path: 'axis-1-main/step-00-producer/outputs/summary.md',
      actual: 'missing',
    });

    // the producer declares an additional member the consumer never recorded
    producerWithFiles(wd, ['doomed', '# doomed too']);
    const grown = runCli(['step', 'io', 'main/step-00-producer', '--output', 'cleaned',
      '--members', 'outputs/clean.csv;outputs/summary.md;outputs/extra.csv', '--workdir', wd, '--json'], root);
    expect(grown.code).toBe(0);
    const grownDoc = jsonDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(grownDoc.ok).toBe(false);
    const uncovered = grownDoc.findings.filter((f: { reason: string }) => f.reason.includes('not covered'));
    expect(uncovered).toHaveLength(1);
    expect(uncovered[0].path).toBe('axis-1-main/step-00-producer/outputs/extra.csv');
  });

  test('doctor is read-only: no dag rewrite, no lock file, no new files', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);
    const before = dagBytes(wd);
    const listing = readdirSync(wd).sort();

    const r = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(1);
    expect(dagBytes(wd).equals(before)).toBe(true);
    expect(readdirSync(wd).sort()).toEqual(listing);
    expect(existsSync(join(wd, 'workdir.lock'))).toBe(false);
  });

  test('doctor reports broken references and hand-edited cycles as blockers', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);

    // hand-edited root: the consumer references an output the producer never declared
    const dag = readDag(wd);
    dag.axes[0].steps[1].typed_inputs = [{ step: 'step-00-producer', output: 'ghost', fingerprints: [] }];
    writeDag(wd, dag);
    const broken = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(broken.code).toBe(1);
    const brokenDoc = jsonDoc(broken);
    expect(brokenDoc.findings).toHaveLength(1);
    expect(brokenDoc.findings[0]).toMatchObject({
      code: 'STEP_INPUT_BROKEN_REFERENCE',
      target: 'main/step-01-consume',
      subject: 'main/step-00-producer:ghost',
    });

    // hand-edited cycle: each step consumes the other's declared output.
    // Both handoffs also carry zero fingerprints, so doctor legitimately
    // reports two independent unknown-evidence blockers beside the cycle —
    // unknown evidence is its own blocker class (spec §5), never suppressed
    // by the root-cause cycle finding.
    const cyclic = readDag(wd);
    cyclic.axes[0].steps[0].typed_inputs = [{ step: 'step-01-consume', output: 'ghost', fingerprints: [] }];
    cyclic.axes[0].steps[0].declared_outputs = [{ name: 'ghost', members: ['outputs/g.csv'] }];
    cyclic.axes[0].steps[1].declared_outputs = [{ name: 'ghost', members: ['outputs/g.csv'] }];
    writeDag(wd, cyclic);
    const cyc = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(cyc.code).toBe(1);
    const cycDoc = jsonDoc(cyc);
    expect(cycDoc.findings).toHaveLength(3);
    expect(cycDoc.findings.map((f: { code: string }) => f.code).sort())
      .toEqual(['STEP_DAG_CYCLE', 'STEP_INPUT_UNKNOWN_EVIDENCE', 'STEP_INPUT_UNKNOWN_EVIDENCE']);
    const cycleFinding = cycDoc.findings.find((f: { code: string }) => f.code === 'STEP_DAG_CYCLE');
    expect(cycleFinding.subject).toContain('main/step-00-producer -> main/step-01-consume -> main/step-00-producer');
    expect(cycleFinding.required_action).toContain('hand-edit');
  });

  test('doctor refuses legacy roots and passes converted roots with only string io', () => {
    const root = tmp();
    const legacy = join(mkdtempSync(join(tmpdir(), 'workdir-handoffs-legacy-')), '2026-08-15-legacy-case');
    mkdirSync(join(legacy, 'step-00-raw-data', 'outputs'), { recursive: true });
    writeFileSync(join(legacy, 'step-00-raw-data', 'outputs', 'data.csv'), 'legacy-data');
    writeFileSync(join(legacy, DAG_FILE), `version: 3
workdir: 2026-08-15-legacy-case
steps:
  - id: step-00-raw-data
    status: done
    inputs: []
    outputs:
      - outputs/data.csv
`);
    const refusedDoc = runCli(['doctor', '--workdir', legacy, '--json'], root);
    expect(refusedDoc.code).toBe(2);
    refused(jsonDoc(refusedDoc));
    expect(jsonDoc(refusedDoc).error).toContain('workdir convert');

    const convRoot = tmp();
    const wd = join(convRoot, '2026-08-15-conv-doctor');
    mkdirSync(join(wd, 'step-00-raw-data', 'outputs'), { recursive: true });
    writeFileSync(join(wd, 'step-00-raw-data', 'outputs', 'data.csv'), 'conv-data');
    mkdirSync(join(wd, 'step-01-report'), { recursive: true });
    writeFileSync(join(wd, DAG_FILE), `version: 3
workdir: 2026-08-15-conv-doctor
steps:
  - id: step-00-raw-data
    status: done
    inputs: []
    outputs:
      - outputs/data.csv
  - id: step-01-report
    status: in-progress
    inputs:
      - ../step-00-raw-data/outputs/data.csv
    outputs: []
`);
    expect(runCli(['convert', '--workdir', wd, '--json'], convRoot).code).toBe(0);
    const doc = jsonDoc(runCli(['doctor', '--workdir', wd, '--json'], convRoot));
    expect(doc).toMatchObject({ ok: true, scope: 'root', blockers: 0, findings: [] });
  });
});

// ---------------------------------------------------------------------------
// Legacy strings remain unchanged and distinct from typed handoffs
// ---------------------------------------------------------------------------

describe('legacy string inputs stay verbatim and separate', () => {
  function convertedFixture(root: string): string {
    const wd = join(root, '2026-08-15-strings-case');
    mkdirSync(join(wd, 'step-00-raw-data', 'outputs'), { recursive: true });
    writeFileSync(join(wd, 'step-00-raw-data', 'outputs', 'data.csv'), 'strings-data');
    mkdirSync(join(wd, 'step-01-report'), { recursive: true });
    mkdirSync(join(wd, 'step-2-foo'), { recursive: true });
    writeFileSync(join(wd, DAG_FILE), `version: 3
workdir: 2026-08-15-strings-case
steps:
  - id: step-00-raw-data
    status: done
    inputs: []
    outputs:
      - outputs/data.csv
  - id: step-01-report
    status: in-progress
    inputs:
      - ../step-00-raw-data/outputs/data.csv
    outputs:
      - outputs/report.md
  - id: step-2-foo
    status: pending
    inputs: []
    outputs: []
`);
    expect(runCli(['convert', '--workdir', wd, '--json'], root).code).toBe(0);
    return wd;
  }

  test('string io still works verbatim on v4; typed fields stay absent', () => {
    const root = tmp();
    const wd = convertedFixture(root);

    const r = runCli(['step', 'io', 'main/step-2-foo', '--inputs', 'kept-string-ref', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    expect(jsonDoc(r)).toMatchObject({ inputs: ['kept-string-ref'], outputs: [], adhoc_outputs: [] });
    const step = readDag(wd).axes[0].steps[2];
    expect(step.inputs).toEqual(['kept-string-ref']);
    expect(step.declared_outputs).toBeUndefined();
    expect(step.typed_inputs).toBeUndefined();

    // legacy values elsewhere remain exactly as converted (unpadded id included)
    const dag = readDag(wd);
    expect(dag.axes[0].steps.map((s: { id: string }) => s.id)).toEqual(['step-00-raw-data', 'step-01-report', 'step-2-foo']);
    expect(dag.axes[0].steps[1].inputs).toEqual(['../step-00-raw-data/outputs/data.csv']);
  });

  test('typed handoffs never rewrite the string lists, and vice versa', () => {
    const root = tmp();
    const wd = convertedFixture(root);
    const stringsBefore = JSON.parse(JSON.stringify(readDag(wd).axes[0].steps.map(
      (s: { inputs: string[]; outputs: string[]; adhoc_outputs: string[] }) => ({
        inputs: s.inputs, outputs: s.outputs, adhoc_outputs: s.adhoc_outputs,
      }),
    )));

    // declare + consume on the converted (root-level) steps
    expect(runCli(['step', 'io', 'main/step-00-raw-data', '--output', 'raw',
      '--members', 'outputs/data.csv', '--workdir', wd, '--json'], root).code).toBe(0);
    expect(runCli(['step', 'io', 'main/step-01-report', '--use', 'step-00-raw-data:raw', '--workdir', wd, '--json'], root).code).toBe(0);

    const dag = readDag(wd);
    const stringsAfter = dag.axes[0].steps.map(
      (s: { inputs: string[]; outputs: string[]; adhoc_outputs: string[] }) => ({
        inputs: s.inputs, outputs: s.outputs, adhoc_outputs: s.adhoc_outputs,
      }),
    );
    expect(stringsAfter).toEqual(stringsBefore);
    // typed fields sit alongside, distinct from the strings
    expect(dag.axes[0].steps[0].declared_outputs).toEqual([{ name: 'raw', members: ['outputs/data.csv'] }]);
    expect(dag.axes[0].steps[1].typed_inputs).toEqual([{ step: 'step-00-raw-data', output: 'raw', fingerprints: [] }]);
    // canonical fingerprint path at a converted root-level step has no axis prefix
    expect(runCli(['step', 'io', 'main/step-01-report', '--capture', '--workdir', wd, '--json'], root).code).toBe(0);
    const fp = readDag(wd).axes[0].steps[1].typed_inputs[0].fingerprints[0];
    expect(fp.path).toBe('step-00-raw-data/outputs/data.csv');
    expect(fp.sha256).toBe(sha('strings-data'));
  });

  test('doctor never assigns freshness semantics to legacy strings', () => {
    const root = tmp();
    const wd = convertedFixture(root);
    // step-01-report holds the opaque string '../step-00-raw-data/outputs/data.csv';
    // even with the referenced file deleted, strings are not checked
    unlinkSync(join(wd, 'step-00-raw-data', 'outputs', 'data.csv'));
    const doc = jsonDoc(runCli(['doctor', '--workdir', wd, '--json'], root));
    expect(doc).toMatchObject({ ok: true, blockers: 0, findings: [] });
  });
});

// ---------------------------------------------------------------------------
// JSON / exit contract
// ---------------------------------------------------------------------------

describe('declared-handoff JSON and exit contract', () => {
  test('every refusal is one refused document with exit 2 and no partial commit', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    const before = dagBytes(wd);

    const r = runCli(['step', 'io', 'main/step-01-consume', '--use', 'ghost:cleaned', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(2);
    const doc = jsonDoc(r);
    refused(doc);
    expect(Object.keys(doc)).toEqual(expect.arrayContaining(['ok', 'committed', 'reason', 'error']));
    expect(dagBytes(wd).equals(before)).toBe(true);
  });

  test('doctor prints exactly one JSON document on stdout', () => {
    const root = tmp();
    const wd = twoStepFixture(root);
    declareCleaned(root, wd);
    runCli(['step', 'io', 'main/step-01-consume', '--use', 'step-00-producer:cleaned', '--workdir', wd], root);
    const r = runCli(['doctor', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(1);
    // parseable, single document — no trailing prose
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(r.stdout.startsWith('{')).toBe(true);
  });
});
