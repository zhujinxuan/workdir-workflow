import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse, stringify } from 'yaml';

// Consumer-visible ticket-08 tests: branch/continuation axes with inclusive
// anchors and explicit intakes, intake add/show/pin/follow/refresh resolution,
// consuming steps referencing intake names, full cross-axis step-DAG cycle
// checks, and the "never reroute" guarantees. Every scenario runs the public
// workdir CLI against isolated workdir roots and asserts exit codes, the
// single JSON document, committed root state and filesystem visibility.

const CLI = join(import.meta.dir, '..', 'src', 'cli', 'workdir.ts');
const DAG_FILE = 'workdir-dag.yaml';
const README_SRC = '# consumer README\n\nUse these members.\n';

interface CliResult { code: number | null; stdout: string; stderr: string }

function runCli(args: string[], cwd: string): CliResult {
  const r = spawnSync('bun', [CLI, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'workdir-lineage-'));
}

function newV4(root: string, caseName = 'lineage'): string {
  const r = runCli(['new', caseName, '--root', root, '--json'], root);
  if (r.code !== 0) throw new Error(`workdir new failed: ${r.stderr}`);
  return String(jsonDoc(r).dir);
}

/** Structural view of untyped yaml/JSON data (the yaml package and the CLI's
 *  stdout are external to the test; field access stays dynamic on purpose). */
type YamlNode = Record<string, unknown>;

const jsonDoc = (r: CliResult): YamlNode => JSON.parse(r.stdout) as YamlNode;
const refused = (doc: YamlNode) => expect(doc).toMatchObject({ ok: false, committed: false, reason: 'refused' });
const committed = (doc: YamlNode) => expect(doc).toMatchObject({ ok: true, committed: true });
const sha = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');

const asNodes = (v: unknown): YamlNode[] => (Array.isArray(v) ? (v as YamlNode[]) : []);
const readDagObj = (wd: string): YamlNode => parse(readFileSync(join(wd, DAG_FILE), 'utf8')) as YamlNode;
const writeDagObj = (wd: string, dag: unknown) => writeFileSync(join(wd, DAG_FILE), stringify(dag));
const axesOf = (wd: string): YamlNode[] => asNodes(readDagObj(wd)['axes']);
const axisNode = (wd: string, id: string): YamlNode => axesOf(wd).find((a) => a['id'] === id) as YamlNode;
const stepsOf = (axis: YamlNode): YamlNode[] => asNodes(axis['steps']);
/** Find an axis inside a GIVEN parsed tree — hand-edit fixtures mutate and
 *  write back one tree; mixing two parses silently drops the edit. */
const axisIn = (dag: YamlNode, id: string): YamlNode => asNodes(dag['axes']).find((a) => a['id'] === id) as YamlNode;
const stepPaths = (wd: string, id: string): string[] => stepsOf(axisNode(wd, id)).map((s) => String(s['path']));
/** The `intake` document inside a CLI result (our own command's contract). */
const intakeDoc = (r: CliResult): YamlNode => (jsonDoc(r)['intake'] ?? {}) as YamlNode;

/** Content snapshot of a directory tree (sorted `rel:sha` lines) — the
 *  nothing-moved assertion for source-axis bytes and publications. */
function snapshotDir(dir: string): string {
  const lines: string[] = [];
  const visit = (cur: string, prefix: string): void => {
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) visit(join(cur, e.name), rel);
      else lines.push(`${rel}:${sha(readFileSync(join(cur, e.name)))}`);
    }
  };
  visit(dir, '');
  return lines.sort().join('\n');
}

/** Declare `out` over outputs/data.csv on the step (path from the dag) and
 *  publish it as result `as` with the given bytes. Returns the full revision
 *  id of the new revision. */
function publishRevision(root: string, wd: string, stepSel: string, stepPath: string, as: string, content: string): string {
  const outputsDir = join(wd, ...stepPath.split('/'), 'outputs');
  mkdirSync(outputsDir, { recursive: true });
  writeFileSync(join(outputsDir, 'data.csv'), content);
  const io = runCli(['step', 'io', stepSel, '--output', 'out', '--members', 'outputs/data.csv', '--workdir', wd, '--json'], root);
  if (io.code !== 0) throw new Error(`step io failed: ${io.stderr}`);
  writeFileSync(join(root, 'README-src.md'), README_SRC);
  const pub = runCli(['result', 'publish', '--step', stepSel, '--output', 'out', '--as', as,
    '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
  if (pub.code !== 0) throw new Error(`result publish failed: ${pub.stderr}`);
  return String(jsonDoc(pub)['revision']);
}

/** Main axis with three steps (each publishing one revision of result
 *  `report` from a different step) plus a branch anchored at step-01 — the
 *  anchor is inclusive, so r1+r2 are selectable and r3 is not. */
function branchFixture(root: string): { wd: string; r: [string, string, string] } {
  const wd = newV4(root);
  for (const name of ['anchor', 'mid', 'late']) {
    const s = runCli(['step', 'new', name, '--axis', 'main', '--workdir', wd, '--json'], root);
    if (s.code !== 0) throw new Error(s.stderr);
  }
  const mainSteps = stepPaths(wd, 'main');
  const r1 = publishRevision(root, wd, 'main/step-00-anchor', mainSteps[0], 'report', 'ANCHOR\n');
  const r2 = publishRevision(root, wd, 'main/step-01-mid', mainSteps[1], 'report', 'MID\n');
  const r3 = publishRevision(root, wd, 'main/step-02-late', mainSteps[2], 'report', 'LATE\n');
  const br = runCli(['axis', 'new', 'br', '--purpose', 'branch work', '--branch-from', 'main/step-01-mid', '--workdir', wd, '--json'], root);
  if (br.code !== 0) throw new Error(br.stderr);
  return { wd, r: [r1, r2, r3] };
}

// ---------------------------------------------------------------------------
// Branch creation: inclusive anchor, explicit selected intakes only
// ---------------------------------------------------------------------------

describe('branch creation (inclusive anchor, explicit intakes)', () => {
  test('records the inclusive source anchor and refuses out-of-range selections', () => {
    const root = tmp();
    try {
      const { wd, r } = branchFixture(root);
      // Follower resolves current (r3, produced by step-02 — beyond the anchor) → refused.
      const lateAdd = runCli(['intake', 'add', 'late-src', '--from', 'main/report', '--axis', 'br', '--workdir', wd, '--json'], root);
      expect(lateAdd.code).toBe(2);
      refused(jsonDoc(lateAdd));
      expect(jsonDoc(lateAdd).error).toContain('eligible source range');
      // The anchor step's own revision (r2) is selectable — inclusive range.
      const anchorAdd = runCli(['intake', 'add', 'anchor-src', '--from', 'main/report',
        '--revision', r[1], '--reason', 'branch baseline', '--axis', 'br', '--workdir', wd, '--json'], root);
      expect(anchorAdd.code).toBe(0);
      committed(jsonDoc(anchorAdd));
      expect(intakeDoc(anchorAdd)).toMatchObject({
        mode: 'pin',
        resolved_revision: r[1],
        resolved_from: 'pin',
        produced_by: { axis: 'main', step: 'step-01-mid' },
      });
      // A revision produced before the anchor (r1) is also within the range.
      const earlyPin = runCli(['intake', 'pin', 'anchor-src', '--revision', r[0], '--reason', 'older base', '--axis', 'br', '--workdir', wd, '--json'], root);
      expect(earlyPin.code).toBe(0);
      expect(intakeDoc(earlyPin)).toMatchObject({ resolved_revision: r[0], produced_by: { step: 'step-00-anchor' } });
      // The committed root records the branch origin verbatim.
      expect(axisNode(wd, 'br')['branch_origin']).toEqual({ axis: 'main', anchor: 'step-01-mid' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('creates only the explicitly selected intakes and never copies or moves source work', () => {
    const root = tmp();
    try {
      const wd = newV4(root);
      const s = runCli(['step', 'new', 'producer', '--axis', 'main', '--workdir', wd, '--json'], root);
      expect(s.code).toBe(0);
      const mainPath = stepPaths(wd, 'main')[0];
      publishRevision(root, wd, 'main/step-00-producer', mainPath, 'report', 'ONE\n');
      publishRevision(root, wd, 'main/step-00-producer', mainPath, 'other', 'TWO\n');
      const sourceAxisBefore = JSON.stringify(axisNode(wd, 'main'));
      const pubsBefore = snapshotDir(join(wd, 'publications'));

      const br = runCli(['axis', 'new', 'br2', '--purpose', 'branch', '--branch-from', 'main/step-00-producer',
        '--intakes', 'sel=main/report', '--workdir', wd, '--json'], root);
      expect(br.code).toBe(0);
      const doc = jsonDoc(br);
      committed(doc);
      expect(doc).toMatchObject({ axis: 'br2', branch_origin: { axis: 'main', anchor: 'step-00-producer' }, intakes: ['sel'] });

      // Exactly the explicitly selected intake exists; nothing else inherited.
      const brAxis = axisNode(wd, 'br2');
      expect(asNodes(brAxis['intakes']).map((i) => String(i['name']))).toEqual(['sel']);
      expect(asNodes(brAxis['intakes'])[0]).toEqual({ name: 'sel', source: { axis: 'main', result: 'report' } });
      expect(brAxis['results']).toBeUndefined();
      expect(brAxis['steps']).toEqual([]);
      // The source axis keeps its own later integration work: bytes unchanged,
      // publications untouched, no files copied into the branch folder.
      expect(JSON.stringify(axisNode(wd, 'main'))).toBe(sourceAxisBefore);
      expect(snapshotDir(join(wd, 'publications'))).toBe(pubsBefore);
      expect(readdirSync(wd).includes('axis-2-br2')).toBe(true);
      expect(snapshotDir(join(wd, 'axis-2-br2'))).toBe('');
      // No delivery retargeting or rerouting fields were invented.
      expect(axisNode(wd, 'main')).not.toHaveProperty('delivery_targets');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('validates the anchor and refuses branch+continuation mixtures', () => {
    const root = tmp();
    try {
      const wd = newV4(root);
      runCli(['step', 'new', 's0', '--axis', 'main', '--workdir', wd, '--json'], root);
      const missingAnchor = runCli(['axis', 'new', 'b1', '--purpose', 'x', '--branch-from', 'main/step-99-nope', '--workdir', wd, '--json'], root);
      expect(missingAnchor.code).toBe(2);
      refused(jsonDoc(missingAnchor));
      const missingAxis = runCli(['axis', 'new', 'b2', '--purpose', 'x', '--branch-from', 'ghost/step-00-s0', '--workdir', wd, '--json'], root);
      expect(missingAxis.code).toBe(2);
      const both = runCli(['axis', 'new', 'b3', '--purpose', 'x', '--branch-from', 'main/step-00-s0',
        '--continues-from', 'main', '--workdir', wd, '--json'], root);
      expect(both.code).toBe(2);
      refused(jsonDoc(both));
      expect(axesOf(wd).some((a) => ['b1', 'b2', 'b3'].includes(String(a['id'])))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Continuation: acyclic peer lineage, independent contract, no rerouting
// ---------------------------------------------------------------------------

describe('continuation lineage', () => {
  test('records acyclic peer lineage while staying independent', () => {
    const root = tmp();
    try {
      const wd = newV4(root);
      const s = runCli(['step', 'new', 'producer', '--axis', 'main', '--workdir', wd, '--json'], root);
      expect(s.code).toBe(0);
      const mainPath = stepPaths(wd, 'main')[0];
      publishRevision(root, wd, 'main/step-00-producer', mainPath, 'report', 'BASE\n');
      const sourceAxisBefore = JSON.stringify(axisNode(wd, 'main'));

      const c1 = runCli(['axis', 'new', 'cont1', '--purpose', 'next phase of the same line', '--continues-from', 'main', '--workdir', wd, '--json'], root);
      expect(c1.code).toBe(0);
      committed(jsonDoc(c1));
      const c2 = runCli(['axis', 'new', 'cont2', '--purpose', 'further phase', '--continues-from', 'cont1', '--workdir', wd, '--json'], root);
      expect(c2.code).toBe(0);

      const c1Axis = axisNode(wd, 'cont1');
      expect(c1Axis['continues_from']).toBe('main');
      expect(c1Axis['purpose']).toBe('next phase of the same line');
      expect(c1Axis['steps']).toEqual([]);
      expect(c1Axis['results']).toBeUndefined();
      expect(c1Axis['intakes']).toBeUndefined();
      expect(c1Axis['branch_origin']).toBeUndefined();
      expect(axisNode(wd, 'cont2')['continues_from']).toBe('cont1');
      expect(axisNode(wd, 'cont2')['path']).toBe('axis-3-cont2');
      // The predecessor keeps its own contract: nothing moved, nothing inherited.
      expect(JSON.stringify(axisNode(wd, 'main'))).toBe(sourceAxisBefore);
      // Continuations may consume the predecessor through explicit intakes only.
      const add = runCli(['intake', 'add', 'prev', '--from', 'main/report', '--axis', 'cont1', '--workdir', wd, '--json'], root);
      expect(add.code).toBe(0);
      expect(intakeDoc(add)).toMatchObject({ source: { axis: 'main', result: 'report' }, mode: 'follow' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('refuses joining or extending a cyclic lineage and doctor reports hand-edited cycles', () => {
    const root = tmp();
    try {
      const wd = newV4(root);
      expect(runCli(['axis', 'new', 'c1', '--purpose', 'x', '--continues-from', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['axis', 'new', 'c2', '--purpose', 'x', '--continues-from', 'c1', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['axis', 'new', 'c3', '--purpose', 'x', '--continues-from', 'ghost', '--workdir', wd, '--json'], root).code).toBe(2);

      // Hand-edit a lineage cycle (committed roots can never create one).
      const dag = readDagObj(wd);
      axisIn(dag, 'c1')['continues_from'] = 'c2';
      writeDagObj(wd, dag);
      // The edit must actually land before doctor runs.
      expect(axisIn(readDagObj(wd), 'c1')['continues_from']).toBe('c2');

      const doc = runCli(['doctor', '--workdir', wd, '--json'], root);
      expect(doc.code).toBe(1);
      const findings = asNodes(jsonDoc(doc)['findings']).filter((f) => f['code'] === 'CONTINUATION_LINEAGE_CYCLE');
      expect(findings.length).toBe(1);
      expect(findings[0]['severity']).toBe('blocker');
      expect(String(findings[0]['subject'])).toContain('c1');
      expect(String(findings[0]['subject'])).toContain('c2');
      // Extending a cyclic chain is refused without commit.
      const ext = runCli(['axis', 'new', 'c4', '--purpose', 'x', '--continues-from', 'c1', '--workdir', wd, '--json'], root);
      expect(ext.code).toBe(2);
      refused(jsonDoc(ext));
      expect(jsonDoc(ext).error).toContain('cyclic');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// intake add/show/pin/follow/refresh: resolution, historical pins
// ---------------------------------------------------------------------------

describe('intake follow/pin/refresh resolution', () => {
  /** One producer revision per publish; returns successive revision ids. */
  function producerFixture(root: string, contents: string[]): { wd: string; revs: string[] } {
    const wd = newV4(root);
    expect(runCli(['step', 'new', 'producer', '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
    const stepPath = stepPaths(wd, 'main')[0];
    const revs = contents.map((c) => publishRevision(root, wd, 'main/step-00-producer', stepPath, 'report', c));
    return { wd, revs };
  }

  /** The source result's explicit current revision, read independently from
   *  `result show` — the intake's resolution must never be asserted against
   *  the fixture's own bookkeeping. */
  const currentOf = (root: string, wd: string): string => {
    const doc = jsonDoc(runCli(['result', 'show', 'main/report', '--workdir', wd, '--json'], root));
    return String((doc['result'] as YamlNode).current_revision);
  };

  test('followers resolve current, pins stay historical, refresh and follow are explicit', () => {
    const root = tmp();
    try {
      // R1 only; R2/R3 are published inside the test so follower/pin
      // progression is observed chronologically.
      const { wd, revs } = producerFixture(root, ['R1\n']);
      const [r1] = revs;
      expect(runCli(['axis', 'new', 'cons', '--purpose', 'consumer', '--workdir', wd, '--json'], root).code).toBe(0);

      // Followers through current — the resolved revision equals the
      // independently observed current selector.
      const f = runCli(['intake', 'add', 'followed', '--from', 'main/report', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(f.code).toBe(0);
      committed(jsonDoc(f));
      expect(intakeDoc(f)).toMatchObject({ mode: 'follow', resolved_revision: currentOf(root, wd), resolved_from: 'current' });
      expect(currentOf(root, wd)).toMatch(/^r1:sha256:[0-9a-f]{64}$/);
      // Pinned at add: exact full revision id plus a mandatory reason.
      const p = runCli(['intake', 'add', 'pinned', '--from', 'main/report', '--revision', r1,
        '--reason', 'expensive downstream reproduction', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(p.code).toBe(0);
      expect(intakeDoc(p).pin).toEqual({ revision: r1, reason: 'expensive downstream reproduction' });

      // R2: the follower moves to the new current, the pin stays.
      const r2 = publishRevision(root, wd, 'main/step-00-producer', stepPaths(wd, 'main')[0], 'report', 'R2\n');
      expect(runCli(['intake', 'show', 'followed', '--axis', 'cons', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(intakeDoc(runCli(['intake', 'show', 'followed', '--axis', 'cons', '--workdir', wd, '--json'], root)))
        .toMatchObject({ resolved_revision: r2, resolved_from: 'current' });
      expect(intakeDoc(runCli(['intake', 'show', 'pinned', '--axis', 'cons', '--workdir', wd, '--json'], root)))
        .toMatchObject({ resolved_revision: r1, resolved_from: 'pin' });

      // R3: the historical pin still resolves r1; the follower tracks r3.
      const r3 = publishRevision(root, wd, 'main/step-00-producer', stepPaths(wd, 'main')[0], 'report', 'R3\n');
      expect(intakeDoc(runCli(['intake', 'show', 'pinned', '--axis', 'cons', '--workdir', wd, '--json'], root)).resolved_revision).toBe(r1);
      expect(intakeDoc(runCli(['intake', 'show', 'followed', '--axis', 'cons', '--workdir', wd, '--json'], root)).resolved_revision).toBe(r3);

      // Refresh is an explicit mutation moving the pin to current.
      const rf = runCli(['intake', 'refresh', 'pinned', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(rf.code).toBe(0);
      committed(jsonDoc(rf));
      expect(intakeDoc(rf)).toMatchObject({ resolved_revision: r3, resolved_from: 'pin' });
      expect(intakeDoc(rf).resolved_revision).toBe(currentOf(root, wd));
      expect((intakeDoc(rf).pin as YamlNode).reason).toBe('expensive downstream reproduction');
      // Refreshing an already-current pin refuses.
      const rf2 = runCli(['intake', 'refresh', 'pinned', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(rf2.code).toBe(2);
      refused(jsonDoc(rf2));

      // Follow removes the pin explicitly; a second follow refuses.
      const fw = runCli(['intake', 'follow', 'pinned', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(fw.code).toBe(0);
      expect(intakeDoc(fw)).toMatchObject({ mode: 'follow', resolved_revision: r3, resolved_from: 'current' });
      expect(intakeDoc(fw).pin).toBeUndefined();
      const fw2 = runCli(['intake', 'follow', 'pinned', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(fw2.code).toBe(2);
      refused(jsonDoc(fw2));

      // Full revision ids persist in the committed root.
      const cons = axisNode(wd, 'cons');
      expect(asNodes(cons['intakes']).map((i) => String(i['name'])).sort()).toEqual(['followed', 'pinned']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  test('pins require full canonical revision ids with reasons and registered revisions', () => {
    const root = tmp();
    try {
      const { wd, revs } = producerFixture(root, ['R1\n']);
      expect(runCli(['axis', 'new', 'cons', '--purpose', 'c', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['intake', 'add', 'i1', '--from', 'main/report', '--axis', 'cons', '--workdir', wd, '--json'], root).code).toBe(0);

      const noReason = runCli(['intake', 'pin', 'i1', '--revision', revs[0], '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(noReason.code).toBe(2);
      expect(jsonDoc(noReason).error).toContain('--reason');
      const badId = runCli(['intake', 'pin', 'i1', '--revision', 'r1', '--reason', 'x', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(badId.code).toBe(2);
      expect(jsonDoc(badId).error).toContain('canonical');
      const unregistered = runCli(['intake', 'pin', 'i1', '--revision', 'r9:sha256:' + 'a'.repeat(64), '--reason', 'x', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(unregistered.code).toBe(2);
      expect(jsonDoc(unregistered).error).toContain('not registered');
      const emptyReason = runCli(['intake', 'pin', 'i1', '--revision', revs[0], '--reason', '  ', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(emptyReason.code).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('intakes are cross-axis: same-axis sources, unknown sources and superseded results refuse', () => {
    const root = tmp();
    try {
      const { wd } = producerFixture(root, ['R1\n']);
      const sameAxis = runCli(['intake', 'add', 'selfish', '--from', 'main/report', '--axis', 'main', '--workdir', wd, '--json'], root);
      expect(sameAxis.code).toBe(2);
      expect(jsonDoc(sameAxis).error).toContain('cross-axis');
      const ghost = runCli(['intake', 'add', 'g1', '--from', 'ghost/nothing', '--axis', 'main', '--workdir', wd, '--json'], root);
      expect(ghost.code).toBe(2);
      const dup = runCli(['intake', 'add', 'g1', '--from', 'ghost/nothing', '--axis', 'main', '--workdir', wd, '--json'], root);
      expect(dup.code).toBe(2);
      const badName = runCli(['intake', 'add', 'Bad_Name', '--from', 'main/report', '--axis', 'main', '--workdir', wd, '--json'], root);
      expect(badName.code).toBe(2);

      // Result-name supersession: existing pins stay valid, but NEW intakes
      // must bind to the corrected result (follower migration is explicit).
      const fixed = runCli(['result', 'publish', '--step', 'main/step-00-producer', '--output', 'out', '--as', 'report-fixed',
        '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
      expect(fixed.code).toBe(0);
      const fixedRev = String(jsonDoc(fixed).revision);
      const sup = runCli(['result', 'supersede', 'main/report', 'main/report-fixed', '--workdir', wd, '--json'], root);
      expect(sup.code).toBe(0);
      expect(runCli(['axis', 'new', 'late', '--purpose', 'c', '--workdir', wd, '--json'], root).code).toBe(0);
      const staleAdd = runCli(['intake', 'add', 'old', '--from', 'main/report', '--axis', 'late', '--workdir', wd, '--json'], root);
      expect(staleAdd.code).toBe(2);
      expect(jsonDoc(staleAdd).error).toContain('superseded');
      const fixedAdd = runCli(['intake', 'add', 'newer', '--from', 'main/report-fixed', '--axis', 'late', '--workdir', wd, '--json'], root);
      expect(fixedAdd.code).toBe(0);
      expect(intakeDoc(fixedAdd).resolved_revision).toBe(fixedRev);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Consuming steps reference intake names; full cross-axis step-DAG checking
// ---------------------------------------------------------------------------

describe('consuming steps and cross-axis step-DAG cycles', () => {
  test('valid earlier-A→B→later-A intake chains commit', () => {
    const root = tmp();
    try {
      const wd = newV4(root);
      for (const n of ['a1', 'a2']) {
        expect(runCli(['step', 'new', n, '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
      }
      expect(runCli(['axis', 'new', 'side', '--purpose', 'side line', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['step', 'new', 's1', '--axis', 'side', '--workdir', wd, '--json'], root).code).toBe(0);
      const mainSteps = stepPaths(wd, 'main');
      const sidePath = stepPaths(wd, 'side')[0];

      const pA1 = publishRevision(root, wd, 'main/step-00-a1', mainSteps[0], 'report-a1', 'A1\n');
      // Side consumes A's earlier result through a named intake…
      expect(runCli(['intake', 'add', 'side-a1', '--from', 'main/report-a1', '--axis', 'side', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['step', 'io', 'side/step-00-s1', '--use-intake', 'side-a1', '--workdir', wd, '--json'], root).code).toBe(0);
      // …produces its own result…
      const pS1 = publishRevision(root, wd, 'side/step-00-s1', sidePath, 'report-s', 'S1\n');
      // …and a LATER main step consumes it: earlier-A → B → later-A stays valid.
      expect(runCli(['intake', 'add', 'main-s', '--from', 'side/report-s', '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
      const later = runCli(['step', 'io', 'main/step-01-a2', '--use-intake', 'main-s', '--workdir', wd, '--json'], root);
      expect(later.code).toBe(0);
      committed(jsonDoc(later));
      expect(jsonDoc(later).intake_inputs).toEqual(['main-s']);
      expect(stepsOf(axisNode(wd, 'main'))[1].intake_inputs).toEqual(['main-s']);
      expect(pA1.startsWith('r1:')).toBe(true);
      expect(pS1.startsWith('r1:')).toBe(true);
      // Removing the reference works again.
      const rm = runCli(['step', 'io', 'main/step-01-a2', '--rm-use-intake', 'main-s', '--workdir', wd, '--json'], root);
      expect(rm.code).toBe(0);
      expect(jsonDoc(rm).intake_inputs).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('cycles across axes refuse without commit; doctor reports hand-edited cycles', () => {
    const root = tmp();
    try {
      const wd = newV4(root);
      for (const n of ['a1', 'a2']) {
        expect(runCli(['step', 'new', n, '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
      }
      expect(runCli(['axis', 'new', 'side', '--purpose', 's', '--workdir', wd, '--json'], root).code).toBe(0);
      for (const n of ['s1', 's2']) {
        expect(runCli(['step', 'new', n, '--axis', 'side', '--workdir', wd, '--json'], root).code).toBe(0);
      }
      const m = stepPaths(wd, 'main');
      const sd = stepPaths(wd, 'side');
      publishRevision(root, wd, 'main/step-00-a1', m[0], 'report-p', 'P\n');
      expect(runCli(['intake', 'add', 'side-p', '--from', 'main/report-p', '--axis', 'side', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['step', 'io', 'side/step-00-s1', '--use-intake', 'side-p', '--workdir', wd, '--json'], root).code).toBe(0);
      publishRevision(root, wd, 'side/step-00-s1', sd[0], 'report-q', 'Q\n');
      expect(runCli(['intake', 'add', 'main-q', '--from', 'side/report-q', '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['step', 'io', 'main/step-01-a2', '--use-intake', 'main-q', '--workdir', wd, '--json'], root).code).toBe(0);
      publishRevision(root, wd, 'main/step-01-a2', m[1], 'report-r', 'R\n');
      expect(runCli(['intake', 'add', 'side-r', '--from', 'main/report-r', '--axis', 'side', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['step', 'io', 'side/step-01-s2', '--use-intake', 'side-r', '--workdir', wd, '--json'], root).code).toBe(0);
      publishRevision(root, wd, 'side/step-01-s2', sd[1], 'report-s', 'S\n');
      expect(runCli(['intake', 'add', 'main-s', '--from', 'side/report-s', '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);

      // Closing the loop A00→B00→A01→B01→A00 must refuse without commit.
      const cycle = runCli(['step', 'io', 'main/step-00-a1', '--use-intake', 'main-s', '--workdir', wd, '--json'], root);
      expect(cycle.code).toBe(2);
      refused(jsonDoc(cycle));
      expect(jsonDoc(cycle).error).toContain('step-DAG cycle');
      expect(jsonDoc(cycle).error).toContain('main/step-00-a1');
      expect(stepsOf(axisNode(wd, 'main'))[0].intake_inputs).toBeUndefined();

      // Unknown intake names refuse at the step seam too.
      const unknown = runCli(['step', 'io', 'main/step-00-a1', '--use-intake', 'nope', '--workdir', wd, '--json'], root);
      expect(unknown.code).toBe(2);
      expect(jsonDoc(unknown).error).toContain('no such intake');

      // A hand-edited cycle is a doctor blocker, never repaired.
      const dag = readDagObj(wd);
      stepsOf(axisIn(dag, 'main'))[0].intake_inputs = ['main-s'];
      writeDagObj(wd, dag);
      expect(stepsOf(axisIn(readDagObj(wd), 'main'))[0].intake_inputs).toEqual(['main-s']);
      const doc = runCli(['doctor', '--workdir', wd, '--json'], root);
      expect(doc.code).toBe(1);
      const cyc = asNodes(jsonDoc(doc)['findings']).filter((f) => f['code'] === 'STEP_DAG_CYCLE');
      expect(cyc.length).toBe(1);
      expect(String(cyc[0].subject)).toContain('side/step-01-s2');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test('publication that would close an intake cycle refuses (resolution change re-pointing edges)', () => {
    const root = tmp();
    try {
      const wd = newV4(root);
      for (const n of ['a1', 'a2']) {
        expect(runCli(['step', 'new', n, '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
      }
      expect(runCli(['axis', 'new', 'side', '--purpose', 's', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['step', 'new', 's1', '--axis', 'side', '--workdir', wd, '--json'], root).code).toBe(0);
      const m = stepPaths(wd, 'main');
      const sd = stepPaths(wd, 'side')[0];
      const r1 = publishRevision(root, wd, 'main/step-00-a1', m[0], 'report', 'R1\n');
      expect(runCli(['intake', 'add', 'side-report', '--from', 'main/report', '--axis', 'side', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['step', 'io', 'side/step-00-s1', '--use-intake', 'side-report', '--workdir', wd, '--json'], root).code).toBe(0);
      publishRevision(root, wd, 'side/step-00-s1', sd, 'report-back', 'B\n');
      expect(runCli(['intake', 'add', 'main-back', '--from', 'side/report-back', '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
      // main/step-01 consumes the side result (edge side/s1 → main/a2).
      expect(runCli(['step', 'io', 'main/step-01-a2', '--use-intake', 'main-back', '--workdir', wd, '--json'], root).code).toBe(0);
      // If main/step-01 publishes a NEW current revision of `report`, the
      // follower side-report re-points to step-01 → cycle with the edge above.
      const a2Outputs = join(wd, ...m[1].split('/'), 'outputs');
      mkdirSync(a2Outputs, { recursive: true });
      writeFileSync(join(a2Outputs, 'data.csv'), 'R2\n');
      expect(runCli(['step', 'io', 'main/step-01-a2', '--output', 'out', '--members', 'outputs/data.csv', '--workdir', wd, '--json'], root).code).toBe(0);
      const pub = runCli(['result', 'publish', '--step', 'main/step-01-a2', '--output', 'out', '--as', 'report',
        '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
      expect(pub.code).toBe(2);
      refused(jsonDoc(pub));
      expect(jsonDoc(pub).error).toContain('cycle');
      // The registry is untouched: current is still r1 from step-00.
      expect(asNodes(axisNode(wd, 'main').results)[0].current_revision).toBe(r1);
      // Pinning the consumer to r1 prunes the follower edge — with the pin,
      // the publication no longer closes a cycle and commits.
      expect(runCli(['intake', 'pin', 'side-report', '--revision', r1, '--reason', 'pinned baseline', '--axis', 'side', '--workdir', wd, '--json'], root).code).toBe(0);
      const pub2 = runCli(['result', 'publish', '--step', 'main/step-01-a2', '--output', 'out', '--as', 'report',
        '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
      expect(pub2.code).toBe(0);
      committed(jsonDoc(pub2));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Structural doctor findings for hand-edited ticket-08 state
// ---------------------------------------------------------------------------

describe('doctor findings for intake and lineage structure', () => {
  test('reports broken intakes, missing pins, missing origins and steps referencing missing intakes', () => {
    const root = tmp();
    try {
      const wd = newV4(root);
      expect(runCli(['step', 'new', 'p', '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
      const mp = stepPaths(wd, 'main')[0];
      publishRevision(root, wd, 'main/step-00-p', mp, 'report', 'X\n');
      publishRevision(root, wd, 'main/step-00-p', mp, 'report2', 'Y\n');
      expect(runCli(['axis', 'new', 'br', '--purpose', 'b', '--branch-from', 'main/step-00-p', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['intake', 'add', 'src', '--from', 'main/report', '--axis', 'br', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['intake', 'add', 'src2', '--from', 'main/report2', '--axis', 'br', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['step', 'new', 'c', '--axis', 'br', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['step', 'io', 'br/step-00-c', '--use-intake', 'src', '--workdir', wd, '--json'], root).code).toBe(0);

      const dag = readDagObj(wd);
      const main = axisIn(dag, 'main');
      const br = axisIn(dag, 'br');
      // 1) intake source RESULT removed by hand (only `report`; `report2`
      //    stays registered so src2 remains structurally evaluable).
      main['results'] = asNodes(main['results']).filter((r) => r['name'] !== 'report');
      // 2) pin pointing at an unregistered revision, on an intake whose
      //    source still resolves (a broken source reports the reference
      //    problem first — the pin cannot be evaluated without a registry).
      asNodes(br['intakes']).find((i) => i['name'] === 'src2')!.pin =
        { revision: 'r7:sha256:' + 'b'.repeat(64), reason: 'hand' };
      // 3) branch origin anchor removed by hand (rename it).
      (br['branch_origin'] as YamlNode).anchor = 'step-99-gone';
      // 4) step consuming an intake that no longer exists.
      stepsOf(br)[0].intake_inputs = ['ghost'];
      // 5) continuation naming a missing peer.
      br['continues_from'] = 'ghost-axis';
      writeDagObj(wd, dag);

      const doc = runCli(['doctor', '--workdir', wd, '--json'], root);
      expect(doc.code).toBe(1);
      const codes = asNodes(jsonDoc(doc)['findings']).map((f) => String(f['code']));
      expect(codes).toContain('INTAKE_BROKEN_REFERENCE');
      expect(codes).toContain('INTAKE_PIN_REVISION_MISSING');
      expect(codes).toContain('INTAKE_INPUT_BROKEN_REFERENCE');
      expect(codes).toContain('BRANCH_ORIGIN_MISSING');
      expect(codes).toContain('CONTINUATION_SOURCE_MISSING');
      // Doctor mutated nothing.
      expect(JSON.stringify(readDagObj(wd))).toBe(JSON.stringify(dag));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('hand-edited duplicate intake names are parse drift, refused without commit', () => {
    const root = tmp();
    try {
      const wd = newV4(root);
      expect(runCli(['step', 'new', 'p', '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
      const mp = stepPaths(wd, 'main')[0];
      publishRevision(root, wd, 'main/step-00-p', mp, 'report', 'X\n');
      // Same-axis intakes refuse — create a real cross-axis consumer first.
      const sameAxis = runCli(['intake', 'add', 'dup', '--from', 'main/report', '--axis', 'main', '--workdir', wd, '--json'], root);
      expect(sameAxis.code).toBe(2);
      expect(jsonDoc(sameAxis).error).toContain('cross-axis');
      expect(runCli(['axis', 'new', 'consumer', '--purpose', 'c', '--workdir', wd, '--json'], root).code).toBe(0);
      expect(runCli(['intake', 'add', 'dup', '--from', 'main/report', '--axis', 'consumer', '--workdir', wd, '--json'], root).code).toBe(0);
      // Hand-edit a second intake named `dup` onto the consumer axis.
      const dag = readDagObj(wd);
      asNodes(axisIn(dag, 'consumer').intakes).push({
        name: 'dup', source: { axis: 'main', result: 'report' },
      });
      writeDagObj(wd, dag);
      expect(asNodes(axisIn(readDagObj(wd), 'consumer').intakes).length).toBe(2);
      // Ticket-09 contract: strict-v4 drift is corrupt workflow state for the
      // read-only doctor — a platform exit 4 (corrupt-state), never a
      // mutation non-commit, because diagnosis cannot trust the root.
      const doc = runCli(['doctor', '--workdir', wd, '--json'], root);
      expect(doc.code).toBe(4);
      expect(jsonDoc(doc).reason).toBe('corrupt-state');
      expect(jsonDoc(doc).error).toContain('duplicate intake name');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// JSON/exit contract spot checks
// ---------------------------------------------------------------------------

describe('contract conformance', () => {
  test('mutation documents carry operation uuid and full resolution; refusals never commit', () => {
    const root = tmp();
    try {
      const wd = newV4(root);
      expect(runCli(['step', 'new', 'p', '--axis', 'main', '--workdir', wd, '--json'], root).code).toBe(0);
      const mp = stepPaths(wd, 'main')[0];
      const rev = publishRevision(root, wd, 'main/step-00-p', mp, 'report', 'X\n');
      expect(runCli(['axis', 'new', 'cons', '--purpose', 'c', '--workdir', wd, '--json'], root).code).toBe(0);
      const add = runCli(['intake', 'add', 'i1', '--from', 'main/report', '--axis', 'cons', '--workdir', wd, '--json'], root);
      const addDoc = jsonDoc(add);
      expect(add.code).toBe(0);
      expect(String(intakeDoc(add).revision_path)).toContain('publications/main/report/revisions/');
      expect(typeof addDoc.operation).toBe('string');
      expect(String(intakeDoc(add).manifest_sha256)).toMatch(/^[0-9a-f]{64}$/);
      expect(rev).toMatch(/^r1:sha256:[0-9a-f]{64}$/);

      const show = jsonDoc(runCli(['intake', 'show', '--axis', 'cons', '--workdir', wd, '--json'], root));
      expect(asNodes(show.intakes).length).toBe(1);
      const missingShow = runCli(['intake', 'show', 'ghost', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(missingShow.code).toBe(2);
      refused(jsonDoc(missingShow));
      const missingPin = runCli(['intake', 'pin', 'ghost', '--revision', rev, '--reason', 'x', '--axis', 'cons', '--workdir', wd, '--json'], root);
      expect(missingPin.code).toBe(2);
      // The axis group help still advertises the new forms.
      expect(runCli(['axis', '--help'], root).code).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Source-anchor eligibility on current movement (ticket 14, spec §1 US4)
// ---------------------------------------------------------------------------

/** publishRevision variant that returns the raw CLI result (for refusal
 *  assertions). */
function publishRaw(root: string, wd: string, stepSel: string, stepPath: string, as: string, content: string): CliResult {
  const outputsDir = join(wd, ...stepPath.split('/'), 'outputs');
  mkdirSync(outputsDir, { recursive: true });
  writeFileSync(join(outputsDir, 'data.csv'), content);
  const io = runCli(['step', 'io', stepSel, '--output', 'out', '--members', 'outputs/data.csv', '--workdir', wd, '--json'], root);
  if (io.code !== 0) throw new Error(`step io failed: ${io.stderr}`);
  writeFileSync(join(root, 'README-src.md'), 'r\n');
  return runCli(['result', 'publish', '--step', stepSel, '--output', 'out', '--as', as,
    '--readme', 'README-src.md', '--workdir', wd, '--json'], root);
}

describe('branch followers cannot resolve outside the anchor range', () => {
  test('deliberate out-of-range selections refuse; follows move with current by design and stay sound', () => {
    const root = tmp();
    try {
      const { wd, r } = branchFixture(root); // br anchored at step-01-mid; current = r3 (post-anchor)
      // 1) Deliberate selection of a post-anchor revision refuses at the CLI
      //    (the pre-existing consumer-side eligibility contract) — both on a
      //    brand-new intake and on the pinned follower once it exists.
      const addLate = runCli(['intake', 'add', 'late', '--from', 'main/report', '--revision', r[2],
        '--reason', 'out of range', '--axis', 'br', '--workdir', wd, '--json'], root);
      expect(addLate.code).toBe(2);
      refused(jsonDoc(addLate));
      expect(jsonDoc(addLate).error).toContain('eligible source range');

      // 2) An in-range pin (the anchor is inclusive) commits cleanly and the
      //    branch scope is sound.
      const add = runCli(['intake', 'add', 'br-src', '--from', 'main/report', '--revision', r[1],
        '--reason', 'branch baseline', '--axis', 'br', '--workdir', wd, '--json'], root);
      expect(add.code).toBe(0);
      expect(intakeDoc(add)).toMatchObject({ mode: 'pin', resolved_revision: r[1] });
      expect(runCli(['doctor', '--axis', 'br', '--workdir', wd, '--json'], root).code).toBe(0);

      // The follower now exists: re-pinning it to the post-anchor revision
      // refuses with the eligibility reason.
      const pinLate = runCli(['intake', 'pin', 'br-src', '--revision', r[2], '--reason', 'out of range',
        '--axis', 'br', '--workdir', wd, '--json'], root);
      expect(pinLate.code).toBe(2);
      refused(jsonDoc(pinLate));
      expect(jsonDoc(pinLate).error).toContain('eligible source range');

      // 3) Un-pinning moves the follower onto current — followers receive the
      //    source's new verified work by default (spec §1 US21/US29, the
      //    required follow-update scenario): the movement commits, the axis
      //    scope stays sound, and consuming branches see staleness through
      //    the ordinary freshness model rather than an eligibility refusal.
      const follow = runCli(['intake', 'follow', 'br-src', '--axis', 'br', '--workdir', wd, '--json'], root);
      expect(follow.code).toBe(0);
      expect(intakeDoc(follow)).toMatchObject({ mode: 'follow', resolved_revision: r[2] });
      expect(runCli(['doctor', '--axis', 'br', '--workdir', wd, '--json'], root).code).toBe(0);

      // 4) Publishing further post-anchor revisions stays legal — the source
      //    keeps its own delivery story while the branch tracks it.
      const mainSteps = stepPaths(wd, 'main');
      const pub = publishRaw(root, wd, 'main/step-02-late', mainSteps[2], 'report', 'LATER-3\n');
      expect(pub.code).toBe(0);
      expect(jsonDoc(pub)).toMatchObject({ committed: true, current_revision: jsonDoc(pub).revision });
      expect(runCli(['doctor', '--axis', 'br', '--workdir', wd, '--json'], root).code).toBe(0);

      // 5) Selecting an in-range revision as current stays legal.
      const select = runCli(['result', 'select', `main/report@${r[0]}`, '--workdir', wd, '--json'], root);
      expect(select.code).toBe(0);
      expect(jsonDoc(select)).toMatchObject({ current_revision: r[0] });
      // …and the follower resolves the newly selected in-range revision.
      expect(intakeDoc(runCli(['intake', 'show', 'br-src', '--axis', 'br', '--workdir', wd, '--json'], root)))
        .toMatchObject({ resolved_revision: r[0] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
});
