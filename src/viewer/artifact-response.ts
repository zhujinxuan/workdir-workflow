import { posix } from "node:path";
import type { ViewerArtifact } from "../schemas/viewer.ts";

type PreviewFormat = Pick<ViewerArtifact, "format" | "mimeType"> & { tier: 1 | 2; limit?: number };

const SVG_MIME = "image/svg+xml";
const HTML: PreviewFormat = { tier: 1, format: "html", mimeType: "text/html; charset=utf-8", limit: 15 * 1024 ** 2 };
const TEXT_RESPONSE_LIMIT = 512 * 1024;
const TEXT: PreviewFormat = { tier: 1, format: "text", mimeType: "text/plain; charset=utf-8" };
const JPEG: PreviewFormat = { tier: 1, format: "image", mimeType: "image/jpeg" };
const TIFF: PreviewFormat = { tier: 1, format: "image", mimeType: "image/tiff" };
const FORMATS: Partial<Record<string, PreviewFormat>> = {
  ".html": HTML,
  ".htm": HTML,
  ".pdf": { tier: 1, format: "pdf", mimeType: "application/pdf", limit: 30 * 1024 ** 2 },
  ".png": { tier: 1, format: "image", mimeType: "image/png" },
  ".jpg": JPEG,
  ".jpeg": JPEG,
  ".gif": { tier: 1, format: "image", mimeType: "image/gif" },
  ".webp": { tier: 1, format: "image", mimeType: "image/webp" },
  ".svg": { tier: 1, format: "image", mimeType: SVG_MIME },
  ".bmp": { tier: 1, format: "image", mimeType: "image/bmp" },
  ".tif": TIFF,
  ".tiff": TIFF,
  ".txt": TEXT,
  ".md": TEXT,
  ".log": TEXT,
  ".yaml": TEXT,
  ".yml": TEXT,
  ".json": TEXT,
  ".toml": TEXT,
  ".ini": TEXT,
  ".xml": TEXT,
  ".csv": { tier: 2, format: "csv", mimeType: "text/csv; charset=utf-8" },
  ".tsv": { tier: 2, format: "tsv", mimeType: "text/tab-separated-values; charset=utf-8" },
  ".parquet": { tier: 2, format: "parquet", mimeType: "application/vnd.apache.parquet" },
  ".gpkg": { tier: 2, format: "gpkg", mimeType: "application/geopackage+sqlite3" },
  ".kml": { tier: 2, format: "kml", mimeType: "application/vnd.google-earth.kml+xml" },
};

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

const OFFLINE_CSP = "default-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; "
  + "frame-ancestors 'self'; style-src 'unsafe-inline'; font-src data:; media-src data: blob:; img-src data: blob:";

export function describeArtifact(path: string, size: number, sha256?: string): ViewerArtifact {
  const file = sha256 === undefined ? { path, size } : {
    path, size, sha256: sha256.startsWith("sha256:") ? sha256 : `sha256:${sha256}`,
  };
  // Source blobs may have extensionless physical paths. Classify using only the logical name.
  const preview = FORMATS[posix.extname(path).toLowerCase()];
  if (preview === undefined) {
    return {
      ...file,
      tier: 3,
      format: "metadata",
      mimeType: "application/octet-stream",
      refusal: { code: "METADATA_ONLY", message: "Viewer does not preview this format." },
    };
  }
  const { tier, format, mimeType, limit } = preview;
  if (limit !== undefined && size > limit) {
    return {
      ...file, tier: 3, format, mimeType,
      refusal: { code: "SIZE_LIMIT", message: `The ${format.toUpperCase()} preview is limited to ${limit} bytes.`, limit },
    };
  }
  return { ...file, tier, format, mimeType };
}

// End is exclusive for file slices. Values beyond EOF (including huge decimal
// numbers) are either clamped or rejected before they can become byte offsets.
function parseByteRange(value: string, size: number, maxLength: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || size === 0) return undefined;
  const [, first = "", last = ""] = match;
  if (first === "") {
    const length = Math.min(Number(last), maxLength);
    return length > 0 ? { start: size - length, end: size } : undefined;
  }
  const start = Number(first);
  const lastByte = last === "" ? size - 1 : Number(last);
  if (start >= size || lastByte < start) return undefined;
  return { start, end: start + Math.min(lastByte - start + 1, size - start, maxLength) };
}

export async function serveArtifact(
  request: Request, absolute: string, artifact: ViewerArtifact, packageImageSource?: string,
): Promise<Response> {
  const head = request.method === "HEAD";
  if (artifact.refusal) {
    const status = artifact.refusal.code === "SIZE_LIMIT" ? 413 : 415;
    const headers = { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" };
    return head ? new Response(null, { status, headers }) : Response.json(artifact, { status, headers });
  }

  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Content-Type", artifact.mimeType);
  headers.set("Accept-Ranges", "bytes");
  if (artifact.format === "html" || artifact.mimeType === SVG_MIME || artifact.format === "kml") {
    // Header sandbox also takes effect when a visitor opens the raw URL directly.
    // HTML reports may run embedded scripts; only the sealed copy can supply network images.
    const sandbox = artifact.format === "html" ? "sandbox allow-scripts; script-src 'unsafe-inline'; " : "sandbox; ";
    const imageSource = artifact.format === "html" && packageImageSource !== undefined ? ` ${packageImageSource}` : "";
    headers.set("Content-Security-Policy", `${sandbox}${OFFLINE_CSP}${imageSource};`);
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-DNS-Prefetch-Control", "off");
  }

  const file = Bun.file(absolute);
  let offset = 0;
  if (artifact.format === "text" && artifact.size >= 3) {
    const prefix = new Uint8Array(await file.slice(0, 3).arrayBuffer());
    if (prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf) offset = 3;
  }
  // The descriptor size is on-disk bytes; HTTP lengths and Range coordinates
  // describe the served representation, excluding any initial text BOM.
  const size = artifact.size - offset;
  const maxLength = artifact.format === "text" ? Math.min(size, TEXT_RESPONSE_LIMIT) : size;
  // RFC 9110 defines Range for GET, not HEAD.
  const requestedRange = request.method === "GET" ? request.headers.get("Range") : null;
  // Oversized text defaults to a preview prefix rather than a refusal. Explicit
  // text ranges also return at most 512 KiB, reporting the actual span in 206.
  const range = requestedRange === null
    ? (!head && size > maxLength ? { start: 0, end: maxLength } : undefined)
    : parseByteRange(requestedRange, size, maxLength);
  if (range) {
    headers.set("Content-Range", `bytes ${range.start}-${range.end - 1}/${size}`);
    headers.set("Content-Length", String(range.end - range.start));
    return new Response(file.slice(offset + range.start, offset + range.end), { status: 206, headers });
  }
  if (requestedRange !== null) {
    headers.set("Content-Range", `bytes */${size}`);
    headers.set("Content-Length", "0");
    return new Response(null, { status: 416, headers });
  }

  headers.set("Content-Length", String(size));
  const body = head || size === 0 ? null : offset === 0 ? file : file.slice(offset, artifact.size);
  return new Response(body, { headers });
}
