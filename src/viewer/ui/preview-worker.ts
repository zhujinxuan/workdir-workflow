import Papa from "papaparse";
import { kmlGen, type F as KmlFeature } from "@tmcw/togeojson";
import { DOMParser, onErrorStopParsing } from "@xmldom/xmldom";
import type {
  DelimitedRequest, DelimitedSlice, KmlRequest, KmlSlice, PreviewWorkerReply, PreviewWorkerRequest,
} from "./preview-worker-client.ts";

const BYTE_LIMIT = 512 * 1024;
const ROW_LIMIT = 200;
const COLUMN_LIMIT = 50;
const KML_BYTE_LIMIT = 16 * 1024 * 1024;
const KML_FEATURE_LIMIT = 5000;
const KML_POSITION_LIMIT = 250_000;

async function readSlice({ url, size, delimiter }: DelimitedRequest): Promise<DelimitedSlice> {
  const rows: string[][] = [];
  let clippedColumns = false;
  if (size === 0) return { rows, clippedColumns, clippedRows: false };

  const response = await fetch(url, { headers: { Range: `bytes=0-${BYTE_LIMIT - 1}` }, redirect: "error" });
  if (response.status !== 206) throw new Error("The file server did not return the requested delimited byte range.");
  const bytes = await response.arrayBuffer();
  const partial = bytes.byteLength < size;
  const text = new TextDecoder().decode(bytes, { stream: partial });
  let clippedRows = partial;

  Papa.parse<string[]>(text, {
    delimiter,
    skipEmptyLines: true,
    step({ data, errors, meta }, parser) {
      // A range can end in the middle of a logical (possibly multiline) record.
      if (partial && meta.cursor === text.length && (
        !/[\r\n]$/.test(text) || errors.some(({ code }) => code === "MissingQuotes")
      )) return;
      if (rows.length === ROW_LIMIT) {
        clippedRows = true;
        parser.abort();
        return;
      }
      const error = errors[0];
      if (error) throw new Error(`Delimited preview: ${error.message}`);
      if (data.length > COLUMN_LIMIT) {
        clippedColumns = true;
        data.length = COLUMN_LIMIT;
      }
      rows.push(data);
    },
  });
  return { rows, clippedColumns, clippedRows };
}

function positionCount(geometry: NonNullable<KmlFeature["geometry"]>): number {
  switch (geometry.type) {
    case "Point": return 1;
    case "MultiPoint":
    case "LineString": return geometry.coordinates.length;
    case "MultiLineString":
    case "Polygon": return geometry.coordinates.reduce((count, line) => count + line.length, 0);
    case "MultiPolygon": {
      let count = 0;
      for (const polygon of geometry.coordinates) for (const ring of polygon) count += ring.length;
      return count;
    }
    case "GeometryCollection": return geometry.geometries.reduce((count, child) => count + positionCount(child), 0);
  }
}

async function readKml({ url, size }: KmlRequest): Promise<KmlSlice> {
  const tooLarge = "KML previews are limited to 16 MiB; open the full file in a desktop map application.";
  if (size > KML_BYTE_LIMIT) throw new Error(tooLarge);
  if (size === 0) throw new Error("The KML file is empty.");
  // Include one sentinel byte in the range in case the file grew after its descriptor was read.
  const response = await fetch(url, { headers: { Range: `bytes=0-${KML_BYTE_LIMIT}` }, redirect: "error" });
  if (response.status !== 206) throw new Error(`Cannot read the KML file (${response.status}).`);
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > KML_BYTE_LIMIT) throw new Error(tooLarge);
  const text = new TextDecoder().decode(bytes);
  // xmldom only resolves built-in XML entities and never fetches a DTD. Reject declarations entirely.
  const xml = new DOMParser({ onError: onErrorStopParsing }).parseFromString(text, "application/xml");
  if (xml.doctype !== null) throw new Error("KML previews do not allow document type declarations.");
  if (xml.documentElement?.localName !== "kml") throw new Error("The file is not a valid KML document.");

  const features: KmlFeature[] = [];
  let remaining = KML_POSITION_LIMIT;
  let truncated = false;
  for (const feature of kmlGen(xml, { skipNullGeometry: true })) {
    if (feature.geometry === null) continue;
    remaining -= positionCount(feature.geometry);
    if (features.length === KML_FEATURE_LIMIT || remaining < 0) {
      truncated = true;
      break;
    }
    // No KML descriptions, icon URLs, or remote overlays enter the map renderer.
    feature.properties = null;
    features.push(feature);
  }
  return { featureCollection: { type: "FeatureCollection", features }, truncated };
}

async function respond(request: PreviewWorkerRequest) {
  let reply: PreviewWorkerReply;
  try {
    reply = request.kind === "delimited"
      ? { ok: true, kind: "delimited", slice: await readSlice(request) }
      : { ok: true, kind: "kml", slice: await readKml(request) };
  } catch (error) {
    reply = { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  globalThis.postMessage(reply);
}

globalThis.addEventListener("message", (event: MessageEvent<PreviewWorkerRequest>) => {
  void respond(event.data);
});
