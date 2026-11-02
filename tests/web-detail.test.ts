import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkdirConfig } from '../src/core/schema.ts';
import { startServer } from '../src/server/serve.ts';

let base: string;
let port: number;
let srv: ReturnType<typeof startServer>;

function writeWorkdir(dir: string, dagYaml: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workdir-dag.yaml'), dagYaml, 'utf8');
}

// A rich workdir exercising every visual distinction the detail page renders:
// fork (step-01 feeds three consumers), abandoned branch, supersede chain,
// publish/terminal badges, a cross-workdir input, and a (copied) cut edge.
// The step's legacy tasks.yaml is intentionally absent: tasks are no longer part
// of the model — everything is deliverables now.
const DEMO = `version: 2
workdir: 2026-08-13-demo
title: Demo detail
tags:
  - skill:greedy-turbine-select
  - demo
created: 2026-08-13
archived: false
steps:
  - id: step-00-raw
    description: gather raw
    status: done
    updated: 2026-08-13
    outputs:
      - outputs/raw.parquet
  - id: step-01-extract
    description: extract features
    status: done
    updated: 2026-08-13
    inputs:
      - ../step-00-raw/outputs/raw.parquet
    outputs:
      - outputs/features.csv
      - plots/eda.png
  - id: step-02-model
    description: train model (first attempt)
    status: failed
    updated: 2026-08-13
    superseded_by: step-05-v2
    inputs:
      - ../step-01-extract/outputs/features.csv
    outputs:
      - outputs/model.pkl
  - id: step-03-alt
    description: abandoned alternative branch
    status: abandoned
    updated: 2026-08-13
    inputs:
      - ../step-01-extract/outputs/features.csv (copied)
    outputs:
      - outputs/alt.pkl
  - id: step-05-v2
    description: v2 model replacing step-02
    status: in-progress
    updated: 2026-08-14
    inputs:
      - ../step-01-extract/outputs/features.csv
    outputs:
      - outputs/model-v2.pkl
      - publish/report-final.pdf
  - id: step-06-cross
    description: consume sibling workdir output
    status: done
    updated: 2026-08-14
    inputs:
      - ../../2026-08-12-source/step-00-src/outputs/raw.parquet
    outputs:
      - plots/combined.png
`;

const SOURCE = `version: 2
workdir: 2026-08-12-source
title: Source
steps:
  - id: step-00-src
    description: source data
    status: done
    updated: 2026-08-12
    outputs:
      - outputs/raw.parquet
`;


beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'workdir-index-detail-'));
  const mainRoot = join(base, 'main');

  writeWorkdir(join(mainRoot, '2026-08-13-demo'), DEMO);
  writeWorkdir(join(mainRoot, '2026-08-12-source'), SOURCE);

  const cfg: WorkdirConfig = { port: 0, activeDays: 7, roots: { main: mainRoot } };
  srv = startServer({ config: cfg, eventsDbPath: join(base, 'events.db') });
  port = srv.port;
});

afterAll(() => {
  srv.stop();
});

const api = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);

describe('workdir detail page serving', () => {
  test('/w/{id} serves the detail page HTML', async () => {
    const res = await api('/w/2026-08-13-demo');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('id="graph"');
    expect(html).toContain('id="deliverables"');
  });

  test('vendor scripts are referenced in load order (dagre → cytoscape → cytoscape-dagre → workdir.js)', async () => {
    const html = await (await api('/w/2026-08-13-demo')).text();
    const dagre = html.indexOf('/vendor/dagre.min.js');
    const cyto = html.indexOf('/vendor/cytoscape.min.js');
    const cytoDagre = html.indexOf('/vendor/cytoscape-dagre.js');
    const app = html.indexOf('/workdir.js');
    expect(dagre).toBeGreaterThan(-1);
    expect(cyto).toBeGreaterThan(dagre);
    expect(cytoDagre).toBeGreaterThan(cyto);
    expect(app).toBeGreaterThan(cytoDagre);
  });

  test('static assets and vendored libs are served', async () => {
    for (const path of [
      '/workdir.html',
      '/workdir.js',
      '/vendor/dagre.min.js',
      '/vendor/cytoscape.min.js',
      '/vendor/cytoscape-dagre.js',
    ]) {
      const res = await api(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toContain('text/');
    }
  });

  test('vendor path traversal and unknown vendor files 404', async () => {
    expect((await api('/vendor/nope.js')).status).toBe(404);
    expect((await api('/vendor/../serve.ts')).status).toBe(404);
  });

  test('/w/ with an unknown id still serves the SPA shell (client shows not-found)', async () => {
    expect((await api('/w/does-not-exist')).status).toBe(200);
  });
});

describe('detail API shape consumed by workdir.js', () => {
  test('steps carry id/status/superseded_by/outputs; no tasks anywhere', async () => {
    const detail = await (await api('/api/workdirs/2026-08-13-demo')).json();
    expect(detail.id).toBe('2026-08-13-demo');
    expect(detail.status).toBe('active');
    expect(detail.tasks).toBeUndefined();

    const failed = detail.steps.find((s: { id: string }) => s.id === 'step-02-model');
    expect(failed.status).toBe('failed');
    expect(failed.superseded_by).toBe('step-05-v2');
    expect(failed.tasks).toBeUndefined();

    const abandoned = detail.steps.find((s: { id: string }) => s.id === 'step-03-alt');
    expect(abandoned.status).toBe('abandoned');
  });

  test('fork renders as three edges leaving step-01-extract', async () => {
    const detail = await (await api('/api/workdirs/2026-08-13-demo')).json();
    const out = detail.edges.filter((e: { from: string }) => e.from === 'step-01-extract');
    expect(out.map((e: { to: string }) => e.to).sort()).toEqual(
      ['step-02-model', 'step-03-alt', 'step-05-v2'].sort(),
    );
    expect(out.find((e: { to: string }) => e.to === 'step-00-raw')).toBeUndefined();
  });

  test('(copied) input is a cut edge; superseded_by is a separate dashed edge (derived client-side)', async () => {
    const detail = await (await api('/api/workdirs/2026-08-13-demo')).json();
    expect(detail.edges).toContainEqual({ from: 'step-01-extract', to: 'step-03-alt', cut: true });
    expect(detail.edges).toContainEqual({ from: 'step-01-extract', to: 'step-02-model', cut: false });
    // superseded_by is carried on the step (not an edge) — the page draws the dashed arrow
    const failed = detail.steps.find((s: { id: string }) => s.id === 'step-02-model');
    expect(failed.superseded_by).toBe('step-05-v2');
  });

  test('★ publish and ◆ terminal flags derive from outputs', async () => {
    const detail = await (await api('/api/workdirs/2026-08-13-demo')).json();
    const v2 = detail.steps.find((s: { id: string }) => s.id === 'step-05-v2');
    expect(v2.outputs).toContainEqual({
      path: 'publish/report-final.pdf',
      kind: 'report',
      terminal: true,
      consumedBy: [],
    });
    expect(v2.outputs).toContainEqual({
      path: 'outputs/model-v2.pkl',
      kind: 'data',
      terminal: true,
      consumedBy: [],
    });

    const raw = detail.steps.find((s: { id: string }) => s.id === 'step-00-raw');
    expect(raw.outputs[0]).toMatchObject({ kind: 'data', terminal: false });
    expect(raw.outputs[0].consumedBy).toEqual(['step-01-extract']);
  });

  test('cross-workdir input is flagged, produces no edge, and yields a derivable sibling id', async () => {
    const detail = await (await api('/api/workdirs/2026-08-13-demo')).json();
    const cross = detail.steps.find((s: { id: string }) => s.id === 'step-06-cross');
    expect(cross.inputs[0]).toMatchObject({ crossWorkdir: true, cut: false });
    expect(cross.inputs[0].resolved).toBe('../../2026-08-12-source/step-00-src/outputs/raw.parquet');

    // no dataflow edge from the sibling workdir's step
    expect(detail.edges.some((e: { from: string; to: string }) => e.from === 'step-00-src')).toBe(false);

    // mirror of workdir.js deriveCrossWorkdirId: the segment before the nearest `step-*`
    const segs = cross.inputs[0].resolved.replace(/\\/g, '/').split('/').filter(
      (s: string) => s.length > 0 && s !== '.' && s !== '..',
    );
    const stepIdx = segs.findIndex((s: string) => /^step-/.test(s));
    expect(segs[stepIdx - 1]).toBe('2026-08-12-source');
  });

  test('deliverables list every step output once, carrying step/kind/mtime/batch', async () => {
    const detail = await (await api('/api/workdirs/2026-08-13-demo')).json();
    expect(detail.deliverables).toHaveLength(8);

    // none of the fixture output files exist on disk → all undated, batch -1
    for (const d of detail.deliverables) {
      expect(d.mtime).toBeNull();
      expect(d.batch).toBe(-1);
      expect(['data', 'visual', 'report', 'other']).toContain(d.kind);
      expect(typeof d.step).toBe('string');
      expect(typeof d.path).toBe('string');
    }

    const kinds = Object.fromEntries(detail.deliverables.map((d: { path: string; kind: string }) => [d.path, d.kind]));
    expect(kinds['plots/eda.png']).toBe('visual');
    expect(kinds['publish/report-final.pdf']).toBe('report');
    expect(kinds['outputs/features.csv']).toBe('data');
  });

  test('deliverables panel inputs: every step output carries kind + terminal/consumedBy', async () => {
    const detail = await (await api('/api/workdirs/2026-08-13-demo')).json();
    for (const step of detail.steps) {
      for (const out of step.outputs) {
        expect(out).toHaveProperty('path');
        expect(['data', 'visual', 'report', 'other']).toContain(out.kind);
        expect(out).toHaveProperty('terminal');
        expect(Array.isArray(out.consumedBy)).toBe(true);
      }
    }
  });
});
