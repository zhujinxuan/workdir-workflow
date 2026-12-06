import { Buffer } from "node:buffer";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { parquetMetadata, parquetRead, type AsyncBuffer, type Compressors, type SchemaElement } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { isCollection, parseDocument, type Scalar } from "yaml";
import { ViewerParquetSchema, type ViewerJsonValue, type ViewerParquet, type ViewerParquetMetadataEntry } from "../schemas/viewer.ts";
import { readArrowSchema } from "./arrow-ipc.ts";
import { postPreviewResult } from "./preview-worker-result.ts";

const ROW_LIMIT = 100;
const FOOTER_LIMIT = 8 * 1024 * 1024;
const DATA_READ_LIMIT = 32 * 1024 * 1024;
const DECOMPRESS_LIMIT = 64 * 1024 * 1024;
const FORMAT_INPUT_LIMIT = 64 * 1024;
const FORMAT_OUTPUT_LIMIT = 1024 * 1024;
const ROW_TEXT_LIMIT = 8 * 1024 * 1024;
const PARQUET_MAGIC = 0x31524150; // PAR1 little-endian
const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

type ParquetField = ViewerParquet["schema"][number];
type JsonRow = Record<string, ViewerJsonValue>;

async function readExact(handle: FileHandle, start: number, end: number): Promise<ArrayBuffer> {
  const buffer = new ArrayBuffer(end - start);
  const bytes = new Uint8Array(buffer);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, start + offset);
    if (bytesRead === 0) throw new Error("Unexpected end of Parquet file");
    offset += bytesRead;
  }
  return buffer;
}

function readSchema(elements: SchemaElement[]): ParquetField[] {
  let next = 0;
  if (elements.length > 8192) throw new Error("Parquet schema exceeds preview limits");
  function read(depth: number): ParquetField {
    const element = elements[next++];
    if (depth > 48 || !element || typeof element.name !== "string") throw new Error("Invalid Parquet schema");
    const count = element.num_children ?? 0;
    if (!Number.isInteger(count) || count < 0 || count > elements.length - next) throw new Error("Invalid Parquet schema");
    const children: ParquetField[] = [];
    for (let n = 0; n < count; n++) children.push(read(depth + 1));
    return { name: element.name, type: element.type ?? null, children };
  }
  const root = read(0);
  if (next !== elements.length || root.type !== null) throw new Error("Invalid Parquet schema");
  return root.children;
}

// Layout validated JSON tokens, not JS values: do not round numeric lexemes or
// silently discard duplicate keys in provenance documents.
function prettyJson(value: string, limit: number): string | undefined {
  JSON.parse(value);
  const chunks: string[] = [];
  let depth = 0;
  let previous = "";
  for (const [token = ""] of value.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g)) {
    const closing = token === "}" || token === "]";
    const opening = token === "{" || token === "[";
    const afterOpen = previous === "{" || previous === "[";
    if (closing) depth--;
    const prefix = (afterOpen && !closing) || previous === "," || (closing && !afterOpen)
      ? `\n${"  ".repeat(depth)}`
      : previous === ":" ? " " : "";
    limit -= prefix.length + token.length;
    if (limit < 0) return undefined;
    chunks.push(prefix, token);
    if (opening && ++depth > 48) return undefined;
    previous = token;
  }
  return chunks.join("");
}

function prettyMetadata(value: string, limit: number): string | undefined {
  if (value.length > FORMAT_INPUT_LIMIT || limit <= 0) return undefined;
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return prettyJson(trimmed, limit);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // YAML also has flow mappings and sequences.
    }
  }
  try {
    const document = parseDocument(value, {
      intAsBigInt: true,
      prettyErrors: false,
      resolveKnownTags: false,
      customTags: (tags) => tags.map((tag) =>
        typeof tag !== "string" && !tag.collection &&
          (tag.tag === "tag:yaml.org,2002:float" || tag.tag === "tag:yaml.org,2002:int")
          ? { ...tag, stringify: (scalar: Scalar) => scalar.source ?? String(scalar.value) }
          : tag),
    });
    if (document.errors.length || document.warnings.length || !isCollection(document.contents)) return undefined;
    const formatted = document.toString({ collectionStyle: "block", lineWidth: 0 });
    return formatted.length <= limit && formatted.trimEnd() !== value.trimEnd() ? formatted : undefined;
  } catch {
    // Keep raw text for unsupported YAML constructs rather than partially formatting them.
    return undefined;
  }
}

function metadataFormatter(): (entry: ViewerParquetMetadataEntry) => ViewerParquetMetadataEntry {
  let remaining = FORMAT_OUTPUT_LIMIT;
  return (entry) => {
    if (entry.value === null) return entry;
    const formatted = prettyMetadata(entry.value, remaining);
    if (formatted === undefined) return entry;
    remaining -= formatted.length;
    return { ...entry, formatted };
  };
}

function boundedCompressors(): Compressors {
  let remaining = DECOMPRESS_LIMIT;
  const entries = Object.entries(compressors).map(([codec, decompress]): [string, NonNullable<Compressors["ZSTD"]>] => [
    codec, (input, length) => {
      if (!Number.isSafeInteger(length) || length < 0 || length > remaining) {
        throw new Error("Parquet decompression exceeds preview limits");
      }
      remaining -= length;
      return decompress(input, length);
    },
  ]);
  return Object.fromEntries(entries);
}

function timeText(ticks: bigint, digits: number): string {
  const ticksPerSecond = 10n ** BigInt(digits);
  const fraction = (ticks % ticksPerSecond + ticksPerSecond) % ticksPerSecond;
  const date = new Date(Number((ticks - fraction) / ticksPerSecond * 1000n));
  if (!Number.isFinite(date.getTime())) return `${ticks} ${digits === 3 ? "ms" : digits === 6 ? "us" : "ns"} since epoch`;
  // The logical schema determines whether this clock value is UTC or local.
  return `${date.toISOString().slice(0, -5)}.${fraction.toString().padStart(digits, "0")}`;
}

function dateText(days: number): string {
  const date = new Date(days * 86_400_000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, -14) : `${days} days since epoch`;
}

const PARSERS = {
  timestampFromMilliseconds: (ticks: bigint) => timeText(ticks, 3),
  timestampFromMicroseconds: (ticks: bigint) => timeText(ticks, 6),
  timestampFromNanoseconds: (ticks: bigint) => timeText(ticks, 9),
  dateFromDays: dateText,
  // JSON values can contain integers larger than JS can represent exactly.
  jsonFromBytes: (bytes: Uint8Array) => UTF8.decode(bytes),
};

function toJsonRows(rows: readonly (readonly unknown[])[], names: string[]): JsonRow[] {
  let nodeBudget = 250_000;
  let textBudget = ROW_TEXT_LIMIT;
  function text(length: number): void {
    textBudget -= length;
    if (textBudget < 0) throw new Error("Parquet row text exceeds preview limits");
  }
  function convert(value: unknown, depth: number): ViewerJsonValue {
    if (--nodeBudget < 0 || depth > 48) throw new Error("Parquet row structure exceeds preview limits");
    if (value === undefined || value === null) return null;
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
    if (typeof value === "bigint" || typeof value === "string") {
      const string = String(value);
      text(string.length);
      return string;
    }
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    if (value instanceof Uint8Array) {
      text(7 + Math.ceil(value.byteLength / 3) * 4);
      return `base64:${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64")}`;
    }
    if (Array.isArray(value)) {
      if (value.length > nodeBudget) throw new Error("Parquet row structure exceeds preview limits");
      return Array.from(value, (item: unknown) => convert(item, depth + 1));
    }
    if (value instanceof Map) {
      if (value.size * 2 > nodeBudget) throw new Error("Parquet row structure exceeds preview limits");
      return Array.from(value, ([key, item]: [unknown, unknown]) => [convert(key, depth + 1), convert(item, depth + 1)]);
    }
    if (typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
      return Object.fromEntries(Object.entries(value).map(([key, item]): [string, ViewerJsonValue] => {
        text(key.length);
        return [key, convert(item, depth + 1)];
      }));
    }
    throw new Error("Unsupported Parquet row value");
  }
  return rows.map((row) => Object.fromEntries(names.map((name, index): [string, ViewerJsonValue] => {
    text(name.length);
    return [name, convert(row[index], 0)];
  })));
}

async function readParquet(absolute: string): Promise<ViewerParquet> {
  const handle = await open(path.toNamespacedPath(absolute), "r");
  try {
    const stat = await handle.stat();
    const { size } = stat;
    if (!stat.isFile() || !Number.isSafeInteger(size) || size < 12) throw new Error("Invalid Parquet file");
    const [header, trailer] = await Promise.all([readExact(handle, 0, 4), readExact(handle, size - 8, size)]);
    const tail = new DataView(trailer);
    if (new DataView(header).getUint32(0, true) !== PARQUET_MAGIC || tail.getUint32(4, true) !== PARQUET_MAGIC) {
      throw new Error("Invalid Parquet signature");
    }
    const footerSize = tail.getUint32(0, true);
    const footerStart = size - footerSize - 8;
    if (footerSize === 0 || footerSize > FOOTER_LIMIT || footerStart < 4) throw new Error("Parquet footer exceeds preview limits");
    const metadata = parquetMetadata(await readExact(handle, footerStart, size), { geoparquet: false });
    if (metadata.metadata_length !== footerSize || typeof metadata.num_rows !== "bigint" || metadata.num_rows < 0n) {
      throw new Error("Invalid Parquet footer");
    }
    const schema = readSchema(metadata.schema);
    const format = metadataFormatter();
    const fileMetadata: ViewerParquetMetadataEntry[] = [];
    let arrowSchema: ViewerParquet["arrowSchema"] = null;
    for (const { key, value } of metadata.key_value_metadata ?? []) {
      if (key !== "ARROW:schema") {
        fileMetadata.push(format({ key, value: value ?? null }));
      } else {
        if (arrowSchema || value === undefined) throw new Error("Invalid ARROW:schema entry");
        const arrow = readArrowSchema(value);
        arrowSchema = { ...arrow, metadata: arrow.metadata.map(format) };
      }
    }

    let rows: JsonRow[] = [];
    const rowEnd = metadata.num_rows < BigInt(ROW_LIMIT) ? Number(metadata.num_rows) : ROW_LIMIT;
    if (rowEnd > 0) {
      const columns = schema.map(({ name }) => name);
      if (new Set(columns).size !== columns.length) throw new Error("Duplicate Parquet column names");
      let remaining = DATA_READ_LIMIT;
      const file: AsyncBuffer = {
        byteLength: size,
        async slice(start, end = footerStart) {
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 4 || end < start || end > footerStart) {
            throw new Error("Invalid Parquet data range");
          }
          const length = end - start;
          if (length > remaining) throw new Error("Parquet data reads exceed preview limits");
          remaining -= length;
          return readExact(handle, start, end);
        },
      };
      // Offset indexes enable page reads for the head when present. Without
      // them hyparquet may need entire chunks, still subject to the I/O budget.
      await parquetRead({
        file, metadata, columns, rowStart: 0, rowEnd, useOffsetIndex: true, rowFormat: "array",
        utf8: false, compressors: boundedCompressors(), parsers: PARSERS,
        onComplete: (result) => { rows = toJsonRows(result, columns); },
      });
      if (rows.length !== rowEnd) throw new Error("Parquet row count does not match footer");
    }
    return { rowCount: metadata.num_rows.toString(), schema, arrowSchema, fileMetadata, rows };
  } finally {
    await handle.close();
  }
}

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  void postPreviewResult(() => {
    const input = event.data;
    if (!input || typeof input !== "object" || !("absolute" in input) ||
      typeof input.absolute !== "string" || !path.isAbsolute(input.absolute)) {
      throw new Error("Expected an absolute Parquet path");
    }
    return readParquet(input.absolute);
  }, ViewerParquetSchema);
}, { once: true });
