import { describe, expect, test } from 'bun:test';
import { assignBatches, BATCH_GAP_MS } from '../src/server/serve.ts';

type Raw = Parameters<typeof assignBatches>[0][number];
const entry = (step: string, mtime: string | null, path = 'outputs/x.csv'): Raw => ({
  step,
  path,
  kind: 'data',
  mtime,
});

describe('assignBatches (pure mtime clustering)', () => {
  test('BATCH_GAP_MS is 2h', () => {
    expect(BATCH_GAP_MS).toBe(7_200_000);
  });

  test('entries 1h apart share a batch; a 3h gap starts a new one', () => {
    const T = Date.parse('2026-08-26T12:00:00Z');
    const out = assignBatches([
      entry('a', new Date(T - 4 * 3_600_000).toISOString()), // 08:00
      entry('b', new Date(T).toISOString()), // 12:00
      entry('c', new Date(T - 3_600_000).toISOString()), // 11:00 — 1h below b → same batch
    ]);
    // input order must not matter: output is newest-first
    expect(out.map((e) => e.step)).toEqual(['b', 'c', 'a']);
    expect(out.map((e) => e.batch)).toEqual([0, 0, 1]);
  });

  test('a gap of exactly BATCH_GAP_MS stays in the same batch; one ms more splits', () => {
    const T = Date.parse('2026-08-26T12:00:00Z');
    const exact = assignBatches([
      entry('a', new Date(T).toISOString()),
      entry('b', new Date(T - BATCH_GAP_MS).toISOString()),
    ]);
    expect(exact.map((e) => e.batch)).toEqual([0, 0]);

    const split = assignBatches([
      entry('a', new Date(T).toISOString()),
      entry('b', new Date(T - BATCH_GAP_MS - 1).toISOString()),
    ]);
    expect(split.map((e) => e.batch)).toEqual([0, 1]);
  });

  test('missing files (mtime null) get batch -1 and sort last', () => {
    const out = assignBatches([
      entry('missing', null),
      entry('gone', null, 'plots/y.png'),
      entry('a', '2026-08-26T12:00:00Z'),
    ]);
    expect(out).toHaveLength(3);
    expect(out.map((e) => e.step)).toEqual(['a', 'missing', 'gone']);
    expect(out.filter((e) => e.mtime === null).every((e) => e.batch === -1)).toBe(true);
  });

  test('equal mtimes land in the same batch; three clusters number 0,1,2 newest-first', () => {
    const T = Date.parse('2026-08-26T12:00:00Z');
    const out = assignBatches([
      entry('old2', new Date(T - 10 * 3_600_000).toISOString()),
      entry('mid1', new Date(T - 5 * 3_600_000).toISOString()),
      entry('new1', new Date(T).toISOString()),
      entry('mid2', new Date(T - 5 * 3_600_000).toISOString()), // same ms as mid1
      entry('old1', new Date(T - 10 * 3_600_000).toISOString()),
      entry('new2', new Date(T - 30_000).toISOString()),
    ]);
    const byStep = Object.fromEntries(out.map((e) => [e.step, e.batch]));
    expect(byStep).toEqual({ new1: 0, new2: 0, mid1: 1, mid2: 1, old1: 2, old2: 2 });
  });

  test('empty input → empty output', () => {
    expect(assignBatches([])).toEqual([]);
  });
});
