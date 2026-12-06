import { Buffer } from "node:buffer";
import type { ViewerParquet } from "../schemas/viewer.ts";

type ArrowSchema = NonNullable<ViewerParquet["arrowSchema"]>;
type ArrowField = ArrowSchema["fields"][number];
type Table = { start: number; end: number; vtable: number; vtableEnd: number };

const MAX_DEPTH = 48;
const MAX_ENTRIES = 8192;
const MAX_STRING_BYTES = 8 * 1024 * 1024;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function invalid(): never {
  throw new Error("Invalid Arrow IPC schema");
}

// Positions are relative to the IPC metadata, not to its enclosing Parquet file.
class FlatBuffer {
  private entriesLeft = MAX_ENTRIES;
  private stringBytesLeft = MAX_STRING_BYTES;

  constructor(private readonly view: DataView) {}

  private check(offset: number, size: number): void {
    if (offset < 0 || offset + size > this.view.byteLength) invalid();
  }

  private target(offset: number): number {
    const distance = this.view.getUint32(offset, true);
    if (distance < 4) invalid();
    const target = offset + distance;
    this.check(target, 4);
    return target;
  }

  table(offset: number): Table {
    const start = this.target(offset);
    const distance = this.view.getInt32(start, true);
    if (distance === 0) invalid();
    // Vtables may be shared, so this signed offset can point either way.
    const vtable = start - distance;
    this.check(vtable, 4);
    const vtableSize = this.view.getUint16(vtable, true);
    const size = this.view.getUint16(vtable + 2, true);
    if (vtableSize < 4 || vtableSize % 2 !== 0 || size < 4) invalid();
    this.check(vtable, vtableSize);
    this.check(start, size);
    return { start, end: start + size, vtable, vtableEnd: vtable + vtableSize };
  }

  private field(table: Table, slot: number, size: number): number | undefined {
    const entry = table.vtable + 4 + slot * 2;
    if (entry >= table.vtableEnd) return undefined;
    const offset = this.view.getUint16(entry, true);
    if (offset === 0) return undefined;
    if (offset < 4 || table.start + offset + size > table.end) invalid();
    return table.start + offset;
  }

  nested(table: Table, slot: number): Table | undefined {
    const offset = this.field(table, slot, 4);
    return offset === undefined ? undefined : this.table(offset);
  }

  byte(table: Table, slot: number): number {
    const offset = this.field(table, slot, 1);
    return offset === undefined ? 0 : this.view.getUint8(offset);
  }

  short(table: Table, slot: number, fallback = 0): number {
    const offset = this.field(table, slot, 2);
    return offset === undefined ? fallback : this.view.getInt16(offset, true);
  }

  int(table: Table, slot: number, fallback = 0): number {
    const offset = this.field(table, slot, 4);
    return offset === undefined ? fallback : this.view.getInt32(offset, true);
  }

  string(table: Table, slot: number): string | undefined {
    const offset = this.field(table, slot, 4);
    if (offset === undefined) return undefined;
    const start = this.target(offset);
    const bytes = this.view.getUint32(start, true);
    this.check(start + 4, bytes + 1);
    if (this.view.getUint8(start + 4 + bytes) !== 0 || bytes > this.stringBytesLeft) invalid();
    this.stringBytesLeft -= bytes;
    return UTF8.decode(new Uint8Array(this.view.buffer, this.view.byteOffset + start + 4, bytes));
  }

  tables<T>(table: Table, slot: number, read: (element: Table) => T): T[] {
    const offset = this.field(table, slot, 4);
    if (offset === undefined) return [];
    const start = this.target(offset);
    const count = this.view.getUint32(start, true);
    this.check(start + 4, count * 4);
    // Also bound repeated references to the same tables/strings in malformed buffers.
    if (count > this.entriesLeft) invalid();
    this.entriesLeft -= count;
    const items: T[] = [];
    for (let i = 0; i < count; i++) items.push(read(this.table(start + 4 + i * 4)));
    return items;
  }
}

// Type union order and parameter defaults: apache/arrow format/Schema.fbs.
const TYPE_NAMES = [
  undefined, "null", "int", "float", "binary", "utf8", "bool", "decimal", "date", "time",
  "timestamp", "interval", "list", "struct", "union", "fixed_size_binary", "fixed_size_list",
  "map", "duration", "large_binary", "large_utf8", "large_list", "run_end_encoded",
  "binary_view", "utf8_view", "list_view", "large_list_view",
];
const TIME_UNITS = ["s", "ms", "us", "ns"];

function label(values: readonly string[], index: number): string {
  return values[index] ?? `unknown(${index})`;
}

function integerType(buffer: FlatBuffer, table: Table): string {
  return `${buffer.byte(table, 1) ? "int" : "uint"}${buffer.int(table, 0)}`;
}

function fieldType(buffer: FlatBuffer, field: Table): string {
  const tag = buffer.byte(field, 2);
  const type = buffer.nested(field, 3);
  if (tag === 0 || !type) invalid();
  switch (tag) {
    case 2: return integerType(buffer, type);
    case 3: return label(["float16", "float32", "float64"], buffer.short(type, 0));
    case 7: return `decimal${buffer.int(type, 2, 128)}(${buffer.int(type, 0)}, ${buffer.int(type, 1)})`;
    case 8: return label(["date32[day]", "date64[ms]"], buffer.short(type, 0, 1));
    case 9: return `time${buffer.int(type, 1, 32)}[${label(TIME_UNITS, buffer.short(type, 0, 1))}]`;
    case 10: {
      const unit = label(TIME_UNITS, buffer.short(type, 0));
      const zone = buffer.string(type, 1);
      return zone ? `timestamp[${unit}, tz=${zone}]` : `timestamp[${unit}]`;
    }
    case 11: return `interval[${label(["year_month", "day_time", "month_day_nano"], buffer.short(type, 0))}]`;
    case 14: return `union[${label(["sparse", "dense"], buffer.short(type, 0))}]`;
    case 15: return `fixed_size_binary[${buffer.int(type, 0)}]`;
    case 16: return `fixed_size_list[${buffer.int(type, 0)}]`;
    case 18: return `duration[${label(TIME_UNITS, buffer.short(type, 0, 1))}]`;
    default: return TYPE_NAMES[tag] ?? `unknown(${tag})`;
  }
}

function readField(buffer: FlatBuffer, field: Table, depth: number): ArrowField {
  if (depth > MAX_DEPTH) invalid();
  let type = fieldType(buffer, field);
  const dictionary = buffer.nested(field, 4);
  if (dictionary) {
    const index = buffer.nested(dictionary, 1);
    const ordered = buffer.byte(dictionary, 2) ? ", ordered" : "";
    type = `dictionary<${index ? integerType(buffer, index) : "int32"}, ${type}${ordered}>`;
  }
  return {
    name: buffer.string(field, 0) ?? "",
    type,
    nullable: buffer.byte(field, 1) !== 0,
    children: buffer.tables(field, 5, (child) => readField(buffer, child, depth + 1)),
  };
}

export function readArrowSchema(encoded: string): ArrowSchema {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1 ||
    (encoded.endsWith("=") && encoded.length % 4 !== 0)) invalid();
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length < 4) invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const first = view.getUint32(0, true);
  // Modern and legacy IPC framing; also accept a bare FlatBuffer Message.
  const start = first === 0xffffffff ? 8 : first === bytes.length - 4 ? 4 : 0;
  if (start > 0 && (bytes.length <= start || view.getUint32(start - 4, true) !== bytes.length - start)) invalid();
  const buffer = new FlatBuffer(new DataView(view.buffer, view.byteOffset + start, view.byteLength - start));
  const message = buffer.table(0);
  if (buffer.byte(message, 1) !== 1) invalid(); // MessageHeader.Schema in Message.fbs
  const schema = buffer.nested(message, 2);
  if (!schema) invalid();
  return {
    encoded,
    fields: buffer.tables(schema, 1, (field) => readField(buffer, field, 0)),
    metadata: buffer.tables(schema, 2, (entry) => {
      const key = buffer.string(entry, 0);
      if (key === undefined) invalid();
      return { key, value: buffer.string(entry, 1) ?? null };
    }),
  };
}
