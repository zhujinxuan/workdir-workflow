import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkdirConfig } from '../src/core/schema.ts';
import { startServer } from '../src/server/serve.ts';

let srv: ReturnType<typeof startServer>;
let base: string;
let api: string;

const V2 = `version: 2
workdir: 2026-08-10-live
tags: []
created: 2026-08-10
steps:
  - id: step-00-raw
    status: in-progress
    updated: 2026-08-10
    inputs: []
    outputs:
      - outputs/raw.parquet
    adhoc_outputs: []
`;

async function post(path: string, body: unknown): Promise<Response> {
  return fetch(api + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'workdir-liveness-'));
  mkdirSync(join(base, '2026-08-10-live', 'step-00-raw'), { recursive: true });
  writeFileSync(join(base, '2026-08-10-live', 'workdir-dag.yaml'), V2);
  const config: WorkdirConfig = { port: 0, activeDays: 7, roots: { t: base } };
  srv = startServer({ config, eventsDbPath: join(base, 'events.db') });
  api = `http://127.0.0.1:${srv.port}`;
});

afterAll(() => srv.stop());

describe('touch → event → SSE', () => {
  test('touch appends an event readable via /api/events', async () => {
    const res = await post('/api/workdirs/2026-08-10-live/touch', {
      kind: 'step-status',
      step: 'step-00-raw',
      detail: 'done',
    });
    expect(res.status).toBe(200);
    const events = (await (await fetch(`${api}/api/events`)).json()) as Array<Record<string, unknown>>;
    expect(events[0]).toMatchObject({
      workdir: '2026-08-10-live',
      kind: 'step-status',
      step: 'step-00-raw',
      detail: 'done',
    });
  });

  test('touch accepts unknown workdir ids (brand-new workdir not yet scanned)', async () => {
    const res = await post('/api/workdirs/2026-08-14-brand-new/touch', { kind: 'workdir-created' });
    expect(res.status).toBe(200);
  });

  test('SSE stream delivers a touch event live', async () => {
    const res = await fetch(`${api}/api/events/stream`);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    // drain the snapshot, then touch and watch for the live event
    await post('/api/workdirs/2026-08-10-live/touch', { kind: 'task-move', step: 'step-00-raw', detail: 't1 → done' });
    const deadline = Date.now() + 5000;
    let buf = '';
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (buf.includes('task-move')) break;
    }
    await reader.cancel();
    expect(buf).toContain('task-move');
    expect(buf).toContain('2026-08-10-live');
  });
});

describe('meta endpoint (same writer as CLI)', () => {
  test('title/tags/archive round-trip through workdir-dag.yaml on disk', async () => {
    const res = await post('/api/workdirs/2026-08-10-live/meta', {
      title: 'Live demo',
      addTags: ['demo', 'skill:test-harness'],
      archived: true,
    });
    expect(res.status).toBe(200);
    const yaml = readFileSync(join(base, '2026-08-10-live', 'workdir-dag.yaml'), 'utf8');
    expect(yaml).toContain('title: Live demo');
    expect(yaml).toContain('skill:test-harness');
    expect(yaml).toContain('archived: true');

    const cards = (await (await fetch(`${api}/api/workdirs`)).json()) as Array<Record<string, unknown>>;
    const card = cards.find((c) => c.id === '2026-08-10-live')!;
    expect(card.status).toBe('archived');
    expect(card.title).toBe('Live demo');
    expect(card.tags).toContain('demo');
  });

  test('meta rmTags + archive off', async () => {
    await post('/api/workdirs/2026-08-10-live/meta', { rmTags: ['demo'], archived: false });
    const yaml = readFileSync(join(base, '2026-08-10-live', 'workdir-dag.yaml'), 'utf8');
    expect(yaml).not.toContain('- demo');
    expect(yaml).toContain('archived: false');
  });

  test('meta on unknown workdir → 404', async () => {
    const res = await post('/api/workdirs/nope/meta', { title: 'x' });
    expect(res.status).toBe(404);
  });

  test('meta events are broadcast with matching kinds', async () => {
    const events = (await (await fetch(`${api}/api/events?limit=50`)).json()) as Array<Record<string, unknown>>;
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('title-changed');
    expect(kinds).toContain('tags-changed');
    expect(kinds).toContain('archived-changed');
  });
});
