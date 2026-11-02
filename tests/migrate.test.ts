import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');

function runCli(args: string[], cwd: string) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-mig-'));
}

const readDag = (wd: string) => parse(readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8'));

describe('workdir migrate (single)', () => {
  test('v1-map rewrites to v3 with verbatim step ids and paths', () => {
    const root = tmp();
    const wd = join(root, '2026-05-30-legacy-map');
    mkdirSync(join(wd, 'step-0-raw-data'), { recursive: true });
    mkdirSync(join(wd, 'step-1-extract'), { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), `steps:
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

    const r = runCli(['migrate', '--workdir', wd], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, format: 'v1-map', migrated: true });

    const dag = readDag(wd);
    expect(dag.version).toBe(3);
    expect(dag.steps.map((s: { id: string }) => s.id)).toEqual(['step-0-raw-data', 'step-1-extract']);
    expect(dag.steps.map((s: { status: string }) => s.status)).toEqual(['done', 'done']);
    expect(dag.steps[0].description).toBe('raw data');
    expect(dag.steps[0].outputs).toEqual(['timeseries/*.parquet']);
    expect(dag.steps[1].inputs).toEqual(['../step-0-raw-data/timeseries/*.parquet']);
    expect(dag.steps[1].outputs).toEqual(['outputs/cleaned.parquet']);
  });

  test('v1-list rewrites to v3 preserving absolute and (copied) inputs', () => {
    const root = tmp();
    const wd = join(root, '2026-08-12-legacy-list');
    mkdirSync(wd, { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), `workdir: 2026-08-12-legacy-list
steps:
  - id: step-00-raw-data
    inputs: []
    outputs:
      - data.csv
  - id: step-01-analysis
    inputs:
      - ../step-00-raw-data/data.csv
      - C:\\abs\\path\\ref.parquet (copied)
    outputs:
      - outputs/result.json
`);

    const r = runCli(['migrate', '--workdir', wd], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, format: 'v1-list', migrated: true });

    const dag = readDag(wd);
    expect(dag.version).toBe(3);
    expect(dag.workdir).toBe('2026-08-12-legacy-list');
    expect(dag.steps.map((s: { id: string }) => s.id)).toEqual(['step-00-raw-data', 'step-01-analysis']);
    expect(dag.steps[1].inputs).toEqual([
      '../step-00-raw-data/data.csv',
      'C:\\abs\\path\\ref.parquet (copied)',
    ]);
    expect(dag.steps[1].outputs).toEqual(['outputs/result.json']);
  });

  test('migrate on an already-v2 workdir is a no-op', () => {
    const root = tmp();
    const wd = join(root, '2026-01-03-v2');
    mkdirSync(wd, { recursive: true });
    const original = 'version: 2\nworkdir: 2026-01-03-v2\nsteps: []\n';
    writeFileSync(join(wd, 'workdir-dag.yaml'), original);

    const r = runCli(['migrate', '--workdir', wd], root);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, format: 'v2', migrated: false });
    expect(readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8')).toBe(original);
  });
});

describe('workdir migrate --all', () => {
  test('migrates each legacy workdir under a root and skips v2', () => {
    const root = tmp();

    const a = join(root, '2026-01-01-legacy-a');
    mkdirSync(join(a, 'step-0-x'), { recursive: true });
    writeFileSync(join(a, 'workdir-dag.yaml'), 'steps:\n  step-0-x:\n    outputs: [o.csv]\n');

    const b = join(root, '2026-01-02-legacy-b');
    mkdirSync(b, { recursive: true });
    writeFileSync(join(b, 'workdir-dag.yaml'), 'steps:\n  - id: step-0-y\n    outputs: [o2.csv]\n');

    const c = join(root, '2026-01-03-v2');
    mkdirSync(c, { recursive: true });
    const v2text = 'version: 2\nworkdir: 2026-01-03-v2\nsteps: []\n';
    writeFileSync(join(c, 'workdir-dag.yaml'), v2text);

    mkdirSync(join(root, 'not-a-workdir'), { recursive: true });

    const r = runCli(['migrate', '--all', '--root', root], root);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.migrated).toBe(2);

    const byWorkdir = Object.fromEntries(out.results.map((x: { workdir: string }) => [x.workdir, x]));
    expect(byWorkdir['2026-01-01-legacy-a'].format).toBe('v1-map');
    expect(byWorkdir['2026-01-01-legacy-a'].migrated).toBe(true);
    expect(byWorkdir['2026-01-02-legacy-b'].format).toBe('v1-list');
    expect(byWorkdir['2026-01-02-legacy-b'].migrated).toBe(true);
    expect(byWorkdir['2026-01-03-v2'].migrated).toBe(false);

    expect(readDag(a).version).toBe(3);
    expect(readDag(b).version).toBe(3);
    expect(readFileSync(join(c, 'workdir-dag.yaml'), 'utf8')).toBe(v2text);
  });
});

describe('migration safety (mandatory)', () => {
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

  test('after migrate, every non-md file byte-identical, folder names identical, only workdir-dag.yaml differs', () => {
    const root = tmp();
    const wd = join(root, '2026-06-01-legacy-safe');
    mkdirSync(join(wd, 'step-0-raw-data', 'outputs'), { recursive: true });
    mkdirSync(join(wd, 'step-1-analysis'), { recursive: true });

    writeFileSync(join(wd, 'step-0-raw-data', 'outputs', 'data.parquet'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0xfd]));
    writeFileSync(join(wd, 'step-1-analysis', 'script.py'), 'print("hi")\n');
    writeFileSync(join(wd, 'notes.txt'), 'top-level notes\n');
    writeFileSync(join(wd, 'step-0-raw-data', 'README.md'), '# raw data\n');
    writeFileSync(join(wd, 'workdir-dag.yaml'), `steps:
  step-0-raw-data:
    inputs: []
    outputs: [outputs/data.parquet]
  step-1-analysis:
    inputs: [../step-0-raw-data/outputs/data.parquet]
    outputs: [out.json]
`);

    const before = snapshot(wd);
    const r = runCli(['migrate', '--workdir', wd], root);
    expect(r.code).toBe(0);
    const after = snapshot(wd);

    expect(after.dirs.sort()).toEqual(before.dirs.sort());
    expect([...after.files.keys()].sort()).toEqual([...before.files.keys()].sort());

    const changed = [...before.files.keys()].filter((k) => !before.files.get(k)!.equals(after.files.get(k)!));
    expect(changed).toEqual(['workdir-dag.yaml']);

    const dag = readDag(wd);
    expect(dag.version).toBe(3);
    expect(dag.steps.map((s: { id: string }) => s.id)).toEqual(['step-0-raw-data', 'step-1-analysis']);
  });
});
