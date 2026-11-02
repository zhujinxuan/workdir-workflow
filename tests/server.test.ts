import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkdirConfig } from '../src/core/schema.ts';
import { startServer } from '../src/server/serve.ts';
import { appendEvent } from '../src/server/events.ts';

let base: string;
let port: number;
let srv: ReturnType<typeof startServer>;

function writeWorkdir(dir: string, dagYaml: string, tasks: Record<string, string> = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workdir-dag.yaml'), dagYaml, 'utf8');
  for (const [stepDir, tasksYaml] of Object.entries(tasks)) {
    const sd = join(dir, stepDir);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, 'tasks.yaml'), tasksYaml, 'utf8');
  }
}

const V2_BASIC = `version: 2
workdir: 2026-08-01-v2-basic
title: Basic v2
tags:
  - skill:greedy-turbine-select
  - demo
created: 2026-08-01
archived: false
steps:
  - id: step-00-raw
    description: gather raw data
    status: done
    updated: 2026-08-02
    inputs: []
    outputs:
      - outputs/raw.parquet
    adhoc_outputs: []
  - id: step-01-extract
    description: extract features
    status: in-progress
    updated: 2026-08-03
    inputs:
      - ../step-00-raw/outputs/raw.parquet
    outputs:
      - outputs/features.csv
    adhoc_outputs: []
`;

const V2_BASIC_TASKS = {
  'step-01-extract': `tasks:
  - id: t1
    title: Re-run extraction
    status: doing
    created: 2026-08-03
    updated: 2026-08-04
    artifacts:
      - outputs/features.csv
`,
};

const V1_LIST = `steps:
  - id: step-00-ingest
    description: ingest
    outputs:
      - outputs/in.parquet
  - id: step-01-clean
    description: clean
    inputs:
      - ../step-00-ingest/outputs/in.parquet
    outputs:
      - outputs/clean.parquet
`;

const V1_MAP = `steps:
  step-00-ingest:
    description: ingest
    outputs:
      - outputs/in.parquet
  step-01-clean:
    description: clean
    inputs:
      - ../step-00-ingest/outputs/in.parquet
    outputs:
      - outputs/clean.parquet
`;

const CORRUPT = `version: 2
workdir: 2026-08-04-corrupt
steps:
  - id: step-00
    status: [unclosed
`;

const CROSS = `version: 2
workdir: 2026-08-05-cross
steps:
  - id: step-00-consume
    description: consume sibling workdir output
    status: done
    updated: 2026-08-05
    inputs:
      - ../../2026-08-01-v2-basic/step-00-raw/outputs/raw.parquet
    outputs:
      - plots/result.png
`;

const COPIED = `version: 2
workdir: 2026-08-06-copied
steps:
  - id: step-00-src
    description: source
    status: done
    updated: 2026-08-06
    outputs:
      - outputs/src.parquet
  - id: step-01-use
    description: use copied
    status: done
    updated: 2026-08-06
    inputs:
      - ../step-00-src/outputs/src.parquet (copied)
    outputs:
      - outputs/final.parquet
`;

const ARCHIVED = `version: 2
workdir: 2026-08-07-archived
archived: true
steps: []
`;

const DORMANT = `version: 2
workdir: 2026-08-08-dormant
steps:
  - id: step-00-done
    description: old work
    status: done
    updated: 2020-01-01
    outputs:
      - outputs/old.parquet
`;

const EVENT_ACTIVE = `version: 2
workdir: 2026-08-09-event-active
steps:
  - id: step-00-done
    description: old work
    status: done
    updated: 2020-01-01
    outputs:
      - outputs/old.parquet
`;

const NESTED = `version: 2
workdir: 2026-08-10-nested
title: Nested
steps:
  - id: step-00-a
    description: nested work
    status: done
    updated: 2020-01-01
`;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'workdir-index-test-'));
  const mainRoot = join(base, 'main');
  const devRoot = join(base, 'developing');

  writeWorkdir(join(mainRoot, '2026-08-01-v2-basic'), V2_BASIC, V2_BASIC_TASKS);
  writeWorkdir(join(mainRoot, '2026-08-02-legacy-list'), V1_LIST);
  writeWorkdir(join(mainRoot, '2026-08-03-legacy-map'), V1_MAP);
  writeWorkdir(join(mainRoot, '2026-08-04-corrupt'), CORRUPT);
  writeWorkdir(join(mainRoot, '2026-08-05-cross'), CROSS);
  writeWorkdir(join(mainRoot, '2026-08-06-copied'), COPIED);
  writeWorkdir(join(mainRoot, '2026-08-07-archived'), ARCHIVED);
  writeWorkdir(join(mainRoot, '2026-08-08-dormant'), DORMANT);
  writeWorkdir(join(mainRoot, '2026-08-09-event-active'), EVENT_ACTIVE);
  writeWorkdir(join(devRoot, 'project-a', '2026-08-10-nested'), NESTED);

  const cfg: WorkdirConfig = { port: 0, activeDays: 7, roots: { main: mainRoot, developing: devRoot }, archiveRoots: [], defaultRoot: 'developing' };
  srv = startServer({ config: cfg, eventsDbPath: join(base, 'events.db') });
  port = srv.port;
});

afterAll(() => {
  srv.stop();
});

const api = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);

describe('workdir-index read API', () => {
  test('board lists all workdirs incl. legacy formats and a drift card', async () => {
    const res = await api('/api/workdirs');
    expect(res.status).toBe(200);
    const list = await res.json();
    const ids = list.map((x: { id: string }) => x.id).sort();
    expect(ids).toEqual(
      expect.arrayContaining([
        '2026-08-01-v2-basic',
        '2026-08-02-legacy-list',
        '2026-08-03-legacy-map',
        '2026-08-04-corrupt',
        '2026-08-05-cross',
        '2026-08-06-copied',
        '2026-08-07-archived',
        '2026-08-08-dormant',
        '2026-08-09-event-active',
        '2026-08-10-nested',
      ]),
    );

    const basic = list.find((x: { id: string }) => x.id === '2026-08-01-v2-basic');
    expect(basic).toMatchObject({ status: 'active', stepsTotal: 2, stepsDone: 1, root: 'main' });
    expect(basic.tags).toContain('skill:greedy-turbine-select');

    const corrupt = list.find((x: { id: string }) => x.id === '2026-08-04-corrupt');
    expect(corrupt.drift.length).toBeGreaterThan(0);

    const byStatus = Object.fromEntries(list.map((x: { id: string; status: string }) => [x.id, x.status]));
    expect(byStatus['2026-08-07-archived']).toBe('archived');
    expect(byStatus['2026-08-08-dormant']).toBe('dormant');
    expect(byStatus['2026-08-02-legacy-list']).toBe('dormant');
    expect(byStatus['2026-08-09-event-active']).toBe('dormant');
  });

  test('tag filter narrows to the tagged workdir', async () => {
    const res = await api('/api/workdirs?tag=skill:greedy-turbine-select&q=&since=');
    expect(res.status).toBe(200);
    const list = await res.json();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe('2026-08-01-v2-basic');
  });

  test('q and since filters work', async () => {
    const qRes = await api('/api/workdirs?q=extract');
    const qList = await qRes.json();
    expect(qList.map((x: { id: string }) => x.id)).toEqual(['2026-08-01-v2-basic']);

    const sinceRes = await api('/api/workdirs?since=2026-08-01');
    const sinceList = await sinceRes.json();
    const ids = sinceList.map((x: { id: string }) => x.id);
    expect(ids).toEqual(
      expect.arrayContaining(['2026-08-01-v2-basic', '2026-08-05-cross', '2026-08-06-copied']),
    );
    expect(ids).not.toContain('2026-08-08-dormant');
    expect(ids).not.toContain('2026-08-02-legacy-list');
    expect(ids).not.toContain('2026-08-04-corrupt');
    expect(ids).not.toContain('2026-08-07-archived');
  });

  test('detail returns derived steps, outputs, edges and deliverables (legacy tasks.yaml inert)', async () => {
    const res = await api('/api/workdirs/2026-08-01-v2-basic');
    expect(res.status).toBe(200);
    const detail = await res.json();

    expect(detail.id).toBe('2026-08-01-v2-basic');
    expect(detail.status).toBe('active');
    expect(detail.tasks).toBeUndefined();

    const raw = detail.steps.find((s: { id: string }) => s.id === 'step-00-raw');
    expect(raw.outputs).toContainEqual({
      path: 'outputs/raw.parquet',
      kind: 'data',
      terminal: false,
      consumedBy: ['step-01-extract'],
    });

    const extract = detail.steps.find((s: { id: string }) => s.id === 'step-01-extract');
    expect(extract.status).toBe('in-progress');
    expect(extract.inputs).toContainEqual({
      raw: '../step-00-raw/outputs/raw.parquet',
      resolved: '../step-00-raw/outputs/raw.parquet',
      cut: false,
      crossWorkdir: false,
    });
    expect(extract.outputs).toContainEqual({
      path: 'outputs/features.csv',
      kind: 'data',
      terminal: true,
      consumedBy: [],
    });
    expect(extract.tasks).toBeUndefined();

    expect(detail.edges).toContainEqual({ from: 'step-00-raw', to: 'step-01-extract', cut: false });

    // every step output surfaces as a deliverable; files absent on disk → mtime null, batch -1
    expect(detail.deliverables).toHaveLength(2);
    expect(detail.deliverables).toContainEqual({
      step: 'step-00-raw',
      path: 'outputs/raw.parquet',
      kind: 'data',
      mtime: null,
      batch: -1,
    });
    expect(detail.deliverables).toContainEqual({
      step: 'step-01-extract',
      path: 'outputs/features.csv',
      kind: 'data',
      mtime: null,
      batch: -1,
    });
  });

  test('(copied) input becomes a dotted cut edge', async () => {
    const detail = await (await api('/api/workdirs/2026-08-06-copied')).json();
    expect(detail.edges).toContainEqual({ from: 'step-00-src', to: 'step-01-use', cut: true });
    const use = detail.steps.find((s: { id: string }) => s.id === 'step-01-use');
    expect(use.inputs[0]).toMatchObject({
      raw: '../step-00-src/outputs/src.parquet (copied)',
      resolved: '../step-00-src/outputs/src.parquet',
      cut: true,
      crossWorkdir: false,
    });
  });

  test('cross-workdir input is flagged and produces no in-workdir edge', async () => {
    const detail = await (await api('/api/workdirs/2026-08-05-cross')).json();
    const consume = detail.steps.find((s: { id: string }) => s.id === 'step-00-consume');
    expect(consume.inputs[0].crossWorkdir).toBe(true);
    expect(consume.inputs[0].cut).toBe(false);
    expect(detail.edges).toEqual([]);
    expect(consume.outputs[0]).toMatchObject({ path: 'plots/result.png', kind: 'visual', terminal: true });
  });

  test('archived status filter and workdirs nested under developing are found', async () => {
    const archived = await (await api('/api/workdirs?status=archived')).json();
    expect(archived.map((x: { id: string }) => x.id)).toContain('2026-08-07-archived');

    const all = await (await api('/api/workdirs')).json();
    expect(all.map((x: { id: string }) => x.id)).toContain('2026-08-10-nested');
  });

  test('project rides the card and detail JSON for workdirs nested under the default root', async () => {
    const list = await (await api('/api/workdirs')).json();
    const nested = list.find((x: { id: string }) => x.id === '2026-08-10-nested');
    expect(nested.project).toBe('project-a'); // v2 dag → derived from the middle path component
    const flat = list.find((x: { id: string }) => x.id === '2026-08-01-v2-basic');
    expect(flat.project).toBeUndefined(); // under `main`, not the default root

    const detail = await (await api('/api/workdirs/2026-08-10-nested')).json();
    expect(detail.project).toBe('project-a');
  });

  test('a recent event flips a dormant workdir to active', async () => {
    appendEvent(srv.db, { workdir: '2026-08-09-event-active', kind: 'step-status' });
    const list = await (await api('/api/workdirs')).json();
    const ev = list.find((x: { id: string }) => x.id === '2026-08-09-event-active');
    expect(ev.status).toBe('active');
    expect(ev.lastActivity).not.toBeNull();
  });

  test('unknown workdir id returns 404, events feed is live', async () => {
    expect((await api('/api/workdirs/does-not-exist')).status).toBe(404);
    expect((await api('/api/events')).status).toBe(200);
    expect((await api('/api/events/stream')).status).toBe(200);
  });
});

describe('deliverable batches and ?head= byte ranges', () => {
  const T = Date.parse('2026-08-20T12:00:00Z');
  const file = (name: string): string => `http://127.0.0.1:${port}/api/workdirs/2026-08-20-batches/files/${name}`;

  beforeAll(() => {
    // Written after server start on purpose: the index is rebuilt per request.
    // newer @12:00, new @11:00 (1h below newer → same batch), old @08:00 (3h below new → new batch);
    // missing.csv is declared but never written.
    const wd = join(base, 'main', '2026-08-20-batches');
    const dag = `version: 2
workdir: 2026-08-20-batches
steps:
  - id: step-00-a
    status: done
    updated: 2026-08-20
    outputs:
      - outputs/newer.csv
      - outputs/new.csv
  - id: step-01-b
    status: done
    updated: 2026-08-20
    outputs:
      - outputs/old.csv
      - outputs/missing.csv
`;
    mkdirSync(join(wd, 'step-00-a', 'outputs'), { recursive: true });
    mkdirSync(join(wd, 'step-01-b', 'outputs'), { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), dag, 'utf8');
    const touch = (rel: string, ms: number): void => {
      const p = join(wd, rel);
      writeFileSync(p, 'x'.repeat(64), 'utf8');
      const d = new Date(ms);
      utimesSync(p, d, d);
    };
    touch(join('step-00-a', 'outputs', 'newer.csv'), T);
    touch(join('step-00-a', 'outputs', 'new.csv'), T - 3_600_000);
    touch(join('step-01-b', 'outputs', 'old.csv'), T - 4 * 3_600_000);
  });

  test('clusters by mtime gap: 1h apart same batch, 3h apart new batch, missing → -1', async () => {
    const detail = await (await api('/api/workdirs/2026-08-20-batches')).json();
    const by = Object.fromEntries(detail.deliverables.map((d: { path: string }) => [d.path, d]));
    expect(by['outputs/newer.csv'].batch).toBe(0);
    expect(by['outputs/new.csv'].batch).toBe(0);
    expect(by['outputs/old.csv'].batch).toBe(1);
    expect(by['outputs/missing.csv']).toMatchObject({ step: 'step-01-b', mtime: null, batch: -1 });

    // stamped entries come back newest-first
    const stamped = detail.deliverables.filter((d: { mtime: string | null }) => d.mtime !== null);
    expect(stamped.map((d: { path: string }) => d.path)).toEqual([
      'outputs/newer.csv',
      'outputs/new.csv',
      'outputs/old.csv',
    ]);
  });

  test('?head=N returns the first N bytes with the unchanged content type', async () => {
    const res = await fetch(`${file('step-00-a/outputs/newer.csv')}?head=10`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect((await res.arrayBuffer()).byteLength).toBe(10);

    const full = await fetch(file('step-00-a/outputs/newer.csv'));
    expect((await full.arrayBuffer()).byteLength).toBe(64);
  });

  test('?head clamps to 1..65536', async () => {
    const zero = await fetch(`${file('step-00-a/outputs/newer.csv')}?head=0`);
    expect((await zero.arrayBuffer()).byteLength).toBe(1);
    const huge = await fetch(`${file('step-00-a/outputs/newer.csv')}?head=999999999`);
    expect((await huge.arrayBuffer()).byteLength).toBe(64);
  });

  test('removed task routes 404', async () => {
    expect((await api('/api/tasks')).status).toBe(404);
    const post = (p: string) => fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', body: '{}' });
    expect((await post('/api/workdirs/2026-08-20-batches/tasks')).status).toBe(404);
    expect((await post('/api/workdirs/2026-08-20-batches/tasks/step-00-a/t1/move')).status).toBe(404);
    expect((await post('/api/workdirs/2026-08-20-batches/tasks/_/t1/note')).status).toBe(404);
    expect((await post('/api/workdirs/2026-08-20-batches/tasks/step-00-a/t1/resolve')).status).toBe(404);
  });
});
