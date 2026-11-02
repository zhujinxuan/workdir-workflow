import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { WorkdirConfig } from '../src/core/schema.ts';
import { startServer, type SpawnFn, type WorkdirServer } from '../src/server/serve.ts';

let base: string;
let mainRoot: string;
let port: number;
let srv: WorkdirServer;
/** records OS spawn calls instead of opening real Explorer/VS Code windows */
let spawns: Array<{ cmd: string; args: string[] }>;

function writeWorkdir(dir: string, dagYaml: string, files: Record<string, string> = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workdir-dag.yaml'), dagYaml, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

const ALPHA = `version: 2
workdir: 2026-08-10-alpha
title: Alpha
tags: [demo]
steps:
  - id: step-00-raw
    description: raw
    status: done
    updated: 2026-08-10
    outputs:
      - outputs/raw.parquet
  - id: step-01-model
    description: model
    status: done
    updated: 2026-08-11
    inputs:
      - ../step-00-raw/outputs/raw.parquet
    outputs:
      - outputs/model.csv
  - id: step-02-publish
    description: publish
    status: done
    updated: 2026-08-12
    inputs:
      - ../step-01-model/outputs/model.csv
    outputs:
      - publish/report.docx
  - id: step-03-plots
    description: plots
    status: done
    updated: 2026-08-13
    outputs:
      - plots/result.png
`;

const BETA = `version: 2
workdir: 2026-08-11-beta
title: Beta
steps:
  - id: step-00-summary
    description: summary
    status: done
    outputs:
      - publish/summary.md
`;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'workdir-index-teleport-'));
  mainRoot = join(base, 'main');
  const devRoot = join(base, 'developing');

  writeWorkdir(join(mainRoot, '2026-08-10-alpha'), ALPHA, {
    'step-00-raw/outputs/raw.parquet': 'raw',
    'step-01-model/outputs/model.csv': 'model',
    'step-02-publish/publish/report.docx': 'REPORT',
    'step-03-plots/plots/result.png': 'png',
  });
  writeWorkdir(join(mainRoot, '2026-08-11-beta'), BETA, {
    'step-00-summary/publish/summary.md': '# Summary',
  });
  // a file deliberately OUTSIDE every scan root
  writeFileSync(join(base, 'outside.txt'), 'secret', 'utf8');

  const cfg: WorkdirConfig = { port: 0, activeDays: 7, roots: { main: mainRoot, developing: devRoot } };
  spawns = [];
  const spawnFn: SpawnFn = (cmd, args) => spawns.push({ cmd, args });
  srv = startServer({ config: cfg, eventsDbPath: join(base, 'events.db'), spawnFn });
  port = srv.port;
});

afterAll(() => {
  srv.stop();
});

const api = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);

const postJson = (path: string, body: unknown) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('deliverables feed', () => {
  test('default feed is terminal + publish, date-sorted newest first, with mtime fallback', async () => {
    const res = await api('/api/deliverables');
    expect(res.status).toBe(200);
    const list = await res.json();

    const paths = list.map((x: { path: string }) => x.path);
    expect(paths).toContain('publish/summary.md');
    expect(paths).toContain('publish/report.docx');
    expect(paths).toContain('plots/result.png');
    // intermediates excluded by default
    expect(paths).not.toContain('outputs/raw.parquet');
    expect(paths).not.toContain('outputs/model.csv');

    for (let i = 1; i < list.length; i++) {
      expect(new Date(list[i - 1].ts).getTime()).toBeGreaterThanOrEqual(
        new Date(list[i].ts).getTime(),
      );
    }

    const beta = list.find((x: { workdir: string }) => x.workdir === '2026-08-11-beta');
    expect(beta.ts).toBeTruthy();
    expect(new Date(beta.ts).getTime()).toBeGreaterThan(0);
  });

  test('kind=all includes intermediates', async () => {
    const list = await (await api('/api/deliverables?kind=all')).json();
    const paths = list.map((x: { path: string }) => x.path);
    expect(paths).toContain('outputs/raw.parquet');
    expect(paths).toContain('outputs/model.csv');
  });

  test('concrete kind filter narrows to that kind', async () => {
    const list = await (await api('/api/deliverables?kind=data')).json();
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((x: { kind: string }) => x.kind === 'data')).toBe(true);
    expect(list.map((x: { path: string }) => x.path).sort()).toEqual(
      ['outputs/model.csv', 'outputs/raw.parquet'].sort(),
    );
  });

  test('workdir filter narrows to one workdir and keeps newest-first order', async () => {
    const list = await (await api('/api/deliverables?workdir=2026-08-10-alpha')).json();
    expect(list.every((x: { workdir: string }) => x.workdir === '2026-08-10-alpha')).toBe(true);
    expect(list.map((x: { path: string }) => x.path)).toEqual([
      'plots/result.png',
      'publish/report.docx',
    ]);
  });

  test('since filter drops older rows', async () => {
    const list = await (await api('/api/deliverables?since=2026-08-13')).json();
    const keys = list.map((x: { workdir: string; path: string }) => x.workdir + '/' + x.path);
    expect(keys).toContain('2026-08-10-alpha/plots/result.png');
    expect(keys).toContain('2026-08-11-beta/publish/summary.md');
    expect(keys).not.toContain('2026-08-10-alpha/publish/report.docx');
  });
});

describe('file endpoint', () => {
  test('serves an in-workdir file with its content type', async () => {
    const res = await api('/api/workdirs/2026-08-10-alpha/files/step-02-publish/publish/report.docx');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('REPORT');
    expect(res.headers.get('content-type')).toContain('openxmlformats');
  });

  test('rejects a path traversal escape', async () => {
    const res = await api('/api/workdirs/2026-08-10-alpha/files/%2e%2e%2f%2e%2e/workdir-dag.yaml');
    expect(res.status).toBe(400);
  });

  test('rejects an absolute path', async () => {
    const res = await api('/api/workdirs/2026-08-10-alpha/files/C:/Windows/win.ini');
    expect(res.status).toBe(400);
  });

  test('unknown workdir returns 404', async () => {
    const res = await api('/api/workdirs/nope/files/workdir-dag.yaml');
    expect(res.status).toBe(404);
  });
});

describe('reveal / open teleport', () => {
  test('400 for a path outside every scan root', async () => {
    const outside = join(base, 'outside.txt');
    for (const endpoint of ['/api/reveal', '/api/open']) {
      const res = await postJson(endpoint, { path: outside });
      expect(res.status).toBe(400);
    }
  });

  test('200 {ok:true} for an absolute path under a root — spawn recorded, not executed', async () => {
    const inside = join(mainRoot, '2026-08-10-alpha', 'workdir-dag.yaml');
    spawns = [];
    for (const endpoint of ['/api/reveal', '/api/open']) {
      const res = await postJson(endpoint, { path: inside });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
    expect(spawns).toHaveLength(2);
    expect(spawns[0].cmd).toBe('explorer.exe');
    expect(spawns[0].args.join(' ')).toContain('workdir-dag.yaml');
    expect(spawns[1].cmd).toBe('cmd');
    expect(spawns[1].args.join(' ')).toContain('workdir-dag.yaml');
  });

  test('200 for the workdir-relative {workdir, path} shape', async () => {
    const res = await postJson('/api/reveal', {
      workdir: '2026-08-10-alpha',
      path: 'step-03-plots/plots/result.png',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test('400 for a missing body', async () => {
    expect((await postJson('/api/reveal', {})).status).toBe(400);
  });
});
