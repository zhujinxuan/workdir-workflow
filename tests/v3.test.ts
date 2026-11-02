import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { parseDag } from '../src/core/parse.ts';
import { serializeDag } from '../src/core/serialize.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const FIXTURE = 'C:/Users/zhu_j/workspace/workdirs/guangxi-zhangmu/2026-09-08-gx-kp-review-snippet';
const DIRNAME = '2026-09-08-gx-kp-review-snippet';

function runCli(args: string[], cwd: string) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-v3-'));
}

describe('v3 parse', () => {
  test('real fixture parses as v3 with no drift and every v3 field intact', () => {
    const parsed = parseDag(readFileSync(join(FIXTURE, 'workdir-dag.yaml'), 'utf8'), DIRNAME);
    expect(parsed.format).toBe('v3');
    expect(parsed.drift).toEqual([]);
    expect(parsed.notes).toEqual([]);
    expect(parsed.dag!.version).toBe(3);
    expect(parsed.dag!.project).toBe('guangxi-zhangmu');
    expect(parsed.dag!.steps).toHaveLength(1);

    const step = parsed.dag!.steps[0];
    expect(step.id).toBe('step-00-draft');
    expect(step.environment).toEqual({
      repo: 'C:/Users/zhu_j/workspace/kp-more-analysis',
      branch: 'kp-more-analysis',
      commit: 'd898d0149c1e563295d2414b67c2897568b5166a',
      dirty: true,
      uv_lock_sha: 'sha256:067510b66766d40a7481228a4bd67e394e6b64ae87a5c9bb61d0a76191d3065d',
      tools: ['snippet-docx'],
      captured_at: '2026-09-13T16:11:53.337Z',
      source: 'assumed',
    });
    expect(step.imported_from).toHaveLength(5);
    expect(step.imported_from!.map((e) => `${e.workdir}/${e.step}/${e.path}`)).toEqual([
      '2026-09-06-kangping-lineups-ppu-pipeline/step-13-wind-discount-shape/outputs/implied_discount_curve.csv',
      '2026-09-06-kangping-lineups-ppu-pipeline/step-15-soc-lowwind-multi/outputs/multi_variant_summary.json',
      '2026-09-08-scada-ppu-fit/step-00-raw/广西樟木/综合数据报表_20260701000000-20260901000000 (1).xlsx',
      '2026-09-08-scada-ppu-fit/step-05-pitch-curtailment/outputs/hourly_curtailment_labels.parquet',
      '2026-09-08-scada-ppu-fit/step-08-discount-drivers-lgbm/outputs/importance.csv',
    ]);
    // note survives on the edge that has one
    expect(step.imported_from![1].note).toContain('step-15');
  });

  test('parse → serialize → parse round-trips byte-for-byte in meaning', () => {
    const p1 = parseDag(readFileSync(join(FIXTURE, 'workdir-dag.yaml'), 'utf8'), DIRNAME);
    const serialized = serializeDag(p1.dag!);
    expect(serialized).toContain('version: 3');
    expect(serialized).not.toContain('version: 2');
    const p2 = parseDag(serialized, DIRNAME);
    expect(p2.format).toBe('v3');
    expect(p2.drift).toEqual([]);
    expect(p2.dag).toEqual(p1.dag);
  });

  test('v2 dag still parses as v2 with no drift and absent v3 fields', () => {
    const v2 = `version: 2
workdir: 2026-09-01-plain-v2
title: Plain
tags: [x]
steps:
  - id: step-00-a
    status: done
    inputs: []
    outputs: [out.csv]
    adhoc_outputs: []
`;
    const parsed = parseDag(v2, '2026-09-01-plain-v2');
    expect(parsed.format).toBe('v2');
    expect(parsed.drift).toEqual([]);
    expect(parsed.dag!.version).toBe(2);
    expect(parsed.dag!.project).toBeUndefined();
    expect(parsed.dag!.steps[0].environment).toBeUndefined();
    expect(parsed.dag!.steps[0].imported_from).toBeUndefined();
  });

  test('environment block with only source: unknown parses (all other fields optional)', () => {
    const minimal = `version: 3
workdir: 2026-09-13-minimal-env
steps:
  - id: step-00-x
    status: pending
    environment:
      source: unknown
    inputs: []
    outputs: []
    adhoc_outputs: []
`;
    const parsed = parseDag(minimal, '2026-09-13-minimal-env');
    expect(parsed.format).toBe('v3');
    expect(parsed.drift).toEqual([]);
    expect(parsed.dag!.steps[0].environment).toEqual({ tools: [], source: 'unknown' });
  });
});

describe('v3 mutation', () => {
  test('CLI step-status on a v3 workdir preserves project/environment/imported_from and stays v3', () => {
    const root = tmp();
    const wd = join(root, DIRNAME);
    mkdirSync(wd, { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), readFileSync(join(FIXTURE, 'workdir-dag.yaml'), 'utf8'), 'utf8');

    const before = parseDag(readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8'), DIRNAME);
    const r = runCli(['step-status', 'step-00-draft', 'done', '--workdir', wd], root);
    expect(r.code).toBe(0);

    const afterText = readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8');
    const after = parseDag(afterText, DIRNAME);
    expect(after.format).toBe('v3');
    expect(after.drift).toEqual([]);
    expect(parse(afterText).version).toBe(3);
    expect(after.dag!.project).toBe('guangxi-zhangmu');
    expect(after.dag!.steps[0].environment).toEqual(before.dag!.steps[0].environment);
    expect(after.dag!.steps[0].imported_from).toEqual(before.dag!.steps[0].imported_from);
    expect(after.dag!.steps[0].inputs).toEqual(before.dag!.steps[0].inputs);
    expect(after.dag!.steps[0].outputs).toEqual(before.dag!.steps[0].outputs);
  });

  test('CLI tag add on a v3 workdir keeps every v3 field', () => {
    const root = tmp();
    const wd = join(root, DIRNAME);
    mkdirSync(wd, { recursive: true });
    writeFileSync(join(wd, 'workdir-dag.yaml'), readFileSync(join(FIXTURE, 'workdir-dag.yaml'), 'utf8'), 'utf8');

    const r = runCli(['tag', 'add', 'review', '--workdir', wd], root);
    expect(r.code).toBe(0);

    const dag = parse(readFileSync(join(wd, 'workdir-dag.yaml'), 'utf8'));
    expect(dag.version).toBe(3);
    expect(dag.project).toBe('guangxi-zhangmu');
    expect(dag.tags).toContain('review');
    expect(dag.steps[0].environment.source).toBe('assumed');
    expect(dag.steps[0].imported_from).toHaveLength(5);
  });
});
