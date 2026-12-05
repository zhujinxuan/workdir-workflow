/**
 * RFC 8785 (JSON Canonicalization Scheme) deterministic serializer.
 */

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function compareUtf16CodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function serializeJcsString(str: string, pathLabel: string): string {
  if (hasLoneSurrogate(str)) {
    throw new Error(`JCS error at ${pathLabel}: lone UTF-16 surrogate is not valid JSON/I-JSON.`);
  }
  return JSON.stringify(str);
}

function serializeJcsValue(value: unknown, pathLabel: string, seen: Set<object>): string {
  if (value === null) {
    return "null";
  }

  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`JCS error at ${pathLabel}: non-finite number (${String(value)}) is disallowed.`);
    }
    if (Object.is(value, -0) || value === 0) {
      return "0";
    }
    return JSON.stringify(value);
  }

  if (typeof value === "string") {
    return serializeJcsString(value, pathLabel);
  }

  if (typeof value !== "object") {
    throw new Error(`JCS error at ${pathLabel}: unsupported type "${typeof value}".`);
  }

  if (seen.has(value)) {
    throw new Error(`JCS error at ${pathLabel}: cyclic object reference.`);
  }

  if (Array.isArray(value)) {
    seen.add(value);
    try {
      const parts: string[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const elem: unknown = value[i];
        if (elem === undefined) {
          throw new Error(`JCS error at ${pathLabel}[${i}]: undefined array element is disallowed.`);
        }
        parts.push(serializeJcsValue(elem, `${pathLabel}[${i}]`, seen));
      }
      return `[${parts.join(",")}]`;
    } finally {
      seen.delete(value);
    }
  }

  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    const ctorName =
      typeof value.constructor === "function" && value.constructor.name
        ? value.constructor.name
        : "Object";
    throw new Error(
      `JCS error at ${pathLabel}: non-plain object (${ctorName}) is disallowed in canonical JSON.`,
    );
  }

  seen.add(value);
  try {
    const entries = Object.entries(value);
    entries.sort(([keyA], [keyB]) => compareUtf16CodeUnits(keyA, keyB));

    const parts: string[] = [];
    for (const [key, propVal] of entries) {
      if (propVal === undefined) {
        throw new Error(
          `JCS error at ${pathLabel}.${key}: undefined property value is disallowed.`,
        );
      }
      const keyJson = serializeJcsString(key, `${pathLabel}.<key:${key}>`);
      const valJson = serializeJcsValue(propVal, `${pathLabel}.${key}`, seen);
      parts.push(`${keyJson}:${valJson}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

export function jcsStringify(value: unknown): string {
  if (value === undefined) {
    throw new Error("JCS error at <root>: undefined value is disallowed.");
  }
  return serializeJcsValue(value, "<root>", new Set<object>());
}
