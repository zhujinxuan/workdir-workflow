/**
 * RFC 8785 JSON canonicalization (JCS) and canonical revision identity
 * helpers (spec §3 — publication identity and storage).
 *
 * The manifest preimage is the RFC 8785 UTF-8 canonical JSON of the manifest
 * value: object members sorted by UTF-16 code-unit key order, no insignificant
 * whitespace, ECMAScript string and number serialization. The revision hash is
 * the SHA-256 of that preimage; the canonical revision id is
 * `r{index}:sha256:{64-lowercase-hex}` and only directory tokens replace
 * colons with hyphens (spec §2).
 */

import { createHash } from 'node:crypto';

/** Lowercase hex SHA-256 of a string (UTF-8) or buffer. */
export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * RFC 8785 canonical JSON. `JSON.stringify` already produces the required
 * ECMAScript string and number serializations (short escapes, lowercase
 * `\u00xx` control characters, `Number::toString` formatting), so
 * canonicalization is recursive whitespace removal plus key sorting.
 * `undefined` and non-finite numbers are rejected: manifest builders must
 * omit absent fields, never pass them.
 */
export function jcsStringify(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('RFC 8785 cannot serialize a non-finite number');
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'object': {
      if (value === null) return 'null';
      if (Array.isArray(value)) return `[${value.map((v) => jcsStringify(v)).join(',')}]`;
      const record = value as Record<string, unknown>;
      // RFC 8785 orders members by their UTF-16 code units — the default
      // string sort. Identity must never depend on insertion order.
      const keys = Object.keys(record).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${jcsStringify(record[k])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`value cannot be canonical JSON: ${String(value)}`);
  }
}

const REVISION_PATTERN = /^r([1-9][0-9]*):sha256:([0-9a-f]{64})$/;

/** Parse a canonical revision id; null when malformed. */
export function parseRevisionId(revision: string): { index: number; hash: string } | null {
  const m = REVISION_PATTERN.exec(revision);
  return m ? { index: Number.parseInt(m[1], 10), hash: m[2] } : null;
}

/** Compose a canonical revision id from an index and a manifest hash. */
export function revisionId(index: number, manifestSha256: string): string {
  return `r${index}:sha256:${manifestSha256}`;
}

/** Index component of a canonical revision id (-1 when malformed). */
export function revisionIndex(revision: string): number {
  const parsed = parseRevisionId(revision);
  return parsed ? parsed.index : -1;
}

/** The one colon-safe directory token: `r1:sha256:abc` → `r1-sha256-abc`. */
export function revisionToken(revision: string): string {
  return revision.split(':').join('-');
}
