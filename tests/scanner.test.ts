import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkdirConfig } from '../src/core/schema.ts';
import { scanRoots } from '../src/server/scanner.ts';

function writeDag(dir: string, yaml: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workdir-dag.yaml'), yaml, 'utf8');
}

const V2_DAG = (name: string) => `version: 2
workdir: ${name}
title: t
steps:
  - id: step-00-raw
    description: d
    status: done
`;

const V3_DAG = (name: string, project?: string) => `version: 3
workdir: ${name}
${project ? `project: ${project}\n` : ''}steps:
  - id: step-00-raw
    description: d
    status: done
`;

/** Config shaped as ConfigSchema.parse outputs it (defaults filled). */
function makeCfg(roots: Record<string, string>, defaultRoot?: string): WorkdirConfig {
  return {
    port: 0,
    activeDays: 7,
    roots,
    archiveRoots: [],
    ...(defaultRoot !== undefined ? { defaultRoot } : {}),
  };
}

describe('scanRoots: uniform depth 2 for every root', () => {
  test('project-nested workdirs found under ALL roots; depth 3 excluded', () => {
    const base = mkdtempSync(join(tmpdir(), 'workdir-scan-'));
    const main = join(base, 'main');
    const misc = join(base, 'misc');
    writeDag(join(main, 'kangping', '2026-09-01-nested'), V2_DAG('2026-09-01-nested'));
    writeDag(join(misc, 'a', 'b', '2026-09-02-deep'), V2_DAG('2026-09-02-deep')); // depth 3 — out of range
    writeDag(join(misc, '2026-09-03-flat'), V2_DAG('2026-09-03-flat'));

    const ids = scanRoots(makeCfg({ main, misc })).map((w) => w.id).sort();
    expect(ids).toEqual(['2026-09-01-nested', '2026-09-03-flat']);
  });
});

describe('scanRoots: project derivation', () => {
  test('v2 dag two levels under defaultRoot → middle component; flat / other roots → undefined', () => {
    const base = mkdtempSync(join(tmpdir(), 'workdir-scan-'));
    const workdirs = join(base, 'workdirs');
    const other = join(base, 'other');
    writeDag(join(workdirs, 'kangping', '2026-09-01-a'), V2_DAG('2026-09-01-a'));
    writeDag(join(workdirs, '2026-09-02-flat'), V2_DAG('2026-09-02-flat')); // one level below root
    writeDag(join(other, 'daan', '2026-09-03-b'), V2_DAG('2026-09-03-b')); // non-default root

    const byId = new Map(scanRoots(makeCfg({ workdirs, other }, 'workdirs')).map((w) => [w.id, w]));
    expect(byId.get('2026-09-01-a')?.project).toBe('kangping');
    expect(byId.get('2026-09-02-flat')?.project).toBeUndefined();
    expect(byId.get('2026-09-03-b')?.project).toBeUndefined();
  });

  test('v3 dag project field wins over path derivation; v3 without it falls back to path', () => {
    const base = mkdtempSync(join(tmpdir(), 'workdir-scan-'));
    const workdirs = join(base, 'workdirs');
    writeDag(join(workdirs, 'kangping', '2026-09-01-a'), V3_DAG('2026-09-01-a', 'songyuan'));
    writeDag(join(workdirs, 'daan', '2026-09-02-b'), V3_DAG('2026-09-02-b'));

    const byId = new Map(scanRoots(makeCfg({ workdirs }, 'workdirs')).map((w) => [w.id, w]));
    expect(byId.get('2026-09-01-a')?.project).toBe('songyuan');
    expect(byId.get('2026-09-02-b')?.project).toBe('daan');
  });

  test('no defaultRoot configured → project undefined even for nested v2 workdirs', () => {
    const base = mkdtempSync(join(tmpdir(), 'workdir-scan-'));
    const workdirs = join(base, 'workdirs');
    writeDag(join(workdirs, 'kangping', '2026-09-01-a'), V2_DAG('2026-09-01-a'));

    const scanned = scanRoots(makeCfg({ workdirs }));
    expect(scanned[0]?.project).toBeUndefined();
  });
});
