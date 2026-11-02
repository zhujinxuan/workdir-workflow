// UI smoke harness for ticket 12 — temp fixture workdir + real server (read-only index).
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { loadConfig } from '../../src/core/config.ts';
import { startServer } from '../../src/server/serve.ts';

const base = mkdtempSync(join(tmpdir(), 'wd-ui-smoke-'));
const wd = join(base, '2026-08-26-smoke');
const DAG = `version: 2
workdir: 2026-08-26-smoke
title: Smoke Demo
tags: [demo]
steps:
  - id: step-00-raw
    description: raw ingest
    status: done
    updated: 2026-08-26
    inputs: []
    outputs:
      - outputs/data.csv
      - plots/map.png
  - id: step-01-analyze
    description: analysis pass
    status: in-progress
    updated: 2026-08-26
    inputs:
      - ../step-00-raw/outputs/data.csv
    outputs:
      - publish/report.md
      - outputs/missing.csv
  - id: step-02-old
    description: legacy branch
    status: abandoned
    updated: 2026-08-20
    inputs:
      - ../step-00-raw/outputs/data.csv
    outputs:
      - outputs/legacy.csv
`;
mkdirSync(join(wd, 'step-00-raw', 'outputs'), { recursive: true });
mkdirSync(join(wd, 'step-00-raw', 'plots'), { recursive: true });
mkdirSync(join(wd, 'step-01-analyze', 'publish'), { recursive: true });
mkdirSync(join(wd, 'step-02-old', 'outputs'), { recursive: true });
writeFileSync(join(wd, 'workdir-dag.yaml'), DAG);

const H = 3_600_000;
const now = Date.now();
const png = Buffer.from(
  '89504e470d0a1a0a0000000d494844520000000100000001080600000' +
    '01f15c4890000000d49444154789c626001000000ffff030000060005' +
    '57bfabd40000000049454e44ae426082',
  'hex',
);
writeFileSync(join(wd, 'step-00-raw', 'outputs', 'data.csv'), 'a,b,c\n1,2,3\n4,5,6\n7,8,9\n');
writeFileSync(join(wd, 'step-00-raw', 'plots', 'map.png'), png);
writeFileSync(join(wd, 'step-01-analyze', 'publish', 'report.md'), '# report\nall good\n');
writeFileSync(join(wd, 'step-02-old', 'outputs', 'legacy.csv'), 'x,y\n9,9\n');
// batch 0: three files within the last hour; batch 1: legacy 6h old; missing.csv → -1
for (const [rel, ago] of [
  ['step-00-raw/outputs/data.csv', 0.5 * H],
  ['step-00-raw/plots/map.png', 0.4 * H],
  ['step-01-analyze/publish/report.md', 0.2 * H],
  ['step-02-old/outputs/legacy.csv', 6 * H],
]) {
  const t = new Date(now - ago);
  utimesSync(join(wd, rel), t, t);
}

const cfg = loadConfig(undefined);
cfg.port = 0;
cfg.roots = { smoke: base };
const srv = startServer({ config: cfg, eventsDbPath: join(base, 'events.db') });
console.log(`SMOKE_URL=http://127.0.0.1:${srv.port}/w/2026-08-26-smoke`);
setInterval(() => {}, 60_000);
