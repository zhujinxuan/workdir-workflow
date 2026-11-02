import { describe, expect, test } from 'bun:test';
import { deriveWorkdir } from '../src/core/derive.ts';
import { parseDag } from '../src/core/parse.ts';

/**
 * Derivation behavior tests preserved from the retired server-era suite
 * (ticket 12): the same scenarios the board/detail pages exercised now run
 * against the retained core module's public `deriveWorkdir` directly.
 */

const derive = (yaml: string, id = '2026-08-01-demo', opts: { now?: Date; activeDays?: number } = {}) =>
  deriveWorkdir(id, parseDag(yaml, id), {
    workdirRoot: `/tmp/${id}`,
    activeDays: opts.activeDays ?? 7,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });

const V2_BASIC = `version: 2
workdir: 2026-08-01-demo
title: Basic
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

describe('deriveWorkdir: steps, outputs, edges', () => {
  test('outputs classify by directory prefix; terminal/consumedBy follow same-workdir edges', () => {
    const wd = derive(V2_BASIC);
    expect(wd.status).toBe('active'); // any in-progress step
    expect(wd.title).toBe('Basic');
    expect(wd.tags).toContain('skill:greedy-turbine-select');

    const raw = wd.steps.find((s) => s.id === 'step-00-raw')!;
    expect(raw.outputs).toContainEqual({
      path: 'outputs/raw.parquet',
      kind: 'data',
      terminal: false,
      consumedBy: ['step-01-extract'],
    });

    const extract = wd.steps.find((s) => s.id === 'step-01-extract')!;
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

    expect(wd.edges).toContainEqual({ from: 'step-00-raw', to: 'step-01-extract', cut: false });
  });

  test('a (copied) input is a cut edge, flagged on the derived input', () => {
    const wd = derive(COPIED, '2026-08-06-copied');
    expect(wd.edges).toContainEqual({ from: 'step-00-src', to: 'step-01-use', cut: true });
    const use = wd.steps.find((s) => s.id === 'step-01-use')!;
    expect(use.inputs[0]).toMatchObject({
      raw: '../step-00-src/outputs/src.parquet (copied)',
      resolved: '../step-00-src/outputs/src.parquet',
      cut: true,
      crossWorkdir: false,
    });
  });

  test('a cross-workdir input is flagged and produces no in-workdir edge', () => {
    const wd = derive(CROSS, '2026-08-05-cross');
    const consume = wd.steps.find((s) => s.id === 'step-00-consume')!;
    expect(consume.inputs[0].crossWorkdir).toBe(true);
    expect(consume.inputs[0].cut).toBe(false);
    expect(wd.edges).toEqual([]);
    expect(consume.outputs[0]).toMatchObject({ path: 'plots/result.png', kind: 'visual', terminal: true });
  });

  test('deliverable kinds: outputs/ data, plots/ visual, publish/ report, other/ other', () => {
    const yaml = `version: 2
workdir: kinds
steps:
  - id: step-00
    status: done
    updated: 2026-08-01
    adhoc_outputs:
      - outputs/a.csv
      - plots/b.png
      - publish/c.pdf
      - notes/d.md
`;
    const kinds = derive(yaml, 'kinds').steps[0]!.outputs;
    expect(Object.fromEntries(kinds.map((o) => [o.path, o.kind]))).toEqual({
      'outputs/a.csv': 'data',
      'plots/b.png': 'visual',
      'publish/c.pdf': 'report',
      'notes/d.md': 'other',
    });
  });
});

describe('deriveWorkdir: status and activity', () => {
  test('archived flag wins over everything', () => {
    const wd = derive(`version: 2
workdir: arch
archived: true
steps: []
`, 'arch');
    expect(wd.status).toBe('archived');
    expect(wd.lastActivity).toBeNull();
  });

  test('no in-progress step and stale updated dates → dormant, regardless of activeDays', () => {
    const now = new Date('2026-08-15T00:00:00Z');
    const wd = derive(`version: 2
workdir: dormant
steps:
  - id: step-00-done
    description: old work
    status: done
    updated: 2020-01-01
    outputs:
      - outputs/old.parquet
`, 'dormant', { now });
    expect(wd.status).toBe('dormant');
    expect(wd.lastActivity).toBe('2020-01-01T00:00:00.000Z');
  });

  test('a recent updated date inside activeDays keeps the workdir active', () => {
    const now = new Date('2026-08-15T00:00:00Z');
    const wd = derive(`version: 2
workdir: recent
steps:
  - id: step-00-done
    status: done
    updated: 2026-08-10
`, 'recent', { now });
    expect(wd.status).toBe('active');
  });

  test('a date just outside activeDays is dormant; in-progress overrides staleness', () => {
    const now = new Date('2026-08-15T00:00:00Z');
    const boundary = derive(`version: 2
workdir: b
steps:
  - id: step-00-done
    status: done
    updated: 2026-08-07
`, 'b', { now });
    expect(boundary.status).toBe('dormant'); // 8 days old > 7-day window

    const inProgress = derive(`version: 2
workdir: ip
steps:
  - id: step-00-old
    status: in-progress
    updated: 2020-01-01
`, 'ip', { now });
    expect(inProgress.status).toBe('active');
  });
});

describe('deriveWorkdir: parsing seam', () => {
  test('legacy v1 formats derive; drift from an unparseable dag surfaces on the derived record', () => {
    const legacy = derive(`steps:
  - id: step-00-ingest
    description: ingest
    outputs:
      - outputs/in.parquet
`, 'legacy-list');
    expect(legacy.format).toBe('v1-list');
    expect(legacy.steps[0]!.outputs[0]).toMatchObject({ path: 'outputs/in.parquet', kind: 'data', terminal: true });

    const corrupt = derive(`version: 2
workdir: corrupt
steps:
  - id: step-00
    status: [unclosed
`, 'corrupt');
    expect(corrupt.drift.length).toBeGreaterThan(0);
    expect(corrupt.steps).toEqual([]); // nothing salvaged into derived steps
  });
});
