/**
 * Contract-required verification (ticket 06, spec §3/§5) and the shared
 * immutable-byte helpers.
 *
 * Revision-bound contracts declare required check ids; publication runs every
 * applicable check against the staged publication bytes (outside the lock)
 * and persists one immutable per-check record binding the revision id, the
 * producer manifest hash, the outcome, the verifier method and every
 * evidence file by path/length/SHA-256. The root registration binds every
 * record in turn. Records and evidence never enter revision identity.
 *
 * Doctor-side findings detect missing, changed or unexpected records and
 * payloads read-only: doctor never re-runs a check and never repairs, so
 * later working-source/tool/environment changes cannot retroactively
 * invalidate intact historical evidence. Missing required evidence stays
 * unknown (never healthy); failed outcomes are verification blockers.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { walkFiles } from './fsutil.ts';
import { jcsStringify, sha256Hex } from './canonical.ts';
import { UsageRefusedError } from './contract.ts';
import type { DoctorFinding } from './handoffs.ts';
import {
  ContractChecksSchema,
  VerificationRecordSchema,
  type ByteDescriptor,
  type DeclaredCheck,
  type ResultRevision,
  type VerificationRecord,
} from './schema.ts';

// ---------------------------------------------------------------------------
// Immutable-byte helpers (shared with publication staging and doctor)
// ---------------------------------------------------------------------------

/** Descriptor of one file on disk: `path` is caller-chosen (usually the
 *  canonical relative name), length and SHA-256 come from the bytes. */
export function descriptorOfAbs(path: string, abs: string): ByteDescriptor {
  const bytes = readFileSync(abs);
  return { path, length: bytes.length, sha256: sha256Hex(bytes) };
}

/** SHA-256 over the RFC 8785 canonical form of a list — the aggregate hash
 *  that binds a whole descriptor/path list (spec §3 hashed dirty state). */
export function canonicalListHash(list: unknown): string {
  return sha256Hex(Buffer.from(jcsStringify(list), 'utf8'));
}

/** Mismatch description for one file against its descriptor, or null when the
 *  bytes match exactly. 'missing' marks an absent path. */
export function fileMismatch(abs: string, expected: { length: number; sha256: string }): string | null {
  let stat: Stats;
  try {
    stat = statSync(abs);
  } catch {
    return 'missing';
  }
  if (!stat.isFile()) return 'not a regular file';
  const bytes = readFileSync(abs);
  const digest = sha256Hex(bytes);
  if (digest !== expected.sha256 || bytes.length !== expected.length) {
    return `sha256:${digest} length ${bytes.length}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Checks contracts (spec §3: revision-bound contracts declare required checks)
// ---------------------------------------------------------------------------

/** Settled verification layout inside a revision directory (spec §3). */
export const VERIFICATION_DIR = 'verification';
export const VERIFICATION_CHECKS_DIR = `${VERIFICATION_DIR}/checks`;
export const VERIFICATION_EVIDENCE_DIR = `${VERIFICATION_DIR}/evidence`;

/** A verifier that neither exits nor fails within this budget is recorded as
 *  a failed check with the kill signal as evidence. */
const CHECK_TIMEOUT_MS = 120_000;

/**
 * Parse contract bytes as a v1 checks contract. Returns the declared checks;
 * [] marks opaque bytes (not JSON, not an object, or a pre-v1 file without a
 * version — ticket-05 contract fixtures stay legal and declare nothing). A
 * file that carries BOTH a version and checks must be a valid v1 contract:
 * publication refuses such bytes (`onInvalid: 'refuse'`, the default) rather
 * than silently ignoring a future-format or malformed declaring contract,
 * while doctor treats them as opaque (`'opaque'`) so a hand-crafted
 * manifest/contract pair surfaces as findings instead of crashing the read.
 */
export function parseDeclaringContract(
  bytes: Buffer,
  name: string,
  onInvalid: 'refuse' | 'opaque' = 'refuse',
): DeclaredCheck[] {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    return [];
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
  if (!('checks' in raw)) return [];
  if (!('version' in raw)) return [];
  const res = ContractChecksSchema.safeParse(raw);
  if (!res.success) {
    if (onInvalid === 'opaque') return [];
    throw new UsageRefusedError(
      `contract file '${name}' looks like a checks contract but is not a valid v1 one:`
        + ` ${res.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return res.data.checks;
}

/**
 * Every check required by the publication's contract files. Duplicate check
 * ids across contract files refuse — the required-check set must stay
 * unambiguous so required evidence is well-defined.
 */
export function requiredChecks(contracts: Array<{ name: string; bytes: Buffer }>): DeclaredCheck[] {
  const out: DeclaredCheck[] = [];
  const seen = new Set<string>();
  for (const c of contracts) {
    for (const check of parseDeclaringContract(c.bytes, c.name)) {
      if (seen.has(check.id)) {
        throw new UsageRefusedError(
          `check id '${check.id}' is declared more than once across the contract files`
            + ' — check ids must be unique so required evidence is unambiguous',
        );
      }
      seen.add(check.id);
      out.push(check);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Running checks against staged bytes
// ---------------------------------------------------------------------------

export interface CheckOutcome {
  check: DeclaredCheck;
  outcome: 'pass' | 'fail';
  exit_code: number | null;
  signal?: string;
  /** Every evidence file as revision-relative descriptors, sorted by path. */
  evidence: ByteDescriptor[];
}

/**
 * Run every contract-declared check against the staged revision directory
 * (spec §3: applicable checks run against staged publication bytes before
 * registration; computation and verification stay outside the lock). Each
 * check runs with the staged revision as cwd and an evidence directory bound
 * through WORKDIR_EVIDENCE_DIR; stdout/stderr are captured as evidence. Exit
 * 0 is a pass — anything else (nonzero exit, spawn failure, timeout signal)
 * is recorded evidence of a failure, never a crash.
 */
export function runDeclaredChecks(checks: DeclaredCheck[], stagingAbs: string): CheckOutcome[] {
  const outcomes: CheckOutcome[] = [];
  for (const check of checks) {
    const evidenceDir = join(stagingAbs, ...`${VERIFICATION_EVIDENCE_DIR}/${check.id}`.split('/'));
    mkdirSync(evidenceDir, { recursive: true });
    let stdout: Buffer = Buffer.alloc(0);
    let stderr: Buffer = Buffer.alloc(0);
    let status: number | null = null;
    let signal: string | undefined;
    try {
      const run = spawnSync(check.argv[0], check.argv.slice(1), {
        cwd: stagingAbs,
        env: {
          ...process.env,
          ...(check.env ?? {}),
          WORKDIR_CHECK_ID: check.id,
          WORKDIR_EVIDENCE_DIR: evidenceDir,
          WORKDIR_REVISION_DIR: stagingAbs,
        },
        encoding: 'buffer',
        timeout: CHECK_TIMEOUT_MS,
        windowsHide: true,
      });
      stdout = run.stdout ?? Buffer.alloc(0);
      stderr = run.stderr ?? Buffer.alloc(0);
      // Missing binaries and spawn failures arrive as non-exit results on
      // some runtimes (status undefined rather than a number) — normalize to
      // the settled record shape (exit code null) so the failure is recorded
      // as evidence instead of crashing the publication.
      status = typeof run.status === 'number' ? run.status : null;
      signal = typeof run.signal === 'string' ? run.signal : undefined;
      if (run.error) {
        stderr = Buffer.concat([stderr, Buffer.from(`\nspawn error: ${run.error.message}\n`)]);
      }
    } catch (e) {
      stderr = Buffer.concat([stderr, Buffer.from(`\nspawn error: ${(e as Error).message}\n`)]);
    }
    writeFileSync(join(evidenceDir, 'stdout.txt'), stdout);
    writeFileSync(join(evidenceDir, 'stderr.txt'), stderr);
    const outcome: 'pass' | 'fail' = status === 0 && signal === undefined ? 'pass' : 'fail';
    outcomes.push({
      check,
      outcome,
      exit_code: status,
      ...(signal !== undefined ? { signal } : {}),
      evidence: walkFiles(evidenceDir).map((f) =>
        descriptorOfAbs(`${VERIFICATION_EVIDENCE_DIR}/${check.id}/${f.rel}`, f.abs)),
    });
  }
  return outcomes;
}

// ---------------------------------------------------------------------------
// Immutable per-check records (spec §3) and their doctor findings (spec §5)
// ---------------------------------------------------------------------------

/**
 * The immutable per-check record bytes (spec §3): RFC 8785 canonical JSON
 * binding the revision id, the producer manifest hash, the outcome, the
 * verifier method and every evidence hash. Records are excluded from
 * revision identity; the root registration binds each record by
 * path/length/SHA-256 instead.
 */
export function verificationRecordBytes(o: CheckOutcome, revision: string, manifestSha256: string): Buffer {
  const env = o.check.env;
  const record: VerificationRecord = {
    version: 1,
    check: o.check.id,
    revision,
    manifest_sha256: manifestSha256,
    outcome: o.outcome,
    verifier: {
      kind: 'command',
      argv: [...o.check.argv],
      ...(env !== undefined && Object.keys(env).length > 0 ? { env } : {}),
      exit_code: o.exit_code,
      ...(o.signal !== undefined ? { signal: o.signal } : {}),
    },
    evidence: o.evidence,
  };
  return Buffer.from(jcsStringify(record), 'utf8');
}

/** Parsed on-disk record, or undefined when missing or invalid — callers
 *  report the integrity finding separately and never trust invalid bytes. */
export function readVerificationRecord(abs: string): VerificationRecord | undefined {
  if (!existsSync(abs)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(abs, 'utf8'));
  } catch {
    return undefined;
  }
  const res = VerificationRecordSchema.safeParse(raw);
  return res.success ? res.data : undefined;
}

/**
 * Root-scope verification findings for one registered revision (ticket 06,
 * spec §5): required checks without records are unknown; failed outcomes are
 * blockers; registered records and their evidence are integrity-checked by
 * path/length/SHA-256; bytes outside the settled checks/evidence layout are
 * unexpected. `intactContracts` carries only contract files whose bytes
 * matched the manifest descriptors — tampered contract bytes are already
 * publication-integrity findings. Read-only: no check is re-run, nothing is
 * repaired, so later working-source/tool/environment changes never
 * retroactively invalidate intact historical evidence.
 */
export function verificationFindingsV4(
  axisId: string,
  resultName: string,
  rev: ResultRevision,
  workdirDir: string,
  intactContracts: Array<{ name: string; bytes: Buffer }>,
): DoctorFinding[] {
  const base = {
    severity: 'blocker' as const,
    scope: 'root' as const,
    target: `${axisId}/${resultName}`,
    subject: `${axisId}/${resultName}@${rev.revision}`,
  };
  const findings: DoctorFinding[] = [];
  const revAbs = join(workdirDir, ...rev.path.split('/'));
  const rel = (p: string): string => `${rev.path}/${p}`;

  const required = new Map<string, DeclaredCheck>();
  for (const c of intactContracts) {
    // Lenient parse: doctor reports findings, it never refuses on content.
    for (const check of parseDeclaringContract(c.bytes, c.name, 'opaque')) required.set(check.id, check);
  }
  const bindings = rev.verification ?? [];
  const bound = new Map(bindings.map((b) => [b.check, b]));
  const evidencePathsByCheck = new Map<string, Set<string>>();

  for (const b of bindings) {
    const recordAbs = join(revAbs, ...b.path.split('/'));
    const actual = fileMismatch(recordAbs, b);
    const record = readVerificationRecord(recordAbs);
    // Binding consistency first: a record that parses and validates but binds
    // another revision, producer manifest or check is transplanted — reported
    // with both bindings even when the bytes merely hash-differ, and never
    // repaired.
    if (record !== undefined
      && (record.check !== b.check || record.revision !== rev.revision
        || record.manifest_sha256 !== rev.manifest_sha256)) {
      findings.push({
        ...base,
        code: 'VERIFICATION_RECORD_CHANGED_BYTES',
        path: rel(b.path),
        expected: `a v1 record binding check '${b.check}' of revision ${rev.revision}`
          + ` (manifest sha256:${rev.manifest_sha256})`,
        actual: `a record binding check '${record.check}' of revision ${record.revision}`
          + ` (manifest sha256:${record.manifest_sha256})`,
        reason: 'the verification record was edited or transplanted after registration',
        required_action: `restore ${rel(b.path)} — doctor never repairs`,
      });
      continue;
    }
    if (actual !== null) {
      findings.push({
        ...base,
        code: actual === 'missing' ? 'VERIFICATION_RECORD_MISSING_BYTES' : 'VERIFICATION_RECORD_CHANGED_BYTES',
        path: rel(b.path),
        expected: `sha256:${b.sha256} length ${b.length}`,
        actual,
        reason: actual === 'missing'
          ? 'a registered verification record is missing from disk'
          : 'a registered verification record changed after registration',
        required_action: `restore ${rel(b.path)} — doctor never repairs`,
      });
      continue;
    }
    if (record === undefined) {
      findings.push({
        ...base,
        code: 'VERIFICATION_RECORD_CHANGED_BYTES',
        path: rel(b.path),
        expected: `a v1 record binding check '${b.check}' of revision ${rev.revision}`
          + ` (manifest sha256:${rev.manifest_sha256})`,
        actual: 'unparseable or not a v1 verification record',
        reason: 'the verification record was edited or transplanted after registration',
        required_action: `restore ${rel(b.path)} — doctor never repairs`,
      });
      continue;
    }
    if (record.outcome === 'fail') {
      const how = record.verifier.exit_code !== null && record.verifier.exit_code !== undefined
        ? `exit code ${record.verifier.exit_code}`
        : `signal ${record.verifier.signal ?? 'unknown'}`;
      findings.push({
        ...base,
        code: 'VERIFICATION_FAILED',
        path: rel(b.path),
        expected: `required check '${record.check}' to pass`,
        actual: `required check '${record.check}' failed (${how})`,
        reason: 'a contract-required check failed against the staged publication bytes',
        required_action: `re-produce the revision so '${record.check}' passes — the failed record stays registered as evidence`,
      });
    }
    const boundPaths = new Set<string>();
    for (const ev of record.evidence) {
      boundPaths.add(ev.path);
      const evActual = fileMismatch(join(revAbs, ...ev.path.split('/')), ev);
      if (evActual !== null) {
        findings.push({
          ...base,
          code: evActual === 'missing' ? 'VERIFICATION_EVIDENCE_MISSING_BYTES' : 'VERIFICATION_EVIDENCE_CHANGED_BYTES',
          path: rel(ev.path),
          expected: `sha256:${ev.sha256} length ${ev.length}`,
          actual: evActual,
          reason: evActual === 'missing'
            ? 'bound verification evidence is missing'
            : 'bound verification evidence changed after registration',
          required_action: `restore ${rel(ev.path)} — doctor never repairs`,
        });
      }
    }
    evidencePathsByCheck.set(record.check, boundPaths);
  }

  // Unexpected bytes under verification/ — everything outside the settled
  // checks/evidence layout, or not bound by its record, is a finding.
  for (const f of walkFiles(join(revAbs, VERIFICATION_DIR))) {
    const relPath = `${VERIFICATION_DIR}/${f.rel}`;
    if (f.rel.startsWith('checks/')) {
      const check = f.rel.slice('checks/'.length).replace(/\.json$/, '');
      const binding = bound.get(check);
      if (binding === undefined || binding.path !== relPath) {
        findings.push({
          ...base,
          code: 'VERIFICATION_RECORD_UNEXPECTED',
          path: rel(relPath),
          actual: 'unbound verification record file',
          reason: 'the verification layout contains a record the root registration does not bind',
          required_action: `inspect and remove or restore ${rel(relPath)} — doctor never repairs`,
        });
      }
      continue;
    }
    if (f.rel.startsWith('evidence/')) {
      const rest = f.rel.slice('evidence/'.length);
      const slash = rest.indexOf('/');
      const check = slash === -1 ? rest : rest.slice(0, slash);
      const binding = bound.get(check);
      const boundPaths = evidencePathsByCheck.get(check);
      // A bound check whose record could not be validated is already
      // reported at the record level; its evidence files add no signal.
      if (binding !== undefined && boundPaths === undefined) continue;
      if (boundPaths === undefined || !boundPaths.has(relPath)) {
        findings.push({
          ...base,
          code: 'VERIFICATION_EVIDENCE_UNEXPECTED',
          path: rel(relPath),
          actual: 'unbound evidence file',
          reason: 'an evidence directory holds a file no registered record binds',
          required_action: `inspect and remove or restore ${rel(relPath)} — doctor never repairs`,
        });
      }
      continue;
    }
    findings.push({
      ...base,
      code: 'VERIFICATION_RECORD_UNEXPECTED',
      path: rel(relPath),
      actual: 'unexpected verification file',
      reason: 'the verification directory contains bytes outside the settled checks/evidence layout',
      required_action: `inspect and remove or restore ${rel(relPath)} — doctor never repairs`,
    });
  }

  // Required checks without a bound record: the outcome is unknown — never
  // presented as healthy (spec §5, user story 28).
  for (const [id] of required) {
    if (!bound.has(id)) {
      findings.push({
        ...base,
        code: 'VERIFICATION_RECORD_MISSING',
        expected: `a verification record for required check '${id}'`,
        actual: 'none — the check has no registered evidence, so its outcome is unknown',
        reason: `contract-required check '${id}' has no verification record; missing evidence is unknown, never healthy`,
        required_action: `re-run the publication so '${id}' executes against the staged bytes, or restore the`
          + ' registered record — doctor never repairs',
      });
    }
  }
  // Bound records for checks no intact contract declares.
  for (const b of bindings) {
    if (!required.has(b.check)) {
      findings.push({
        ...base,
        code: 'VERIFICATION_RECORD_UNEXPECTED',
        path: rel(b.path),
        expected: `check '${b.check}' to be declared by an intact contract file`,
        actual: 'no intact contract declares this check',
        reason: 'a verification record is bound for a check that no contract requires',
        required_action: `inspect ${rel(b.path)} against the revision's contracts — doctor never repairs`,
      });
    }
  }
  return findings;
}
