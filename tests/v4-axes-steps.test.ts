import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse, stringify } from 'yaml';

// Consumer-visible v4 axis/step tests: scenarios run the public workdir CLI
// against isolated roots and assert exit codes, JSON, committed state and
// filesystem visibility. Failure-atomicity cases call the public relocation
// seam in isolated children so their filesystem mocks cannot affect the suite.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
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
  return mkdtempSync(join(tmpdir(), 'workdir-v4-'));
}

function newV4(root: string, caseName = 'v4-case', extra: string[] = []): string {
  const r = runCli(['new', caseName, '--root', root, '--json', ...extra], root);
  if (r.code !== 0) throw new Error(`workdir new failed: ${r.stderr}`);
  return JSON.parse(r.stdout).dir as string;
}

const readDag = (wd: string) => parse(readFileSync(join(wd, DAG_FILE), 'utf8'));
const dagBytes = (wd: string) => readFileSync(join(wd, DAG_FILE));
const writeDag = (wd: string, dag: unknown) => writeFileSync(join(wd, DAG_FILE), stringify(dag));

const refused = (doc: Record<string, unknown>) =>
  expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });

/** Legacy v3 fixture root (unpadded id included) for conversion + refusal tests. */
function legacyWorkdir(root: string, name: string): string {
  const wd = join(root, name);
  mkdirSync(join(wd, 'step-00-raw-data', 'outputs'), { recursive: true });
  writeFileSync(join(wd, 'step-00-raw-data', 'outputs', 'data.csv'), `${name}-data`);
  mkdirSync(join(wd, 'step-01-report'), { recursive: true });
  mkdirSync(join(wd, 'step-2-foo'), { recursive: true });
  writeFileSync(join(wd, DAG_FILE), `version: 3
workdir: ${name}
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
  return wd;
}

describe('workdir new (v4)', () => {
  test('creates the v4 dag with the main axis owning a physical axis-1-main folder', () => {
    const root = tmp();
    const wd = newV4(root, 'artifact-case', ['--project', 'ppu', '--title', 'The Story', '--skill', 'hydro']);

    const dag = readDag(wd);
    expect(dag.version).toBe(4);
    expect(dag.workdir).toMatch(/^\d{4}-\d{2}-\d{2}-artifact-case$/);
    expect(dag.project).toBe('ppu');
    expect(dag.title).toBe('The Story');
    expect(dag.tags).toEqual(['skill:hydro']);
    expect(dag.created).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(dag.steps).toBeUndefined();
    expect(dag.axes).toEqual([
      { id: 'main', title: 'The Story', purpose: 'The Story', path: 'axis-1-main', steps: [] },
    ]);
    expect(existsSync(join(wd, 'axis-1-main'))).toBe(true);
  });

  test('refusing to create an existing workdir never reports success', () => {
    const root = tmp();
    const wd = newV4(root, 'dup-case');
    const before = dagBytes(wd);
    const r = runCli(['new', 'dup-case', '--root', root, '--json'], root);
    expect(r.code).not.toBe(0);
    expect(dagBytes(wd).equals(before)).toBe(true); // byte comparison — toBe is reference identity on Buffers
  });
});

describe('axis new / list / show', () => {
  test('axis new registers an ordinary axis with a physical folder independent of its id', () => {
    const root = tmp();
    const wd = newV4(root);
    const r = runCli(['axis', 'new', 'side-study', '--purpose', 'supporting investigation', '--title', 'Side', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({
      ok: true,
      committed: true,
      axis: 'side-study',
      path: 'axis-2-side-study',
      purpose: 'supporting investigation',
    });
    expect(typeof doc.operation).toBe('string');

    expect(existsSync(join(wd, 'axis-2-side-study'))).toBe(true);
    const dag = readDag(wd);
    expect(dag.axes[1]).toEqual({ id: 'side-study', title: 'Side', purpose: 'supporting investigation', path: 'axis-2-side-study', steps: [] });
  });

  test('invalid ids refuse untouched; duplicates refuse; folder numbering continues creation order', () => {
    const root = tmp();
    const wd = newV4(root);
    const before = dagBytes(wd);

    const slug = runCli(['axis', 'new', 'Bad_ID', '--purpose', 'p', '--workdir', wd, '--json'], root);
    expect(slug.code).toBe(2);
    refused(JSON.parse(slug.stdout));
    expect(dagBytes(wd).equals(before)).toBe(true); // byte comparison — toBe is reference identity on Buffers
    expect(readdirSync(wd).filter((d) => d.startsWith('axis-'))).toEqual(['axis-1-main']);

    expect(runCli(['axis', 'new', 'alpha', '--purpose', 'p', '--workdir', wd, '--json'], root).code).toBe(0);
    const dup = runCli(['axis', 'new', 'alpha', '--purpose', 'p', '--workdir', wd, '--json'], root);
    expect(dup.code).toBe(2);
    refused(JSON.parse(dup.stdout));

    // an unregistered leftover folder also skips to the next number
    mkdirSync(join(wd, 'axis-2-junk'));
    const r = runCli(['axis', 'new', 'beta', '--purpose', 'p', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).path).toBe('axis-3-beta');
  });

  test('missing purpose refuses; unknown axis id refuses axis show', () => {
    const root = tmp();
    const wd = newV4(root);
    const noPurpose = runCli(['axis', 'new', 'x', '--workdir', wd, '--json'], root);
    expect(noPurpose.code).toBe(2);
    refused(JSON.parse(noPurpose.stdout));

    const show = runCli(['axis', 'show', 'nope', '--workdir', wd, '--json'], root);
    expect(show.code).toBe(2);
    refused(JSON.parse(show.stdout));
  });

  test('axis list and show render human output by default and stable documents under --json', () => {
    const root = tmp();
    const wd = newV4(root);
    runCli(['step', 'new', 'first', '--axis', 'main', '--workdir', wd], root);
    runCli(['axis', 'new', 'side', '--purpose', 'support', '--workdir', wd], root);

    const human = runCli(['axis', 'list', '--workdir', wd], root);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('axes in ');
    expect(human.stdout).toContain('main');
    expect(human.stdout).toContain('axis-1-main');
    expect(human.stdout).not.toMatch(/^\{/);

    const doc = JSON.parse(runCli(['axis', 'list', '--workdir', wd, '--json'], root).stdout);
    expect(doc).toMatchObject({ ok: true, workdir: basename(wd) });
    expect(doc.axes).toHaveLength(2);
    expect(doc.axes[0]).toMatchObject({ id: 'main', path: 'axis-1-main', steps: [{ id: 'step-00-first', path: 'axis-1-main/step-00-first', status: 'in-progress' }] });
    expect(doc.axes[1].purpose).toBe('support');

    const show = JSON.parse(runCli(['axis', 'show', 'main', '--workdir', wd, '--json'], root).stdout);
    expect(show.axis).toEqual({ id: 'main', purpose: '', path: 'axis-1-main' });
    expect(show.steps).toHaveLength(1);
    expect(show.proposal).toBeUndefined();
  });
});

describe('step lifecycle', () => {
  test('per-axis creation-order numbering restarts; physical dirs and scaffolds land in the axis folder', () => {
    const root = tmp();
    const wd = newV4(root);
    runCli(['step', 'new', 'raw', '--axis', 'main', '--workdir', wd, '--json'], root);
    runCli(['axis', 'new', 'side', '--purpose', 'p', '--workdir', wd, '--json'], root);
    const r = runCli(['step', 'new', 'probe', '--axis', 'side', '--description', 'd', '--inputs', 'a.csv;b.csv', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: true, committed: true, axis: 'side', step: 'step-00-probe', path: 'axis-2-side/step-00-probe' });

    expect(existsSync(join(wd, 'axis-2-side', 'step-00-probe', 'README.md'))).toBe(true);
    expect(existsSync(join(wd, 'axis-2-side', 'step-00-probe', 'step-lint.md'))).toBe(true);
    const dag = readDag(wd);
    expect(dag.axes[0].steps.map((s: { id: string }) => s.id)).toEqual(['step-00-raw']);
    const probe = dag.axes[1].steps[0];
    expect(probe.id).toBe('step-00-probe');
    expect(probe.path).toBe('axis-2-side/step-00-probe');
    expect(probe.status).toBe('in-progress');
    expect(probe.description).toBe('d');
    expect(probe.inputs).toEqual(['a.csv', 'b.csv']);
    expect(probe.outputs).toEqual([]);
    expect(probe.updated).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('status transitions persist; invalid statuses refuse (exit 2)', () => {
    const root = tmp();
    const wd = newV4(root);
    runCli(['step', 'new', 'a', '--axis', 'main', '--workdir', wd], root);

    const r = runCli(['step', 'status', 'main/step-00-a', 'done', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: true, committed: true, axis: 'main', step: 'step-00-a', path: 'axis-1-main/step-00-a', status: 'done' });
    expect(readDag(wd).axes[0].steps[0].status).toBe('done');

    const bad = runCli(['step', 'status', 'main/step-00-a', 'bogus', '--workdir', wd, '--json'], root);
    expect(bad.code).toBe(2);
    refused(JSON.parse(bad.stdout));
    expect(readDag(wd).axes[0].steps[0].status).toBe('done');
  });

  test('declared io appends with dedup, --rm removes, and the document reports committed state', () => {
    const root = tmp();
    const wd = newV4(root);
    runCli(['step', 'new', 'a', '--axis', 'main', '--workdir', wd], root);

    const add = runCli(['step', 'io', 'main/step-00-a', '--inputs', 'x.csv;y.csv', '--outputs', 'o.csv', '--adhoc', 'note.md', '--workdir', wd, '--json'], root);
    expect(add.code).toBe(0);
    const added = JSON.parse(add.stdout);
    expect(added).toMatchObject({
      ok: true,
      committed: true,
      axis: 'main',
      step: 'step-00-a',
      inputs: ['x.csv', 'y.csv'],
      outputs: ['o.csv'],
      adhoc_outputs: ['note.md'],
    });

    runCli(['step', 'io', 'main/step-00-a', '--inputs', 'x.csv', '--workdir', wd], root);
    const rm = runCli(['step', 'io', 'main/step-00-a', '--rm', 'x.csv;note.md', '--workdir', wd, '--json'], root);
    expect(rm.code).toBe(0);
    expect(JSON.parse(rm.stdout)).toMatchObject({ inputs: ['y.csv'], outputs: ['o.csv'], adhoc_outputs: [] });

    const step = readDag(wd).axes[0].steps[0];
    expect(step.inputs).toEqual(['y.csv']);
    expect(step.outputs).toEqual(['o.csv']);
    expect(step.adhoc_outputs).toEqual([]);
  });

  test('supersede records the replacement and stays append-only; re-superseding aborts (exit 3)', () => {
    const root = tmp();
    const wd = newV4(root);
    runCli(['step', 'new', 'a', '--axis', 'main', '--workdir', wd], root);
    runCli(['step', 'new', 'b', '--axis', 'main', '--workdir', wd], root);

    const r = runCli(['step', 'supersede', 'main/step-00-a', 'main/step-01-b', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: true, committed: true, axis: 'main', step: 'step-00-a', old_step: 'main/step-00-a', new_step: 'main/step-01-b', new_axis: 'main' });

    const dag = readDag(wd);
    expect(dag.axes[0].steps.map((s: { id: string }) => s.id)).toEqual(['step-00-a', 'step-01-b']);
    expect(dag.axes[0].steps[0].superseded_by).toBe('step-01-b');

    runCli(['step', 'new', 'c', '--axis', 'main', '--workdir', wd], root);
    const again = runCli(['step', 'supersede', 'main/step-00-a', 'main/step-02-c', '--workdir', wd, '--json'], root);
    expect(again.code).toBe(3);
    const nonCommit = JSON.parse(again.stdout);
    expect(nonCommit).toMatchObject({ ok: false, committed: false, reason: 'stale-precondition' });
    // the failed supersede left the root unchanged
    expect(readDag(wd).axes[0].steps[0].superseded_by).toBe('step-01-b');
  });

  test('supersede resolves both endpoints independently — cross-axis replacements allowed', () => {
    const root = tmp();
    const wd = newV4(root);
    runCli(['step', 'new', 'a', '--axis', 'main', '--workdir', wd], root);
    runCli(['axis', 'new', 'side', '--purpose', 'p', '--workdir', wd], root);
    runCli(['step', 'new', 'b', '--axis', 'side', '--workdir', wd], root);

    const r = runCli(['step', 'supersede', 'side/step-00-b', 'main/step-00-a', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ old_step: 'side/step-00-b', new_step: 'main/step-00-a', new_axis: 'main' });
    expect(readDag(wd).axes[1].steps[0].superseded_by).toBe('main/step-00-a');
  });

  test('step show reports the full record; unknown selectors refuse', () => {
    const root = tmp();
    const wd = newV4(root);
    runCli(['step', 'new', 'a', '--axis', 'main', '--description', 'first', '--workdir', wd], root);

    const doc = JSON.parse(runCli(['step', 'show', 'main/step-00-a', '--workdir', wd, '--json'], root).stdout);
    expect(doc).toMatchObject({ ok: true, workdir: basename(wd), axis: 'main' });
    expect(doc.step).toMatchObject({ id: 'step-00-a', path: 'axis-1-main/step-00-a', status: 'in-progress', description: 'first', inputs: [], outputs: [], adhoc_outputs: [] });

    const human = runCli(['step', 'show', 'main/step-00-a', '--workdir', wd], root);
    expect(human.stdout).toContain('step: step-00-a');
    expect(human.stdout).toContain('status: in-progress');

    const missing = runCli(['step', 'show', 'main/step-09-x', '--workdir', wd, '--json'], root);
    expect(missing.code).toBe(2);
    refused(JSON.parse(missing.stdout));
  });
});

describe('scope selection', () => {
  // One shared fixture: main holds step-00-a, step-01-twin, step-02-unique;
  // side (axis-2-side) holds step-00-b and step-01-twin. Steps are created
  // once — scope tests only read or mutate already-isolated steps.
  let root = '';
  let wd = '';
  beforeAll(() => {
    root = tmp();
    wd = newV4(root, 'scope-fixture');
    runCli(['step', 'new', 'a', '--axis', 'main', '--workdir', wd], root);
    runCli(['step', 'new', 'twin', '--axis', 'main', '--workdir', wd], root);
    runCli(['step', 'new', 'unique', '--axis', 'main', '--workdir', wd], root);
    runCli(['axis', 'new', 'side', '--purpose', 'p', '--workdir', wd], root);
    runCli(['step', 'new', 'b', '--axis', 'side', '--workdir', wd], root);
    runCli(['step', 'new', 'twin', '--axis', 'side', '--workdir', wd], root);
    mkdirSync(join(wd, 'scratch-dir'));
  });

  test('cwd inside a registered step dir scopes bare commands to that step', () => {
    const inside = join(wd, 'axis-1-main', 'step-00-a');
    const shown = JSON.parse(runCli(['step', 'show', '--json'], inside).stdout);
    expect(shown.axis).toBe('main');
    expect(shown.step.id).toBe('step-00-a');

    const st = runCli(['step', 'status', 'done', '--json'], inside);
    expect(st.code).toBe(0);
    expect(JSON.parse(st.stdout)).toMatchObject({ axis: 'main', step: 'step-00-a', status: 'done' });
  });

  test('cwd inside an axis folder scopes bare ids to that axis; --axis overrides inference', () => {
    const insideAxis = join(wd, 'axis-2-side');
    const shown = JSON.parse(runCli(['step', 'show', 'step-00-b', '--json'], insideAxis).stdout);
    expect(shown.axis).toBe('side');

    // explicit --axis wins over the cwd-inferred axis
    const overridden = runCli(['step', 'show', 'step-00-a', '--axis', 'main', '--json'], insideAxis);
    expect(overridden.code).toBe(0);
    expect(JSON.parse(overridden.stdout).axis).toBe('main');
  });

  test('bare ids resolve only when globally unique; ambiguity and unknowns refuse', () => {
    const unique = JSON.parse(runCli(['step', 'show', 'step-02-unique', '--workdir', wd, '--json'], root).stdout);
    expect(unique.axis).toBe('main');

    // step-01-twin exists in BOTH axes — a bare id must refuse, never guess
    const ambiguous = runCli(['step', 'show', 'step-01-twin', '--workdir', wd, '--json'], root);
    expect(ambiguous.code).toBe(2);
    const doc = JSON.parse(ambiguous.stdout);
    refused(doc);
    expect(doc.error).toContain('main/step-01-twin');
    expect(doc.error).toContain('side/step-01-twin');

    const unknown = runCli(['step', 'show', 'step-09-nope', '--workdir', wd, '--json'], root);
    expect(unknown.code).toBe(2);
    refused(JSON.parse(unknown.stdout));
  });

  test('axis-scoped commands at the workdir root refuse without --axis — main is never silent', () => {
    const before = dagBytes(wd);
    const noAxis = runCli(['step', 'new', 'z', '--workdir', wd, '--json'], root);
    expect(noAxis.code).toBe(2);
    refused(JSON.parse(noAxis.stdout));
    expect(dagBytes(wd).equals(before)).toBe(true); // byte comparison — toBe is reference identity on Buffers

    const showNoSelector = runCli(['step', 'show', '--workdir', wd, '--json'], root);
    expect(showNoSelector.code).toBe(2);
    refused(JSON.parse(showNoSelector.stdout));
  });

  test('unregistered directories never infer scope', () => {
    const r = runCli(['step', 'show', '--json'], join(wd, 'scratch-dir'));
    expect(r.code).toBe(2);
    refused(JSON.parse(r.stdout));
  });

  test('a converted main axis at "." never claims the root either', () => {
    const convRoot = tmp();
    const legacy = legacyWorkdir(convRoot, '2026-08-15-conv-root');
    expect(runCli(['convert', '--workdir', legacy, '--json'], convRoot).code).toBe(0);
    const atConvertedRoot = runCli(['step', 'new', 'y', '--workdir', legacy, '--json'], convRoot);
    expect(atConvertedRoot.code).toBe(2);
    refused(JSON.parse(atConvertedRoot.stdout));
  });
});

describe('converted roots operate as v4', () => {
  test('converted steps resolve, mutate and keep verbatim ids/paths; new work lands correctly', () => {
    const root = tmp();
    const wd = legacyWorkdir(root, '2026-08-15-conv-flow');
    expect(runCli(['convert', '--workdir', wd, '--json'], root).code).toBe(0);

    const dag = readDag(wd);
    expect(dag.axes).toHaveLength(1);
    expect(dag.axes[0].id).toBe('main');
    expect(dag.axes[0].path).toBe('.');
    expect(dag.axes[0].steps.map((s: { id: string; path: string }) => [s.id, s.path])).toEqual([
      ['step-00-raw-data', 'step-00-raw-data'],
      ['step-01-report', 'step-01-report'],
      ['step-2-foo', 'step-2-foo'],
    ]);

    // selector + lifecycle on a converted step
    const st = runCli(['step', 'status', 'main/step-01-report', 'done', '--workdir', wd, '--json'], root);
    expect(st.code).toBe(0);
    expect(JSON.parse(st.stdout)).toMatchObject({ axis: 'main', step: 'step-01-report', path: 'step-01-report', status: 'done' });

    // cwd inference through the converted root-level step's registered path
    const shown = JSON.parse(runCli(['step', 'show', '--json'], join(wd, 'step-01-report')).stdout);
    expect(shown.axis).toBe('main');
    expect(shown.step.id).toBe('step-01-report');

    // ordinary axis creation: main owns '.', so the first axis folder is axis-1-<id>
    const ax = runCli(['axis', 'new', 'side', '--purpose', 'p', '--workdir', wd, '--json'], root);
    expect(ax.code).toBe(0);
    expect(JSON.parse(ax.stdout).path).toBe('axis-1-side');

    // new steps on the converted main land at the workdir root, numbering after the highest legacy number
    const fresh = runCli(['step', 'new', 'fresh', '--axis', 'main', '--workdir', wd, '--json'], root);
    expect(fresh.code).toBe(0);
    expect(JSON.parse(fresh.stdout)).toMatchObject({ step: 'step-03-fresh', path: 'step-03-fresh' });
    expect(existsSync(join(wd, 'step-03-fresh'))).toBe(true);
  });
});

describe('axis relocate', () => {
  const axisId = 'pa-report-2026-08-27';
  const destination = `axis-1-${axisId}`;
  const raw = 'step-00-raw';
  const ids = [
    'step-01-region-env-overview',
    'step-02-reference-met-station',
    'step-03-era5-longterm-wind',
    'step-04-turbine-selection',
    'step-05-power-generation',
  ];
  const sources = [...ids, raw];
  const inputs = [
    raw,
    `${raw}/observations.bin`,
    `${ids[0]}/outputs/artifact.bin`,
    `../${raw}/observations.bin`,
    `C:/archive/${raw}/observations.bin`,
    `${raw}-backup/observations.bin`,
    `provenance: ${raw}/observations.bin`,
    `${raw}/observations.bin (copied)`,
  ];
  const relocatedInputs = [
    `${destination}/${raw}`,
    `${destination}/${raw}/observations.bin`,
    `${destination}/${ids[0]}/outputs/artifact.bin`,
    ...inputs.slice(3),
  ];

  function fixture(): { root: string; wd: string } {
    const root = tmp();
    const wd = join(root, '2026-08-27-songyuan-pa-report');
    for (const id of sources) {
      mkdirSync(join(wd, id, 'outputs', 'empty'), { recursive: true });
      writeFileSync(join(wd, id, 'outputs', 'artifact.bin'), Buffer.from([0, 255, 13, 10, sources.indexOf(id)]));
      writeFileSync(join(wd, id, 'runtime.py'), `from pathlib import Path\nRAW = Path(__file__).resolve().parent.parent / "${raw}"\n`);
    }
    writeFileSync(join(wd, raw, 'observations.bin'), Buffer.from([255, 0, 128, 10]));
    writeDag(wd, {
      version: 3,
      workdir: basename(wd),
      project: 'songyuan',
      title: 'PA report',
      created: '2026-08-27',
      tags: ['skill:pa-report', 'preserve-me'],
      steps: ids.map((id) => ({
        id,
        status: 'done',
        description: `Keep provenance text ${raw}/observations.bin unchanged`,
        updated: '2026-08-27',
        inputs,
        outputs: [`${id}/outputs/artifact.bin`, 'outputs/artifact.bin'],
        adhoc_outputs: [raw, 'plots/local.png'],
      })),
    });
    const converted = runCli(['convert', '--axis', axisId, '--axis-purpose', 'Songyuan PA report', '--workdir', wd, '--json'], root);
    if (converted.code !== 0) throw new Error(`fixture conversion failed: ${converted.stdout}\n${converted.stderr}`);
    expect(readDag(wd).axes.map((axis: { id: string; path: string }) => [axis.id, axis.path]))
      .toEqual([['main', '.'], [axisId, '.']]);
    expect(readDag(wd).axes[0].steps).toEqual([]);
    return { root, wd };
  }

  function payloadBytes(wd: string): Record<string, string> {
    const files: Record<string, string> = {};
    function visit(dir: string, prefix: string): void {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (path === DAG_FILE) continue;
        if (entry.isDirectory()) visit(join(dir, entry.name), path);
        else files[path] = readFileSync(join(dir, entry.name)).toString('hex');
      }
    }
    visit(wd, '');
    return files;
  }

  function relocate(root: string, wd: string, extra: string[] = []): CliResult {
    const pathArgs = extra.includes('--path') ? [] : ['--path', destination];
    const includeArgs = extra.includes('--include') ? [] : ['--include', raw];
    return runCli(['axis', 'relocate', axisId, ...pathArgs, ...includeArgs, '--workdir', wd, '--json', ...extra], root);
  }

  test('moves all five registered steps and the unregistered raw sibling without changing metadata or payload bytes', () => {
    const { root, wd } = fixture();
    const before = readDag(wd);
    const payload = payloadBytes(wd);
    const r = relocate(root, wd);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({
      ok: true,
      committed: true,
      axis_id: axisId,
      old_path: '.',
      new_path: destination,
      changed: true,
    });
    expect(doc.moved).toHaveLength(sources.length);
    expect(doc.moved).toEqual(expect.arrayContaining(sources.map((path) => ({
      old_path: path,
      new_path: `${destination}/${path}`,
    }))));

    const expected = structuredClone(before);
    const axis = expected.axes[1];
    axis.path = destination;
    for (const step of axis.steps) {
      step.path = `${destination}/${step.id}`;
      step.inputs = relocatedInputs;
      step.outputs = [`${destination}/${step.id}/outputs/artifact.bin`, 'outputs/artifact.bin'];
      step.adhoc_outputs = [`${destination}/${raw}`, 'plots/local.png'];
    }
    expect(readDag(wd)).toEqual(expected);
    expect(readDag(wd).axes.flatMap((item: { steps: Array<{ id: string }> }) => item.steps.map((step) => step.id))).toEqual(ids);

    const relocatedPayload = Object.fromEntries(Object.entries(payload).map(([path, bytes]) => [
      sources.some((source) => path.startsWith(`${source}/`)) ? `${destination}/${path}` : path,
      bytes,
    ]));
    expect(payloadBytes(wd)).toEqual(relocatedPayload);
    for (const source of sources) {
      expect(existsSync(join(wd, source))).toBe(false);
      expect(existsSync(join(wd, destination, source, 'outputs', 'empty'))).toBe(true);
    }
    const shown = runCli(['step', 'show', '--json'], join(wd, destination, ids[2]));
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({ axis: axisId, step: { id: ids[2], path: `${destination}/${ids[2]}`, status: 'done' } });
  });

  test('rerunning the same explicit command is a byte-identical no-op with no additional axis folder', () => {
    const { root, wd } = fixture();
    expect(relocate(root, wd).code).toBe(0);
    const before = dagBytes(wd);
    const payload = payloadBytes(wd);
    const r = relocate(root, wd);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      ok: true,
      committed: false,
      axis_id: axisId,
      old_path: destination,
      new_path: destination,
      changed: false,
      moved: [],
    });
    expect(dagBytes(wd).equals(before)).toBe(true);
    expect(payloadBytes(wd)).toEqual(payload);
    expect(readdirSync(wd).filter((name) => name.startsWith('axis-'))).toEqual([destination]);
  });

  test('remaps live legacy I/O on other axes without changing relative, absolute, prose or lookalike references', () => {
    const { root, wd } = fixture();
    const dag = readDag(wd);
    const consumer = 'step-06-consumer';
    mkdirSync(join(wd, consumer));
    dag.axes[0].steps.push({
      id: consumer,
      path: consumer,
      status: 'done',
      inputs,
      outputs: [`${raw}/observations.bin`, 'outputs/local.bin'],
      adhoc_outputs: [raw, 'plots/local.png'],
      description: `${raw}/observations.bin is historical prose`,
    });
    writeDag(wd, dag);
    const beforeConsumer = structuredClone(readDag(wd).axes[0].steps[0]);
    expect(relocate(root, wd).code).toBe(0);
    expect(readDag(wd).axes[0]).toEqual({
      ...dag.axes[0],
      steps: [{
        ...beforeConsumer,
        inputs: relocatedInputs,
        outputs: [`${destination}/${raw}/observations.bin`, 'outputs/local.bin'],
        adhoc_outputs: [`${destination}/${raw}`, 'plots/local.png'],
      }],
    });
    expect(existsSync(join(wd, consumer))).toBe(true);
  });

  const refusals: Array<{ name: string; setup?: (wd: string) => void; args: string[] }> = [
    { name: 'missing companion', args: ['--include', 'step-00-missing'] },
    { name: 'overlapping companion directories', args: ['--include', `${raw};${raw}/outputs`] },
    { name: 'registered step overlaps a companion', args: ['--include', `${raw};${ids[0]}/outputs`] },
    { name: 'companion traversal', args: ['--include', '../outside'] },
    { name: 'destination traversal', args: ['--path', `../${destination}`] },
    { name: 'noncanonical destination', args: ['--path', 'reports'] },
    { name: 'existing empty destination', setup: (wd) => { mkdirSync(join(wd, destination)); }, args: [] },
    {
      name: 'existing populated destination',
      setup: (wd) => {
        mkdirSync(join(wd, destination));
        writeFileSync(join(wd, destination, 'keep.bin'), Buffer.from([9, 0, 255]));
      },
      args: [],
    },
    {
      name: 'companion owned by another root-backed axis',
      setup: (wd) => {
        const dag = readDag(wd);
        dag.axes[0].steps.push({ id: raw, path: raw, status: 'done', inputs: [], outputs: [], adhoc_outputs: [] });
        writeDag(wd, dag);
      },
      args: [],
    },
    {
      name: 'registered source enclosing another axis registered step',
      setup: (wd) => {
        const dag = readDag(wd);
        dag.axes[0].steps.push({ id: 'step-06-other-owner', path: `${ids[1]}/outputs`, status: 'done', inputs: [], outputs: [], adhoc_outputs: [] });
        writeDag(wd, dag);
      },
      args: [],
    },
    {
      name: 'companion enclosing another axis folder',
      setup: (wd) => {
        const dag = readDag(wd);
        mkdirSync(join(wd, raw, 'axis-2-other'));
        dag.axes.push({ id: 'other', purpose: 'separate ownership', path: `${raw}/axis-2-other`, steps: [] });
        writeDag(wd, dag);
      },
      args: [],
    },
  ];

  for (const scenario of refusals) {
    test(`refuses ${scenario.name} before moving any source`, () => {
      const { root, wd } = fixture();
      scenario.setup?.(wd);
      const before = dagBytes(wd);
      const payload = payloadBytes(wd);
      const folders = readdirSync(wd).sort();
      const r = relocate(root, wd, scenario.args);
      expect(r.code).toBe(2);
      refused(JSON.parse(r.stdout));
      expect(dagBytes(wd).equals(before)).toBe(true);
      expect(payloadBytes(wd)).toEqual(payload);
      expect(readdirSync(wd).sort()).toEqual(folders);
      for (const source of sources) expect(existsSync(join(wd, source))).toBe(true);
    });
  }

  test('a missing registered directory refuses before moving the other registered steps or raw', () => {
    const { root, wd } = fixture();
    const dag = readDag(wd);
    dag.axes[1].steps[4].path = 'step-05-missing';
    writeDag(wd, dag);
    const before = dagBytes(wd);
    const payload = payloadBytes(wd);
    const r = relocate(root, wd);
    expect(r.code).toBe(2);
    refused(JSON.parse(r.stdout));
    expect(dagBytes(wd).equals(before)).toBe(true);
    expect(payloadBytes(wd)).toEqual(payload);
    expect(existsSync(join(wd, destination))).toBe(false);
    for (const source of sources) expect(existsSync(join(wd, source))).toBe(true);
  });

  for (const failure of ['second-payload-move', 'dag-commit'] as const) {
    test(`rolls back directories and original DAG bytes after an ordinary ${failure} failure`, () => {
      const { wd } = fixture();
      const before = dagBytes(wd);
      const payload = payloadBytes(wd);
      const folders = readdirSync(wd).sort();
      const coreUrl = new URL('../src/core/v4.ts', import.meta.url).href;
      const childSource = `
        import * as realFs from 'node:fs';
        import { join } from 'node:path';
        import { mock } from 'bun:test';
        const root = ${JSON.stringify(wd)};
        const failure = ${JSON.stringify(failure)};
        const normalize = (path) => String(path).replaceAll('\\\\', '/');
        const sourcePaths = new Set(${JSON.stringify(sources)}.map((source) => normalize(join(root, source))));
        const dagPath = normalize(join(root, ${JSON.stringify(DAG_FILE)}));
        const rename = realFs.renameSync;
        let moves = 0;
        let injected = false;
        const wrappedFs = {
          ...realFs,
          renameSync(from, to) {
            const isPayloadMove = sourcePaths.has(normalize(from));
            if (isPayloadMove) moves++;
            if (!injected && (
              (failure === 'second-payload-move' && isPayloadMove && moves === 2) ||
              (failure === 'dag-commit' && normalize(to) === dagPath)
            )) {
              injected = true;
              throw new Error('injected ordinary relocation failure: ' + failure);
            }
            return rename(from, to);
          },
        };
        mock.module('node:fs', () => wrappedFs);
        mock.module('fs', () => wrappedFs);
        // Load only after scoped mocks are installed; static imports would bypass this test boundary.
        const { relocateAxisV4 } = await import(${JSON.stringify(coreUrl)});
        try {
          await relocateAxisV4(root, ${JSON.stringify(axisId)}, {
            path: ${JSON.stringify(destination)},
            include: [${JSON.stringify(raw)}],
          });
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
        error: expect.stringContaining('injected ordinary relocation failure'),
      });
      expect(dagBytes(wd).equals(before)).toBe(true);
      expect(payloadBytes(wd)).toEqual(payload);
      expect(readdirSync(wd).sort()).toEqual(folders);
      expect(existsSync(join(wd, destination))).toBe(false);
      for (const source of sources) expect(existsSync(join(wd, source))).toBe(true);
    });
  }
});

describe('metadata and import on v4', () => {
  test('title, tag add/rm and archive work on v4 with the shared contract', () => {
    const root = tmp();
    const wd = newV4(root);

    const t1 = JSON.parse(runCli(['title', 'Fresh Title', '--workdir', wd, '--json'], root).stdout);
    expect(t1).toMatchObject({ ok: true, committed: true, workdir: basename(wd), title: 'Fresh Title' });
    expect(typeof t1.operation).toBe('string');
    expect(readDag(wd).title).toBe('Fresh Title');

    const tagAdd = JSON.parse(runCli(['tag', 'add', 'hydro', '--workdir', wd, '--json'], root).stdout);
    expect(tagAdd).toMatchObject({ ok: true, committed: true, action: 'add', tag: 'hydro' });
    runCli(['tag', 'add', 'hydro', '--workdir', wd], root); // dedup on repeat
    expect(readDag(wd).tags).toEqual(['hydro']);

    const tagRm = JSON.parse(runCli(['tag', 'rm', 'hydro', '--workdir', wd, '--json'], root).stdout);
    expect(tagRm).toMatchObject({ ok: true, committed: true, action: 'rm', tag: 'hydro' });
    expect(readDag(wd).tags).toEqual([]);

    const archived = JSON.parse(runCli(['archive', '--workdir', wd, '--json'], root).stdout);
    expect(archived).toMatchObject({ ok: true, committed: true, archived: true });
    const off = JSON.parse(runCli(['archive', '--off', '--workdir', wd, '--json'], root).stdout);
    expect(off).toMatchObject({ ok: true, committed: true, archived: false });
    expect(readDag(wd).archived).toBe(false);

    // every mutation reported a distinct operation id
    expect(new Set([t1.operation, tagAdd.operation, tagRm.operation, archived.operation, off.operation]).size).toBe(5);

    // human output stays the default for v4 metadata mutations
    const human = runCli(['title', 'Human Title', '--workdir', wd], root);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('title: Human Title');
    expect(human.stdout).toContain('operation: ');
    expect(human.stdout).not.toMatch(/^\{/);
    expect(readDag(wd).title).toBe('Human Title');
  });

  test('hard-copy import into v4 installs at the registered path with provenance, inputs untouched', () => {
    const root = tmp();
    const src = legacyWorkdir(root, '2026-06-01-import-src');
    const wd = newV4(root);
    runCli(['step', 'new', 'consume', '--axis', 'main', '--workdir', wd], root);

    const r = runCli(['import', src, 'step-00-raw-data', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({
      ok: true,
      committed: true,
      source: '2026-06-01-import-src',
      sourceStep: 'step-00-raw-data',
      axis: 'main',
      step: 'step-00-consume',
      path: 'axis-1-main/step-00-consume',
      files: 1,
    });
    expect(typeof doc.operation).toBe('string');
    expect(readFileSync(join(wd, 'axis-1-main', 'step-00-consume', 'imported', '2026-06-01-import-src', 'step-00-raw-data', 'outputs', 'data.csv'), 'utf8'))
      .toBe('2026-06-01-import-src-data');

    const step = readDag(wd).axes[0].steps.find((s: { id: string }) => s.id === 'step-00-consume');
    expect(step.imported_from).toHaveLength(1);
    expect(step.imported_from[0]).toMatchObject({ workdir: '2026-06-01-import-src', step: 'step-00-raw-data', path: 'outputs/data.csv' });
    // import never touches step inputs — the io command owns them
    expect(step.inputs).toEqual([]);
  });

  test('import --into accepts AXIS/STEP and unique bare ids; cross-axis ambiguity refuses', () => {
    const root = tmp();
    const src = legacyWorkdir(root, '2026-06-01-import-src2');
    const wd = newV4(root);
    runCli(['axis', 'new', 'side', '--purpose', 'p', '--workdir', wd], root);
    runCli(['step', 'new', 'raw', '--axis', 'main', '--workdir', wd], root);
    runCli(['step', 'new', 'raw', '--axis', 'side', '--workdir', wd], root);

    // default target is ambiguous across axes (both raw steps)
    const ambiguous = runCli(['import', src, 'step-00-raw-data', '--workdir', wd, '--json'], root);
    expect(ambiguous.code).toBe(2);
    const ambDoc = JSON.parse(ambiguous.stdout);
    refused(ambDoc);
    expect(ambDoc.error).toContain('main/step-00-raw');
    expect(ambDoc.error).toContain('side/step-00-raw');

    // canonical AXIS/STEP selector resolves it
    const sel = runCli(['import', src, 'step-00-raw-data', '--workdir', wd, '--into', 'side/step-00-raw', '--json'], root);
    expect(sel.code).toBe(0);
    expect(JSON.parse(sel.stdout)).toMatchObject({ axis: 'side', step: 'step-00-raw', path: 'axis-2-side/step-00-raw' });
    expect(existsSync(join(wd, 'axis-2-side', 'step-00-raw', 'imported', '2026-06-01-import-src2', 'step-00-raw-data', 'outputs', 'data.csv'))).toBe(true);

    // a globally unique bare id still works
    runCli(['step', 'new', 'unique', '--axis', 'main', '--workdir', wd], root);
    const bare = runCli(['import', src, 'step-00-raw-data', '--workdir', wd, '--into', 'step-01-unique', '--json'], root);
    expect(bare.code).toBe(0);
    expect(JSON.parse(bare.stdout)).toMatchObject({ axis: 'main', step: 'step-01-unique' });

    const missing = runCli(['import', src, 'step-00-raw-data', '--workdir', wd, '--into', 'nope/step-09-x', '--json'], root);
    expect(missing.code).toBe(2);
    refused(JSON.parse(missing.stdout));
  });

  test('v4 commands refuse legacy roots with the conversion instruction; legacy writers refuse v4', () => {
    const root = tmp();
    const legacy = legacyWorkdir(root, '2026-06-02-still-legacy');

    const axisList = runCli(['axis', 'list', '--workdir', legacy, '--json'], root);
    expect(axisList.code).toBe(2);
    const doc = JSON.parse(axisList.stdout);
    refused(doc);
    expect(doc.error).toContain('workdir convert');

    const stepNew = runCli(['step', 'new', 'x', '--axis', 'main', '--workdir', legacy, '--json'], root);
    expect(stepNew.code).toBe(2);
    refused(JSON.parse(stepNew.stdout));

    // legacy mutation commands refuse the v4 root with the old-writer refusal (exit 3 source drift)
    const v4 = newV4(root, 'already-v4');
    const oldWriter = runCli(['new-step', 'x', '--workdir', v4], root);
    expect(oldWriter.code).toBe(3);
    const nonCommit = JSON.parse(oldWriter.stdout);
    expect(nonCommit).toMatchObject({ ok: false, committed: false, reason: 'source-drift' });
    expect(nonCommit.error).toContain('upgrade');
  });

  test('steady-state metadata commands refuse a legacy root with the conversion instruction, leaving it untouched', () => {
    const root = tmp();
    const legacy = legacyWorkdir(root, '2026-06-03-steady-refusals');
    const before = dagBytes(legacy);

    const refusals: Array<[string, string[]]> = [
      ['status', ['status']],
      ['title', ['title', 'New Title']],
      ['tag add', ['tag', 'add', 'triage']],
      ['tag rm', ['tag', 'rm', 'triage']],
      ['archive', ['archive']],
      ['import', ['import', legacy, 'step-00-raw-data']],
    ];
    for (const [name, args] of refusals) {
      const r = runCli([...args, '--workdir', legacy, '--json'], root);
      expect(r.code, name).toBe(2);
      const doc = JSON.parse(r.stdout);
      refused(doc);
      expect(doc.error, name).toContain('workdir convert');
    }

    // every refusal is a non-commit: the legacy root is byte-for-byte intact
    expect(dagBytes(legacy).equals(before)).toBe(true);
  });
});

describe('twelve-non-raw-step proposal', () => {
  function plantSteps(wd: string, ids: string[]): void {
    const dag = readDag(wd);
    dag.axes[0].steps = ids.map((id) => ({
      id,
      path: `axis-1-main/${id}`,
      status: 'done',
      inputs: [],
      outputs: [],
      adhoc_outputs: [],
    }));
    writeDag(wd, dag);
  }

  test('reaching twelve non-raw steps proposes a split; eleven stays quiet; nothing is created', () => {
    const root = tmp();
    const wd = newV4(root);
    // eleven non-raw steps: below the threshold
    plantSteps(wd, 'abcdefghijk'.split('').map((c, i) => `step-${String(i).padStart(2, '0')}-${c}`));

    const quiet = JSON.parse(runCli(['axis', 'show', 'main', '--workdir', wd, '--json'], root).stdout);
    expect(quiet.proposal).toBeUndefined();

    const r = runCli(['step', 'new', 'l', '--axis', 'main', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.committed).toBe(true);
    expect(doc.step).toBe('step-11-l');
    expect(doc.proposal).toBeDefined();
    expect(doc.proposal.non_raw_steps).toBe(12);
    expect(doc.proposal.hint).toContain('nothing was created automatically');
    // informational only: exit 0, no automatic continuation or axis creation
    expect(readdirSync(wd).filter((d) => d.startsWith('axis-')).sort()).toEqual(['axis-1-main']);

    const human = runCli(['axis', 'show', 'main', '--workdir', wd], root);
    expect(human.stdout).toContain('proposal:');
    const showDoc = JSON.parse(runCli(['axis', 'show', 'main', '--workdir', wd, '--json'], root).stdout);
    expect(showDoc.proposal.non_raw_steps).toBe(12);

    const listDoc = JSON.parse(runCli(['axis', 'list', '--workdir', wd, '--json'], root).stdout);
    expect(listDoc.axes[0].proposal.non_raw_steps).toBe(12);
    expect(listDoc.axes[0].steps).toHaveLength(12);
  });

  test('a raw intake step does not count toward the twelve', () => {
    const root = tmp();
    const wd = newV4(root);
    // step-00-raw plus eleven non-raw steps: creating another lands at twelve
    // non-raw — the proposal counts 12, proving the raw step is excluded
    plantSteps(wd, ['step-00-raw', ...'abcdefghijk'.split('').map((c, i) => `step-${String(i + 1).padStart(2, '0')}-${c}`)]);

    const r = runCli(['step', 'new', 'l', '--axis', 'main', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).proposal?.non_raw_steps).toBe(12);
  });
});

describe('non-commit invariants', () => {
  test('failed v4 mutations leave the root byte-identical and never emit a success document', () => {
    const root = tmp();
    const wd = newV4(root);
    runCli(['axis', 'new', 'alpha', '--purpose', 'p', '--workdir', wd], root);
    const before = dagBytes(wd);

    const dup = runCli(['axis', 'new', 'alpha', '--purpose', 'p', '--workdir', wd], root);
    expect(dup.code).toBe(2);
    expect(dup.stdout).not.toContain('"ok": true');
    expect(dagBytes(wd).equals(before)).toBe(true); // byte comparison — toBe is reference identity on Buffers
    expect(readdirSync(wd).filter((d) => d.startsWith('axis-')).sort()).toEqual(['axis-1-main', 'axis-2-alpha']);
  });

  test('a drifted v4 root aborts mutations with exit 3 source-drift', () => {
    const root = tmp();
    const wd = newV4(root);
    // parseable yaml that is not a valid v4 root (axes: [] violates min(1)) —
    // an unparseable file would be a legacy-refusal (exit 2), not v4 drift
    writeFileSync(join(wd, DAG_FILE), 'version: 4\nworkdir: drifted\ntags: []\naxes: []\n');

    const r = runCli(['axis', 'new', 'x', '--purpose', 'p', '--workdir', wd, '--json'], root);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, committed: false, reason: 'source-drift' });
  });
});
