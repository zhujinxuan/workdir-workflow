import { Database, constants } from "bun:sqlite";
import { Buffer } from "node:buffer";
import path from "node:path";
import { pathToFileURL } from "node:url";
import proj4, { type Converter } from "proj4";
import type { ViewerGeoPackage } from "../schemas/viewer.ts";

type Feature = ViewerGeoPackage["featureCollection"]["features"][number];
type Geometry = NonNullable<Feature["geometry"]>;
type Position = [number, number] | [number, number, number];
type Layer = ViewerGeoPackage["layers"][number] & { column: string };
type WkbFormat = { kind: number; littleEndian: boolean; z: boolean; m: boolean };

const FEATURE_LIMIT = 5_000;
const LAYER_LIMIT = 1_024;
const COLUMN_LIMIT = 256;
const NAME_BYTE_LIMIT = 1_024;
const BYTE_BUDGET = 16 * 1024 * 1024;
const WKB_ITEM_LIMIT = 250_000;
const WKB_DEPTH_LIMIT = 24;

function immutableUri(absolute: string): string {
  if (!path.isAbsolute(absolute) || absolute.includes("\0")) throw new Error("Expected an absolute GeoPackage path");
  // Windows' standard file URI path cannot open names beyond MAX_PATH.
  const filename = process.platform === "win32" && (absolute.length >= 260 || /^[\\/]{2}/.test(absolute))
    ? `file:${encodeURIComponent(path.toNamespacedPath(absolute))}`
    : pathToFileURL(absolute).href;
  return `${filename}?mode=ro&immutable=1`;
}

function identifier(name: string): string {
  if (name.length === 0 || name.includes("\0") || Buffer.byteLength(name) > NAME_BYTE_LIMIT) {
    throw new Error("Invalid or oversized GeoPackage identifier");
  }
  return `"${name.replaceAll('"', '""')}"`;
}

function ordinaryTable(db: Database, name: string): boolean {
  const table = db.query<{ name: string; type: string; ncol: number }, []>(
    `PRAGMA main.table_list(${identifier(name)})`,
  ).get();
  if (!table || table.name !== name) return false;
  if (table.type !== "table") throw new Error("GeoPackage preview requires ordinary SQLite tables");
  if (table.ncol > COLUMN_LIMIT) throw new Error("GeoPackage table is too wide to preview");
  return true;
}

function registeredLayers(db: Database): Layer[] {
  if (!ordinaryTable(db, "gpkg_contents") || !ordinaryTable(db, "gpkg_spatial_ref_sys")) {
    throw new Error("Missing GeoPackage catalog");
  }
  if (!ordinaryTable(db, "gpkg_geometry_columns")) {
    if (db.query("SELECT 1 FROM main.gpkg_contents WHERE data_type = 'features' LIMIT 1").get()) {
      throw new Error("Missing GeoPackage geometry catalog");
    }
    return [];
  }
  const rows = db.query<{ name: unknown; column: unknown; srsId: unknown }, [number]>(`
    SELECT CASE WHEN octet_length(g.table_name) <= ${NAME_BYTE_LIMIT} THEN g.table_name END AS name,
           CASE WHEN octet_length(g.column_name) <= ${NAME_BYTE_LIMIT} THEN g.column_name END AS "column",
           g.srs_id AS srsId
    FROM main.gpkg_contents c JOIN main.gpkg_geometry_columns g ON c.table_name COLLATE BINARY = g.table_name
    WHERE c.data_type = 'features'
    ORDER BY c.table_name COLLATE BINARY
    LIMIT ?
  `).all(LAYER_LIMIT + 1);
  if (rows.length > LAYER_LIMIT) throw new Error("GeoPackage has too many layers to preview");

  const names = new Set<string>();
  return rows.map(({ name, column, srsId }) => {
    if (typeof name !== "string" || typeof column !== "string" || typeof srsId !== "number"
      || !Number.isInteger(srsId) || srsId < -0x80000000 || srsId > 0x7fffffff || names.has(name)) {
      throw new Error("Invalid GeoPackage layer catalog");
    }
    names.add(name);
    return { name, column, srsId };
  });
}

function gaussKruger(code: number): string | undefined {
  let meridian: number;
  let easting = 500_000;
  if (code >= 4502 && code <= 4512) {
    // Six-degree central-meridian CRSs (without a zone prefix).
    meridian = 75 + 6 * (code - 4502);
  } else if (code >= 4513 && code <= 4533) {
    const zone = 25 + code - 4513;
    meridian = zone * 3;
    easting += zone * 1_000_000;
  } else if (code >= 4534 && code <= 4554) {
    meridian = 75 + 3 * (code - 4534);
  } else {
    return undefined;
  }
  return `+proj=tmerc +lat_0=0 +lon_0=${meridian} +k=1 +x_0=${easting} +y_0=0 +ellps=GRS80 +units=m +no_defs`;
}

function projection(db: Database, srsId: number): Converter | null {
  // A GeoPackage's local srs_id need not match the EPSG authority code.
  const row = db.query<{ authority: unknown; code: unknown }, [number]>(`
    SELECT upper(organization) = 'EPSG' AS authority, organization_coordsys_id AS code
    FROM main.gpkg_spatial_ref_sys WHERE srs_id = ?
  `).get(srsId);
  if (row?.authority !== 1 || typeof row.code !== "number" || !Number.isInteger(row.code)) {
    throw new Error(`Unsupported GeoPackage SRS ${srsId}`);
  }
  const code = row.code;
  if (code === 4326 || code === 4979) return null;
  const source = code === 4490 || code === 4258
    ? "+proj=longlat +ellps=GRS80 +no_defs"
    : code === 4269 ? "EPSG:4269" : gaussKruger(code);
  if (!source) throw new Error(`Unsupported GeoPackage CRS EPSG:${code}`);
  // WKB coordinates are x/y (easting/northing or lon/lat), not EPSG authority axis order.
  return proj4(source, "EPSG:4326");
}

class WkbReader {
  private readonly view: DataView;
  private offset: number;

  constructor(bytes: Uint8Array, srsId: number, private readonly project: Converter | null, private readonly budget: { items: number }) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 13 || bytes[0] !== 0x47 || bytes[1] !== 0x50 || bytes[2] !== 0) {
      throw new Error("Invalid GeoPackage geometry header");
    }
    const flags = this.view.getUint8(3);
    if (flags & 0xe0) throw new Error("Unsupported extended GeoPackage geometry");
    const envelopeBytes = [0, 32, 48, 48, 64][(flags >> 1) & 7];
    if (envelopeBytes === undefined || this.view.getInt32(4, (flags & 1) !== 0) !== srsId) {
      throw new Error("Invalid GeoPackage geometry envelope or SRS");
    }
    this.offset = 8 + envelopeBytes;
  }

  read(): Geometry | null {
    const geometry = this.geometry(0);
    if (this.offset !== this.view.byteLength) throw new Error("Unexpected trailing GeoPackage geometry bytes");
    return geometry;
  }

  private uint(little: boolean): number {
    const value = this.view.getUint32(this.offset, little);
    this.offset += 4;
    return value;
  }

  private double(little: boolean): number {
    const value = this.view.getFloat64(this.offset, little);
    this.offset += 8;
    return value;
  }

  private format(expected?: number): WkbFormat {
    const marker = this.view.getUint8(this.offset++);
    if (marker !== 0 && marker !== 1) throw new Error("Invalid WKB byte order");
    const littleEndian = marker === 1;
    const type = this.uint(littleEndian);
    const dimensions = Math.floor(type / 1_000);
    const kind = type % 1_000;
    if (dimensions > 3 || kind < 1 || kind > 7) throw new Error(`Unsupported WKB geometry type ${type}`);
    if (expected !== undefined && expected !== kind) throw new Error("Unexpected WKB multi-geometry member type");
    return { kind, littleEndian, z: (dimensions & 1) !== 0, m: (dimensions & 2) !== 0 };
  }

  private list<T>(format: WkbFormat, minimumBytes: number, next: () => T | null): T[] {
    const count = this.uint(format.littleEndian);
    if (count * minimumBytes > this.view.byteLength - this.offset) throw new Error("Invalid WKB element count");
    this.budget.items -= count;
    if (this.budget.items < 0) throw new Error("GeoPackage geometries are too complex to preview");
    const result: T[] = [];
    for (let index = 0; index < count; index++) {
      const value = next();
      if (value !== null) result.push(value);
    }
    return result;
  }

  private position(format: WkbFormat, point = false): Position | null {
    const little = format.littleEndian;
    const x = this.double(little);
    const y = this.double(little);
    const z = format.z ? this.double(little) : undefined;
    if (format.m) this.double(little); // GeoJSON does not carry linear measures.
    if (point && Number.isNaN(x) && Number.isNaN(y) && (z === undefined || Number.isNaN(z))) return null;
    if (!Number.isFinite(x) || !Number.isFinite(y) || (z !== undefined && !Number.isFinite(z))) {
      throw new Error("Non-finite WKB coordinate");
    }
    const xy: [number, number] = [x, y];
    const position = this.project ? this.project.forward(xy) : xy;
    if (!Number.isFinite(position[0]) || !Number.isFinite(position[1])
      || Math.abs(position[0]) > 180 || Math.abs(position[1]) > 90) {
      throw new Error("GeoPackage coordinate cannot be projected to WGS84");
    }
    return z === undefined ? position : [position[0], position[1], z];
  }

  private line(format: WkbFormat): Position[] {
    const stride = 16 + (format.z ? 8 : 0) + (format.m ? 8 : 0);
    return this.list(format, stride, () => this.position(format));
  }

  private polygon(format: WkbFormat): Position[][] {
    return this.list(format, 4, () => this.line(format));
  }

  private geometry(depth: number): Geometry | null {
    if (depth > WKB_DEPTH_LIMIT) throw new Error("GeoPackage geometry nesting exceeds the preview limit");
    const format = this.format();
    switch (format.kind) {
      case 1: {
        const coordinates = this.position(format, true);
        return coordinates === null ? null : { type: "Point", coordinates };
      }
      case 2: return { type: "LineString", coordinates: this.line(format) };
      case 3: return { type: "Polygon", coordinates: this.polygon(format) };
      case 4: return { type: "MultiPoint", coordinates: this.list(format, 21, () => this.position(this.format(1), true)) };
      case 5: return { type: "MultiLineString", coordinates: this.list(format, 9, () => this.line(this.format(2))) };
      case 6: return { type: "MultiPolygon", coordinates: this.list(format, 9, () => this.polygon(this.format(3))) };
      case 7: return { type: "GeometryCollection", geometries: this.list(format, 9, () => this.geometry(depth + 1)) };
      default: throw new Error("Unsupported WKB geometry");
    }
  }
}

function property(value: unknown): string | number | null {
  if (typeof value === "string" || value === null || (typeof value === "number" && Number.isFinite(value))) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
  throw new Error("Unsupported GeoPackage attribute value");
}

function readFeatures(db: Database, layer: Layer, result: ViewerGeoPackage): void {
  if (!ordinaryTable(db, layer.name)) throw new Error("Registered GeoPackage table does not exist");
  const table = identifier(layer.name);
  const columns = db.query<{ name: string; type: string; pk: number; hidden: number }, []>(
    `PRAGMA main.table_xinfo(${table})`,
  ).all();
  const keys = columns.filter((column) => column.pk !== 0);
  const key = keys[0];
  if (keys.length !== 1 || key?.type.toUpperCase() !== "INTEGER") throw new Error("GeoPackage feature table requires an integer primary key");
  // Bind only values. Table and column identifiers come from the registered table and its SQLite schema.
  const geometry = columns.find(({ name, hidden }) => name === layer.column && hidden === 0);
  if (!geometry) throw new Error("Registered GeoPackage geometry column does not exist");
  const project = projection(db, layer.srsId);
  const geometryRef = `f.${identifier(geometry.name)}`;
  const attributes = columns.filter(({ name, hidden }) => name !== geometry.name && hidden === 0)
    .map(({ name }, index) => ({ name, key: `p${index}`, ref: `f.${identifier(name)}` }));
  const from = `FROM main.${table} f ORDER BY f.${identifier(key.name)} LIMIT ?`;

  // octet_length on table columns reads the stored lengths without materializing large text/BLOBs.
  const byteLengths = [geometryRef, ...attributes.map(({ ref }) => ref)]
    .map((ref) => `coalesce(octet_length(${ref}), 0)`).join(" + ");
  const rowOverhead = attributes.reduce((bytes, { name }) => bytes + Buffer.byteLength(name) + 8, 128);
  let count = 0;
  let bytes = 0;
  for (const row of db.query<{ bytes: number }, [number]>(`SELECT ${byteLengths} AS bytes ${from}`).iterate(FEATURE_LIMIT + 1)) {
    if (count === FEATURE_LIMIT) {
      result.truncated = true;
      break;
    }
    bytes += row.bytes + rowOverhead;
    if (bytes > BYTE_BUDGET) throw new Error("GeoPackage feature slice exceeds the preview byte budget");
    count++;
  }
  if (count === 0) return;
  // Preserve integers beyond JSON's safe range as decimal strings; SQLite BLOB attributes become base64.
  const select = attributes.map(({ key: alias, ref }) => `CASE WHEN typeof(${ref}) = 'integer' AND ${ref} NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN CAST(${ref} AS TEXT) ELSE ${ref} END AS ${alias}`);
  const budget = { items: WKB_ITEM_LIMIT };
  for (const row of db.query<Record<string, unknown>, [number]>(
    `SELECT ${[`${geometryRef} AS geom`, ...select].join(", ")} ${from}`,
  ).iterate(count)) {
    const rawGeometry = row.geom;
    if (rawGeometry !== null && !(rawGeometry instanceof Uint8Array)) throw new Error("GeoPackage geometry is not a BLOB");
    const properties: Feature["properties"] = {};
    for (const attribute of attributes) {
      const value = property(row[attribute.key]);
      if (attribute.name === "__proto__") {
        Object.defineProperty(properties, attribute.name, { value, enumerable: true });
      } else {
        properties[attribute.name] = value;
      }
    }
    result.featureCollection.features.push({
      type: "Feature",
      geometry: rawGeometry === null ? null : new WkbReader(rawGeometry, layer.srsId, project, budget).read(),
      properties,
    });
  }
}

/** `absolute` is the confined physical path to a self-contained artifact snapshot. */
export function readGeoPackage(absolute: string, layer?: string): ViewerGeoPackage {
  // Immutable mode reads the checkpointed DB image, never a live WAL or its shared-memory index.
  const db = new Database(immutableUri(absolute), constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  try {
    db.run("PRAGMA temp_store=MEMORY");
    db.run("PRAGMA trusted_schema=OFF");
    const layers = registeredLayers(db);
    const chosen = layer === undefined ? layers[0] : layers.find(({ name }) => name === layer);
    if (layer !== undefined && !chosen) throw new Error("GeoPackage feature layer is not registered");
    const result: ViewerGeoPackage = {
      layers: layers.map(({ name, srsId }) => ({ name, srsId })),
      layer: chosen?.name ?? null,
      featureCollection: { type: "FeatureCollection", features: [] },
      truncated: false,
    };
    if (chosen) readFeatures(db, chosen, result);
    return result;
  } finally {
    db.close(true);
  }
}
