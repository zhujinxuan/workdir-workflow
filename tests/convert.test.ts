import { describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

// Consumer-visible conversion tests (ticket 02): every scenario runs the public
// workdir CLI against synthetic isolated workdirs and asserts exit codes, the
// single JSON document, byte-level journal evidence and filesystem effects.
// The seam is the CLI + the filesystem only — no internal imports.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const LOCK = 'workdir.lock';
const JOURNAL = 'workdir-convert-journal';
const MANIFEST = 'journal.json';
const DAG_FILE = 'workdir-dag.yaml';

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string, env: Record<string, string> = {}): CliResult {
  const r = spawnSync('bun', [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-convert-'));
}

const sha256Text = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const readDag = (wd: string) => parse(readFileSync(join(wd, DAG_FILE), 'utf8'));
const dagBytes = (wd: string) => readFileSync(join(wd, DAG_FILE));
const manifestOf = (wd: string) => JSON.parse(readFileSync(join(wd, JOURNAL, MANIFEST), 'utf8'));
const quarantineNames = (wd: string) => readdirSync(wd).filter((f) => f.startsWith('workdir.lock.quarantine-'));

/** v1-list fixture: the workhorse legacy source for conversion scenarios. */
const SIMPLE_LEGACY = `workdir: 2026-08-15-convert-base
steps:
  - id: step-00-raw-data
    inputs: []
    outputs:
      - outputs/data.csv
  - id: step-01-report
    inputs:
      - ../step-00-raw-data/outputs/data.csv
    outputs:
      - outputs/report.md
`;

/** Rich v3 fixture: every optional root and step field, legacy unpadded ids and
 *  verbatim-path oddities (absolute `(copied)`, bare, cross-workdir glob,
 *  step-dir-prefixed output), supersession, environment, provenance. */
const RICH_V3 = `version: 3
workdir: 2026-07-21-legacy-rich
project: ppu
title: Rich legacy workdir
tags:
  - skill:hydro
  - quarterly-report
created: "2026-07-21T09:00:00.000Z"
archived: false
steps:
  - id: step-0-raw-data
    description: fetch and clean raw meter data
    status: done
    updated: "2026-07-22T10:00:00.000Z"
    environment:
      repo: C:\\Users\\zhu_j\\workspace\\jz-toolshed
      branch: main
      commit: abc1234def567890abc1234def567890abc12345
      dirty: true
      uv_lock_sha: 0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c
      tools:
        - python 3.11
        - uv 0.5
      captured_at: "2026-07-21T09:30:00.000Z"
      source: captured
    imported_from:
      - workdir: 2026-05-30-multi-turbine-ppu-power
        step: step-0-raw-data
        path: outputs/timeseries.parquet
        copied_at: "2026-07-21T10:00:00.000Z"
        note: baseline copy
    inputs:
      - C:\\Users\\zhu_j\\Downloads\\meter.xlsx (copied)
      - meter-backup.xlsx
      - ../../2026-05-30-multi-turbine-ppu-power/step-0-raw-data/timeseries/*.parquet
    outputs:
      - outputs/cleaned.parquet
      - step-0-raw-data/outputs/data.csv
    adhoc_outputs:
      - scratch/adhoc-summary.md
  - id: step-08-tizibao
    description: tizibao extraction
    status: done
    superseded_by: step-11-hydrosim-engine-r35s55
    inputs:
      - ../step-0-raw-data/outputs/cleaned.parquet
    outputs:
      - outputs/tizibao.xlsx
    adhoc_outputs: []
`;

function legacyWorkdir(root: string, name: string, text = SIMPLE_LEGACY): string {
  const wd = join(root, name);
  mkdirSync(wd, { recursive: true });
  writeFileSync(join(wd, DAG_FILE), text);
  return wd;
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

async function waitUntil(fn: () => boolean, timeoutMs = 10_000): Promise<void> {
  // Real-clock condition poll (rule exception): the awaited condition lives in
  // separate OS processes — child CLI invocations creating/holding lock files —
  // so fake timers cannot drive it. No fixed sleeps: it resolves the moment the
  // filesystem shows the state under test.
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const deadline = Date.now() + timeoutMs;
  const poll = (): void => {
    if (fn()) {
      resolve();
      return;
    }
    if (Date.now() > deadline) {
      reject(new Error('condition not reached in time'));
      return;
    }
    setTimeout(poll, 40);
  };
  poll();
  await promise;
}

describe('convert: mixed-legacy v3 fixture converts verbatim to v4', () => {
  test('every recorded step lands once on main with all fields preserved', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-07-21-legacy-rich', RICH_V3);

    const r = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({
      ok: true,
      action: 'converted',
      workdir: '2026-07-21-legacy-rich',
      axis: 'main',
      steps: 2,
      journal: JOURNAL,
    });
    expect(out.report.source_format).toBe('v3');
    expect(out.report.findings).toEqual([]);
    expect(out.output_sha256).toBe(sha256Text(readFileSync(join(wd, DAG_FILE), 'utf8')));

    const dag = readDag(wd);
    expect(dag.version).toBe(4);
    // Root fields preserved verbatim, canonical §1 key order.
    expect(dag.workdir).toBe('2026-07-21-legacy-rich');
    expect(dag.project).toBe('ppu');
    expect(dag.title).toBe('Rich legacy workdir');
    expect(dag.tags).toEqual(['skill:hydro', 'quarterly-report']);
    expect(dag.created).toBe('2026-07-21T09:00:00.000Z');
    expect(dag.archived).toBe(false);
    expect(Object.keys(dag)).toEqual([
      'version', 'workdir', 'project', 'title', 'tags', 'created', 'archived', 'axes',
    ]);

    // Exactly one axis: main = workdir root, purpose invented as nothing.
    expect(dag.axes).toHaveLength(1);
    const axis = dag.axes[0];
    expect(Object.keys(axis)).toEqual(['id', 'purpose', 'path', 'steps']);
    expect(axis.id).toBe('main');
    expect(axis.purpose).toBe('');
    expect(axis.path).toBe('.');

    const steps = axis.steps;
    expect(steps.map((s: { id: string }) => s.id)).toEqual(['step-0-raw-data', 'step-08-tizibao']);
    expect(steps.map((s: { path: string }) => s.path)).toEqual(['step-0-raw-data', 'step-08-tizibao']);

    // Unpadded legacy id, full optional-field set, verbatim — canonical order.
    const [raw, tiz] = steps;
    expect(Object.keys(raw)).toEqual([
      'id', 'path', 'description', 'status', 'updated', 'environment', 'imported_from', 'inputs', 'outputs', 'adhoc_outputs',
    ]);
    expect(raw.description).toBe('fetch and clean raw meter data');
    expect(raw.status).toBe('done');
    expect(raw.updated).toBe('2026-07-22T10:00:00.000Z');
    expect(raw.environment).toEqual({
      repo: 'C:\\Users\\zhu_j\\workspace\\jz-toolshed',
      branch: 'main',
      commit: 'abc1234def567890abc1234def567890abc12345',
      dirty: true,
      uv_lock_sha: '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c',
      tools: ['python 3.11', 'uv 0.5'],
      captured_at: '2026-07-21T09:30:00.000Z',
      source: 'captured',
    });
    expect(raw.imported_from).toEqual([
      {
        workdir: '2026-05-30-multi-turbine-ppu-power',
        step: 'step-0-raw-data',
        path: 'outputs/timeseries.parquet',
        copied_at: '2026-07-21T10:00:00.000Z',
        note: 'baseline copy',
      },
    ]);
    // Inputs are never normalized: absolute `(copied)`, bare, cross-workdir glob.
    expect(raw.inputs).toEqual([
      'C:\\Users\\zhu_j\\Downloads\\meter.xlsx (copied)',
      'meter-backup.xlsx',
      '../../2026-05-30-multi-turbine-ppu-power/step-0-raw-data/timeseries/*.parquet',
    ]);
    // Outputs may mix step-relative and step-dir-prefixed strings.
    expect(raw.outputs).toEqual(['outputs/cleaned.parquet', 'step-0-raw-data/outputs/data.csv']);
    expect(raw.adhoc_outputs).toEqual(['scratch/adhoc-summary.md']);

    expect(Object.keys(tiz)).toEqual([
      'id', 'path', 'description', 'status', 'superseded_by', 'inputs', 'outputs', 'adhoc_outputs',
    ]);
    expect(tiz.status).toBe('done');
    expect(tiz.superseded_by).toBe('step-11-hydrosim-engine-r35s55');
    expect(tiz.inputs).toEqual(['../step-0-raw-data/outputs/cleaned.parquet']);
    expect(tiz.outputs).toEqual(['outputs/tizibao.xlsx']);
    expect(tiz.adhoc_outputs).toEqual([]);
  });
});

describe('convert: v1 legacy fixtures', () => {
  test('v1-map (no version field) converts with inferred-done made explicit', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-11-legacy-map', `steps:
  step-0-raw-data:
    description: raw data
    inputs: []
    outputs:
      - timeseries/*.parquet
  step-1-extract:
    inputs:
      - ../step-0-raw-data/timeseries/*.parquet
    outputs:
      - outputs/cleaned.parquet
`);

    const r = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ ok: true, action: 'converted', steps: 2, report: { source_format: 'v1-map' } });
    // The legacy inference is visible, not silent.
    expect(out.report.notes.join('\n')).toContain("inferred 'done'");

    const dag = readDag(wd);
    expect(dag.version).toBe(4);
    expect(dag.workdir).toBe('2026-09-11-legacy-map'); // v1 default: the dir name
    const steps = dag.axes[0].steps;
    expect(steps.map((s: { id: string }) => s.id)).toEqual(['step-0-raw-data', 'step-1-extract']);
    expect(steps.map((s: { path: string }) => s.path)).toEqual(['step-0-raw-data', 'step-1-extract']);
    expect(steps.map((s: { status: string }) => s.status)).toEqual(['done', 'done']);
    expect(steps[1].inputs).toEqual(['../step-0-raw-data/timeseries/*.parquet']);
  });

  test('v1-list converts with non-padded ids verbatim and legacy notes carried into the report', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-11-legacy-list', `workdir: 2026-09-11-legacy-list
steps:
  - id: step-0-ingest
    inputs: []
    outputs:
      - raw.csv
  - id: step-1-model
    inputs:
      - ../step-0-ingest/raw.csv
    outputs:
      - outputs/fit.json
`);

    const r = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ ok: true, action: 'converted', report: { source_format: 'v1-list' } });
    expect(out.report.notes.join('\n')).toContain("inferred 'done'");

    const dag = readDag(wd);
    expect(dag.version).toBe(4);
    expect(dag.workdir).toBe('2026-09-11-legacy-list');
    const steps = dag.axes[0].steps;
    expect(steps.map((s: { id: string }) => s.id)).toEqual(['step-0-ingest', 'step-1-model']);
    expect(steps.map((s: { path: string }) => s.path)).toEqual(['step-0-ingest', 'step-1-model']);
    expect(steps.map((s: { status: string }) => s.status)).toEqual(['done', 'done']);
  });
});

describe('convert: determinism', () => {
  test('the same fixture text converts to byte-identical v4 in two workdirs', () => {
    const rootA = tmp();
    const rootB = tmp();
    for (const root of [rootA, rootB]) {
      const wd = legacyWorkdir(root, '2026-09-01-det');
      const r = runCli(['convert', '--workdir', wd, '--json'], root);
      expect(r.code).toBe(0);
    }
    expect(dagBytes(join(rootA, '2026-09-01-det')).equals(dagBytes(join(rootB, '2026-09-01-det')))).toBe(true);
  });

  test('re-converting the snapshot-restored source reproduces the same v4 bytes', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-01-replay');
    expect(runCli(['convert', '--workdir', wd, '--json'], root).code).toBe(0);
    const first = dagBytes(wd);

    // Roll the workdir back to its exact legacy source and drop the evidence.
    writeFileSync(join(wd, DAG_FILE), readFileSync(join(wd, JOURNAL, 'source-snapshot.yaml')));
    rmSync(join(wd, JOURNAL), { recursive: true, force: true });

    const r = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, action: 'converted' });
    expect(dagBytes(wd).equals(first)).toBe(true);
  });
});

describe('convert: migration safety (byte preservation)', () => {
  function snapshot(dir: string): { dirs: string[]; files: Map<string, Buffer> } {
    const dirs: string[] = [];
    const files = new Map<string, Buffer>();
    const walk = (d: string, rel: string) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const abs = join(d, entry.name);
        const r = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          dirs.push(r);
          walk(abs, r);
        } else {
          files.set(r, readFileSync(abs));
        }
      }
    };
    walk(dir, '');
    return { dirs, files };
  }

  test('only workdir-dag.yaml changes; only journal evidence is added; unregistered dirs are never referenced', () => {
    const root = tmp();
    const wd = join(root, '2026-09-09-safe');
    mkdirSync(join(wd, 'step-00-raw-data', 'outputs'), { recursive: true });
    mkdirSync(join(wd, 'step-01-analysis'), { recursive: true });
    // Unregistered directories: not mentioned in the dag, must survive untouched.
    mkdirSync(join(wd, 'step-99-unregistered'), { recursive: true });
    mkdirSync(join(wd, 'scratch'), { recursive: true });

    writeFileSync(join(wd, 'step-00-raw-data', 'outputs', 'data.parquet'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0x80]));
    writeFileSync(join(wd, 'step-01-analysis', 'script.py'), "print('hi')\n");
    writeFileSync(join(wd, 'step-00-raw-data', 'README.md'), '# raw data\n');
    writeFileSync(join(wd, 'notes.txt'), 'top-level notes\n');
    writeFileSync(join(wd, 'step-99-unregistered', 'orphan.txt'), 'not in the dag\n');
    writeFileSync(join(wd, 'scratch', 'draft.md'), 'scratch thinking\n');
    writeFileSync(join(wd, DAG_FILE), `workdir: 2026-09-09-safe
steps:
  - id: step-00-raw-data
    inputs: []
    outputs:
      - outputs/data.parquet
  - id: step-01-analysis
    inputs:
      - ../step-00-raw-data/outputs/data.parquet
    outputs:
      - out.json
`);

    const before = snapshot(wd);
    const r = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const after = snapshot(wd);

    // Dirs identical except the journal dir; files identical except the dag.
    expect(after.dirs.filter((d) => !d.startsWith(JOURNAL)).sort()).toEqual(before.dirs.sort());
    expect([...after.files.keys()].filter((k) => !k.startsWith(`${JOURNAL}/`)).sort())
      .toEqual([...before.files.keys()].sort());

    const changed = [...before.files.keys()].filter((k) => !before.files.get(k)!.equals(after.files.get(k)!));
    expect(changed).toEqual([DAG_FILE]);

    const added = [...after.files.keys()].filter((k) => !before.files.has(k));
    expect(added.length).toBeGreaterThan(0);
    expect(added.every((k) => k.startsWith(`${JOURNAL}/`))).toBe(true);

    // The converted dag invents nothing about unregistered dirs.
    const dagText = readFileSync(join(wd, DAG_FILE), 'utf8');
    expect(dagText).not.toContain('step-99-unregistered');
    expect(dagText).not.toContain('scratch');
    expect(readDag(wd).axes[0].steps).toHaveLength(2);
  });

  test('a named target owns all five legacy steps without moving or rewriting payloads', () => {
    const root = tmp();
    const source = `${RICH_V3}  - id: step-09-analysis
    description: retained analysis
    status: pending
    inputs: []
    outputs: []
    adhoc_outputs: []
  - id: step-10-review
    status: in-progress
    inputs:
      - ../step-09-analysis/outputs/table.csv
    outputs: []
    adhoc_outputs: []
  - id: step-11-hydrosim-engine-r35s55
    status: failed
    inputs: []
    outputs: []
    adhoc_outputs: []
`;
    const wd = legacyWorkdir(root, '2026-07-21-legacy-rich', source);
    const legacy = parse(source);
    for (const step of legacy.steps) {
      mkdirSync(join(wd, step.id, 'outputs'), { recursive: true });
      writeFileSync(join(wd, step.id, 'README.md'), `# ${step.id}\r\nLegacy notes.\r\n`);
      writeFileSync(join(wd, step.id, 'outputs', 'payload.bin'), Buffer.from([0x00, 0xff, 0x80, 0x0d, 0x0a]));
    }
    mkdirSync(join(wd, 'step-00-unregistered-raw'), { recursive: true });
    writeFileSync(join(wd, 'step-00-unregistered-raw', 'original.bin'), Buffer.from([0xff, 0x00, 0xfe]));
    const before = snapshot(wd);

    const r = runCli([
      'convert', '--axis', 'pa', '--axis-purpose', 'Songyuan PA assessment',
      '--workdir', wd, '--json',
    ], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, action: 'converted', axis: 'pa', steps: 5 });

    const dag = readDag(wd);
    expect(dag.axes).toHaveLength(2);
    expect(dag.axes.find((axis: { id: string }) => axis.id === 'main'))
      .toEqual({ id: 'main', purpose: '', path: '.', steps: [] });
    const owner = dag.axes.find((axis: { id: string }) => axis.id === 'pa');
    expect(owner).toMatchObject({ id: 'pa', purpose: 'Songyuan PA assessment', path: '.' });
    expect(owner.steps).toEqual(legacy.steps.map((step: { id: string }) => ({ ...step, path: step.id })));
    expect(dag.axes.flatMap((axis: { steps: { id: string }[] }) => axis.steps.map((step) => step.id)))
      .toEqual(legacy.steps.map((step: { id: string }) => step.id));

    const after = snapshot(wd);
    expect(after.dirs.filter((dir) => !dir.startsWith(JOURNAL)).sort()).toEqual(before.dirs.sort());
    expect([...after.files.keys()].filter((file) => !file.startsWith(`${JOURNAL}/`)).sort())
      .toEqual([...before.files.keys()].sort());
    for (const [file, bytes] of before.files) {
      if (file !== DAG_FILE) expect(after.files.get(file)!.equals(bytes)).toBe(true);
    }
    expect(readFileSync(join(wd, JOURNAL, 'source-snapshot.yaml')).equals(before.files.get(DAG_FILE)!)).toBe(true);
    expect(manifestOf(wd).report.step_map).toEqual(legacy.steps.map((step: { id: string }) => ({
      id: step.id, path: step.id, axis: 'pa',
    })));
  });

  test('invalid target or purpose refuses before creating or changing any files', () => {
    const root = tmp();
    const cases = [
      ['--axis', '../pa', '--axis-purpose', 'PA assessment'],
      ['--axis', 'PA', '--axis-purpose', 'PA assessment'],
      ['--axis', 'pa'],
      ['--axis', 'pa', '--axis-purpose', ' \t '],
      ['--axis-purpose', 'PA assessment'],
    ];
    for (const [index, options] of cases.entries()) {
      const wd = legacyWorkdir(root, `2026-09-09-invalid-${index}`);
      const before = snapshot(wd);
      const r = runCli(['convert', ...options, '--workdir', wd, '--json'], root);
      expect(r.code).toBe(2);
      expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, committed: false, reason: 'refused' });
      expect(snapshot(wd)).toEqual(before);
    }
  });

  test('conflicting ownership options cannot reinterpret a committed v4 root or its journal', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-09-committed-owner');
    const options = ['--axis', 'pa', '--axis-purpose', 'PA assessment'];
    expect(runCli(['convert', ...options, '--workdir', wd, '--json'], root).code).toBe(0);
    const before = snapshot(wd);
    for (const conflict of [
      ['--axis', 'main'],
      ['--axis', 'other', '--axis-purpose', 'Other assessment'],
      ['--axis', 'pa', '--axis-purpose', 'Changed assessment'],
    ]) {
      const r = runCli(['convert', ...conflict, '--workdir', wd, '--json'], root);
      expect(r.code).toBe(2);
      expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, committed: false, reason: 'refused' });
      expect(snapshot(wd)).toEqual(before);
    }
  });

  for (const point of ['before-commit', 'after-commit']) {
    test(`a named ${point} journal resumes only its recorded target and reports it on reruns`, () => {
      const root = tmp();
      const wd = legacyWorkdir(root, `2026-09-09-named-${point}`);
      const options = ['--axis', 'pa', '--axis-purpose', 'PA assessment'];
      const first = runCli(['convert', ...options, '--workdir', wd, '--json'], root, {
        WORKDIR_CONVERT_CRASH: point,
      });
      expect(first.code).toBe(90);
      const candidate = readFileSync(join(wd, JOURNAL, 'candidate-v4.yaml'));
      const interruptedManifest = manifestOf(wd);
      const journalBeforeConflict = snapshot(join(wd, JOURNAL));
      const dagBeforeConflict = dagBytes(wd);
      const conflict = runCli([
        'convert', '--axis', 'other', '--axis-purpose', 'Other assessment', '--workdir', wd, '--json',
      ], root);
      expect(conflict.code).toBe(2);
      expect(JSON.parse(conflict.stdout)).toMatchObject({ ok: false, committed: false, reason: 'refused' });
      expect(snapshot(join(wd, JOURNAL))).toEqual(journalBeforeConflict);
      expect(dagBytes(wd).equals(dagBeforeConflict)).toBe(true);

      const resumed = runCli([
        'convert', ...(point === 'before-commit' ? [] : options), '--workdir', wd, '--json',
      ], root);
      expect(resumed.code).toBe(0);
      expect(JSON.parse(resumed.stdout)).toMatchObject({
        ok: true, action: point === 'before-commit' ? 'converted' : 'finalized', axis: 'pa', steps: 2,
      });
      expect(dagBytes(wd).equals(candidate)).toBe(true);
      expect(readDag(wd).axes.find((axis: { id: string }) => axis.id === 'main').steps).toEqual([]);
      expect(manifestOf(wd).state).toBe('committed');
      expect(manifestOf(wd)).toMatchObject({
        operation_uuid: interruptedManifest.operation_uuid,
        created_at: interruptedManifest.created_at,
        source: interruptedManifest.source,
        candidate: interruptedManifest.candidate,
        report: interruptedManifest.report,
      });
      for (const file of ['source-snapshot.yaml', 'candidate-v4.yaml']) {
        expect(readFileSync(join(wd, JOURNAL, file)).equals(journalBeforeConflict.files.get(file)!)).toBe(true);
      }
      const committedJournal = snapshot(join(wd, JOURNAL));

      for (const rerunOptions of [options, []]) {
        const rerun = runCli(['convert', ...rerunOptions, '--workdir', wd, '--json'], root);
        expect(rerun.code).toBe(0);
        expect(JSON.parse(rerun.stdout)).toMatchObject({
          ok: true, action: 'already-converted', axis: 'pa', steps: 2,
        });
        expect(dagBytes(wd).equals(candidate)).toBe(true);
        expect(snapshot(join(wd, JOURNAL))).toEqual(committedJournal);
      }
    }, 30_000);
  }

  test('a historical main-only journal remains readable without rewriting its evidence', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-09-historical-journal');
    expect(runCli(['convert', '--workdir', wd, '--json'], root).code).toBe(0);
    const manifest = manifestOf(wd);
    const report = manifest.report;
    manifest.report = {
      source_format: report.source_format,
      steps_on_main: 2,
      step_map: report.step_map,
      invariants: {
        every_step_once_on_main: true,
        verbatim_fields: report.invariants.verbatim_fields,
        invented_none: report.invariants.invented_none,
      },
      findings: report.findings,
      notes: report.notes,
    };
    writeFileSync(join(wd, JOURNAL, MANIFEST), JSON.stringify(manifest, null, 2));
    const before = snapshot(wd);

    const rerun = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(rerun.code).toBe(0);
    expect(JSON.parse(rerun.stdout)).toMatchObject({
      ok: true, action: 'already-converted', axis: 'main', steps: 2,
    });
    expect(snapshot(wd)).toEqual(before);
  });
});

describe('convert: journal evidence', () => {
  test('journal retains verbatim source, exact candidate bytes and a committed manifest', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-10-journal');
    const sourceBytes = dagBytes(wd);

    const r = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);

    const dag = dagBytes(wd);
    expect(readFileSync(join(wd, JOURNAL, 'source-snapshot.yaml')).equals(sourceBytes)).toBe(true);
    expect(readFileSync(join(wd, JOURNAL, 'candidate-v4.yaml')).equals(dag)).toBe(true);

    const manifest = manifestOf(wd);
    expect(manifest).toMatchObject({ operation: 'convert', state: 'committed' });
    expect(manifest.source.file).toBe(DAG_FILE);
    expect(manifest.source.sha256).toBe(sha256Text(sourceBytes.toString('utf8')));
    expect(manifest.candidate.file).toBe('candidate-v4.yaml');
    expect(manifest.candidate.sha256).toBe(sha256Text(dag.toString('utf8')));
    expect(out.source_sha256).toBe(manifest.source.sha256);
    expect(out.output_sha256).toBe(manifest.candidate.sha256);

    expect(manifest.report.step_map).toEqual([
      { id: 'step-00-raw-data', path: 'step-00-raw-data', axis: 'main' },
      { id: 'step-01-report', path: 'step-01-report', axis: 'main' },
    ]);
    expect(Array.isArray(manifest.report.findings)).toBe(true);
    expect(Array.isArray(manifest.report.notes)).toBe(true);
  });
});

describe('convert: interruption before replacement (resume)', () => {
  test("crash at before-commit leaves the legacy root + candidate journal; rerun converts cleanly", () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-02-crash-before');
    const original = dagBytes(wd);

    const r = runCli(['convert', '--workdir', wd], root, { WORKDIR_CONVERT_CRASH: 'before-commit' });
    expect(r.code).toBe(90);
    expect(r.stdout).toBe('');
    expect(dagBytes(wd).equals(original)).toBe(true);
    expect(manifestOf(wd).state).toBe('candidate');
    expect(existsSync(join(wd, LOCK))).toBe(true); // the crash deliberately leaves it

    // Rerun: the dead pid auto-recovers, conversion commits.
    const rr = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(rr.code).toBe(0);
    expect(JSON.parse(rr.stdout)).toMatchObject({ ok: true, action: 'converted' });
    expect(readDag(wd).version).toBe(4);
    expect(manifestOf(wd).state).toBe('committed');
    expect(existsSync(join(wd, LOCK))).toBe(false);
    expect(quarantineNames(wd)).toHaveLength(1);
  }, 30_000);
});

describe('convert: interruption after replacement (finalize-only)', () => {
  test("crash at after-commit is finalized by the rerun, then already-converted", () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-03-crash-after');

    const r1 = runCli(['convert', '--workdir', wd], root, { WORKDIR_CONVERT_CRASH: 'after-commit' });
    expect(r1.code).toBe(90);
    const candidate = readFileSync(join(wd, JOURNAL, 'candidate-v4.yaml'));
    expect(dagBytes(wd).equals(candidate)).toBe(true); // replacement already happened
    expect(readDag(wd).version).toBe(4);
    expect(manifestOf(wd).state).toBe('candidate');

    const r2 = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r2.code).toBe(0);
    expect(JSON.parse(r2.stdout)).toMatchObject({ ok: true, action: 'finalized' });
    expect(dagBytes(wd).equals(candidate)).toBe(true);
    const m2 = manifestOf(wd);
    expect(m2.state).toBe('committed');
    expect(m2.finalized_after_interruption).toBe(true);

    const r3 = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r3.code).toBe(0);
    expect(JSON.parse(r3.stdout)).toMatchObject({ ok: true, action: 'already-converted' });
    expect(dagBytes(wd).equals(candidate)).toBe(true);
  }, 30_000);
});

describe('convert: source drift between candidate generation and locked commit', () => {
  test("a mutation committed while convert waits for the lock aborts with exit 3 and no journal; rerun converts", async () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-04-drift');

    // Holder acquires the lock and keeps it for 2500ms before mutating — the
    // hold runs before new-step's commit, so convert (spawned while the lock is
    // held) pre-generates its candidate from the ORIGINAL source bytes.
    const holder = spawnCli(['new-step', 'alpha', '--workdir', wd], root, { WORKDIR_LOCK_HOLD_MS: '2500' });
    await waitUntil(() => existsSync(join(wd, LOCK)));
    expect(JSON.parse(readFileSync(join(wd, LOCK), 'utf8')).operation).toBe('new-step');

    const convert = spawnCli(['convert', '--workdir', wd, '--json'], root);
    await settle(holder);
    const r = await settle(convert);
    expect(r.code).toBe(3);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'source-drift' });
    expect(doc.error).toContain('rerun workdir convert');
    // The holder-written v3 root stands; convert never replaced it, never journaled.
    // new-step alpha allocates max(00-raw, 01-report)+1 → step-02-alpha.
    const dag = readDag(wd);
    expect(dag.version).toBe(3);
    expect(dag.steps.map((s: { id: string }) => s.id))
      .toEqual(['step-00-raw-data', 'step-01-report', 'step-02-alpha']);
    expect(existsSync(join(wd, JOURNAL))).toBe(false);

    // The drifted source is convertible on a clean rerun.
    const rr = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(rr.code).toBe(0);
    expect(JSON.parse(rr.stdout)).toMatchObject({ ok: true, action: 'converted', steps: 3 });
    const converted = readDag(wd);
    expect(converted.version).toBe(4);
    expect(converted.axes[0].steps.map((s: { id: string }) => s.id))
      .toEqual(['step-00-raw-data', 'step-01-report', 'step-02-alpha']);
  }, 30_000);
});

describe('convert: legacy writers on a converted root', () => {
  test('new-step refuses with the upgrade instruction; status reads v4', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-05-converted');
    expect(runCli(['convert', '--workdir', wd, '--json'], root).code).toBe(0);
    const before = dagBytes(wd);
    const entriesBefore = readdirSync(wd);

    const r = runCli(['new-step', 'extra', '--workdir', wd], root);
    expect(r.code).toBe(3);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'source-drift' });
    expect(doc.error).toContain('format v4');
    expect(doc.error).toContain('workdir convert');
    expect(dagBytes(wd).equals(before)).toBe(true);
    expect(readdirSync(wd)).toEqual(entriesBefore);

    const s = runCli(['status', '--workdir', wd, '--json'], root);
    expect(s.code).toBe(0);
    const status = JSON.parse(s.stdout);
    expect(status.format).toBe('v4');
    expect(status.axes).toHaveLength(1);
    expect(status.axes[0]).toMatchObject({ id: 'main', purpose: '', path: '.' });
    expect(status.axes[0].steps).toEqual([
      { id: 'step-00-raw-data', path: 'step-00-raw-data', status: 'done' },
      { id: 'step-01-report', path: 'step-01-report', status: 'done' },
    ]);
  });
});

describe('convert: v4-root refusals', () => {
  const HAND_V4 = `version: 4
workdir: 2026-09-06-hand-v4
tags: []
axes:
  - id: main
    purpose: ''
    path: .
    steps: []
`;

  test('a committed v4 root never reconverts: second run is already-converted', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-07-twice');
    expect(runCli(['convert', '--workdir', wd, '--json'], root).code).toBe(0);
    const afterFirst = dagBytes(wd);

    const r2 = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r2.code).toBe(0);
    expect(JSON.parse(r2.stdout)).toMatchObject({ ok: true, action: 'already-converted' });
    expect(dagBytes(wd).equals(afterFirst)).toBe(true);
  });

  test('a hand-written v4 root with no journal is refused', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-06-hand-v4', HAND_V4);

    const r = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(2);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(doc.error).toContain('never reconverts');
    expect(existsSync(join(wd, JOURNAL))).toBe(false); // nothing written
  });

  test('a v4 root hand-edited after a committed conversion is refused and the journal is untouched', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-06-edited-v4');
    expect(runCli(['convert', '--workdir', wd, '--json'], root).code).toBe(0);
    const journalBefore = readFileSync(join(wd, JOURNAL, MANIFEST));

    const edited = readFileSync(join(wd, DAG_FILE), 'utf8').replace('status: done', 'status: failed');
    writeFileSync(join(wd, DAG_FILE), edited);

    const r = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(2);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(doc.error).toContain('journal retained as historical evidence');
    expect(readFileSync(join(wd, JOURNAL, MANIFEST)).equals(journalBefore)).toBe(true);
  });
});

describe('convert: unparseable source', () => {
  test('a broken dag is refused with nothing written', () => {
    const root = tmp();
    const wd = join(root, '2026-09-08-broken');
    mkdirSync(wd, { recursive: true });
    const broken = '::: not yaml [';
    writeFileSync(join(wd, DAG_FILE), broken);

    const r = runCli(['convert', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(2);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(doc.error).toContain('cannot be parsed');
    expect(readFileSync(join(wd, DAG_FILE), 'utf8')).toBe(broken);
    expect(existsSync(join(wd, JOURNAL))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Candidate validation (ticket 14, spec §7): the committed root parses as v4
// ---------------------------------------------------------------------------

describe('convert: candidate validation', () => {
  test('a legacy id that cannot be a v4 step path refuses before any commit', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-01-unconvertible', `version: 3
workdir: 2026-09-01-unconvertible
steps:
  - id: ../escape
    status: done
    inputs: []
    outputs: []
`);
    const before = readFileSync(join(wd, DAG_FILE), 'utf8');

    const r = runCli(['convert', '--workdir', wd, '--json'], root);
    // The candidate is validated with the strict v4 parser BEFORE the journal
    // or the root replacement: conversion refuses untouched (exit 2) instead
    // of committing a root every later v4 command would reject as corrupt.
    expect(r.code).toBe(2);
    const doc = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
    expect(String(doc.error)).toContain('candidate does not parse');
    expect(String(doc.error)).toContain("'..' segment");
    expect(readFileSync(join(wd, DAG_FILE), 'utf8')).toBe(before); // legacy root untouched
    expect(existsSync(join(wd, 'workdir-convert-journal'))).toBe(false); // no journal either
  });

  test('convert reports human output by default and one JSON document under --json', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-09-01-output');
    const human = runCli(['convert', '--workdir', wd], root);
    expect(human.code).toBe(0);
    expect(() => JSON.parse(human.stdout)).toThrow(); // human lines, not JSON
    expect(human.stdout).toContain('converted: 2026-09-01-output');
    expect(human.stdout).toContain('operation: ');

    const wd2 = legacyWorkdir(root, '2026-09-01-output-json');
    const json = runCli(['convert', '--workdir', wd2, '--json'], root);
    expect(json.code).toBe(0);
    const doc = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(doc).toMatchObject({ ok: true, action: 'converted', axis: 'main' });
    expect(typeof doc.operation).toBe('string');
  });
});
