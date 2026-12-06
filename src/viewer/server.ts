import path from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { assertNotFrozenLegacy } from "../core/freeze.ts";
import {
  StarMapQuerySchema, StarMapSchema, TimelineSchema, ViewerErrorSchema,
  ViewerArtifactQuerySchema, ViewerArtifactSchema, ViewerGeoPackageQuerySchema, ViewerTiandituStatusSchema,
  ViewerHandoffRequestSchema, ViewerHandoffSchema,
} from "../schemas/viewer.ts";
import { projectRelativePath, resolveViewerPath, ViewerPathError } from "./paths.ts";
import { readProjectTimeline, readStarMap } from "./project-data.ts";
import { ArtifactUnavailable, resolveArtifact } from "./artifact-path.ts";
import { describeArtifact, serveArtifact } from "./artifact-response.ts";
import { PreviewWorkerError, runPreviewWorker } from "./preview-worker.ts";
import { createTianditu, TiandituTileQuerySchema, type FetchTianditu } from "./tianditu.ts";
import { previewWorkerBundle, serveViewerAsset } from "./bundle.ts";

export type ViewerLaunch =
  | { readonly kind: "open-explorer"; readonly path: string; readonly select: boolean }
  | { readonly kind: "open-file"; readonly path: string };

export interface ViewerOptions {
  readonly projectDir: string;
  readonly port?: number;
  readonly launcher?: (launch: ViewerLaunch) => void | Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchTianditu?: FetchTianditu;
}

// Default-app launch is an allowlist, not a filter a new executable association can bypass.
const DOCUMENT_EXTENSIONS = new Set([
  ".md", ".txt", ".log", ".csv", ".tsv", ".yaml", ".yml", ".json", ".toml", ".ini", ".xml",
  ".html", ".htm", ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".tif", ".tiff", ".bmp",
  ".parquet", ".gpkg", ".kml", ".kmz", ".geojson", ".shp", ".rsf", ".wtg", ".nc",
  ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".zip", ".7z", ".tar", ".gz", ".rar",
]);

const JSON_HEADERS = {
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

function errorResponse(status: number, code: string, message: string, allow?: string): Response {
  return Response.json(ViewerErrorSchema.parse({ error: { code, message } }), {
    status, headers: { ...JSON_HEADERS, ...(allow === undefined ? {} : { Allow: allow }) },
  });
}

async function launchWithOs(launch: ViewerLaunch): Promise<void> {
  const options = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
  if (process.platform === "win32") {
    const windows = process.env.SystemRoot ?? "C:\\Windows";
    if (launch.kind === "open-explorer") {
      const explorer = path.join(windows, "explorer.exe");
      const args = launch.select ? [explorer, "/select,", launch.path] : [explorer, launch.path];
      Bun.spawn(args, { ...options, cwd: windows }).unref();
      return;
    }
    // Code is fixed; the canonical filename is data, never interpolated into a shell command.
    const powershell = path.join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = Bun.spawn([
      powershell, "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; Start-Process -FilePath $env:WPKG_VIEWER_FILE",
    ], { ...options, cwd: windows, env: { ...process.env, WPKG_VIEWER_FILE: launch.path } });
    if (await child.exited !== 0) throw new Error("Default app launch failed");
    return;
  }
  const args = process.platform === "darwin"
    ? launch.kind === "open-explorer" ? ["open", "-R", launch.path] : ["open", launch.path]
    : ["xdg-open", launch.kind === "open-explorer" && launch.select ? path.dirname(launch.path) : launch.path];
  Bun.spawn(args, options).unref();
}

async function handleHandoff(
  request: Request,
  origin: string,
  projectDir: string,
  kind: ViewerLaunch["kind"],
  launcher: NonNullable<ViewerOptions["launcher"]>,
): Promise<Response> {
  if (request.method !== "POST") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use POST for an OS handoff", "POST");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (request.headers.get("Origin") !== origin || (fetchSite !== null && fetchSite !== "same-origin")) {
    return errorResponse(403, "ORIGIN_FORBIDDEN", "OS handoffs require the active Viewer origin");
  }
  if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return errorResponse(400, "INVALID_HANDOFF", "Expected an application/json body");
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, "INVALID_HANDOFF", "Expected a JSON object with a confined path");
  }
  const parsed = ViewerHandoffRequestSchema.safeParse(body);
  if (!parsed.success) return errorResponse(400, "INVALID_HANDOFF", "Expected a JSON object with a confined path");

  const { absolute, stat } = resolveViewerPath(projectDir, parsed.data.path);
  if (!(stat.isFile() || stat.isDirectory())) return errorResponse(403, "TARGET_FORBIDDEN", "Expected a regular file or directory");
  if (kind === "open-file") {
    const canonical = projectRelativePath(projectDir, absolute);
    const safeDocument = stat.isFile() && DOCUMENT_EXTENSIONS.has(path.extname(absolute).toLowerCase()) &&
      (process.platform === "win32" || (stat.mode & 0o111) === 0) &&
      !parsed.data.path.toLowerCase().split("/").includes("scripts") &&
      canonical !== undefined && !canonical.toLowerCase().split("/").includes("scripts");
    if (!safeDocument) return errorResponse(403, "TARGET_FORBIDDEN", "This file cannot be opened in a default app; reveal it in Explorer instead");
  }
  try {
    await launcher(kind === "open-explorer"
      ? { kind, path: absolute, select: stat.isFile() }
      : { kind, path: absolute });
  } catch {
    return errorResponse(500, "LAUNCH_FAILED", "The OS handoff could not be started");
  }
  return Response.json(ViewerHandoffSchema.parse({ launched: true }), { headers: JSON_HEADERS });
}

function uniqueQuery(params: URLSearchParams): Record<string, string> | undefined {
  const query = Object.fromEntries(params);
  return Object.keys(query).length === params.size ? query : undefined;
}

async function handleArtifact(request: Request, url: URL, root: string, env: NodeJS.ProcessEnv): Promise<Response> {
  const raw = url.pathname === "/api/artifact/raw";
  const gpkg = url.pathname === "/api/artifact/gpkg";
  const parquet = url.pathname === "/api/artifact/parquet";
  if (request.method !== "GET" && !(raw && request.method === "HEAD")) {
    return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET to read an artifact", raw ? "GET, HEAD" : "GET");
  }
  const query = (gpkg ? ViewerGeoPackageQuerySchema : ViewerArtifactQuerySchema).safeParse(uniqueQuery(url.searchParams));
  if (!query.success) return errorResponse(400, "INVALID_QUERY", "Supply one confined project-relative artifact path");

  const relative = query.data.path;
  const { absolute, size, sha256 } = await resolveArtifact(root, relative, env, request.signal);
  const artifact = describeArtifact(relative, size, sha256);
  if (raw) return serveArtifact(request, absolute, ViewerArtifactSchema.parse(artifact));
  if (!gpkg && !parquet) {
    if (artifact.tier === 3 && artifact.sha256 === undefined) {
      const hash = createHash("sha256");
      for await (const chunk of fs.createReadStream(absolute, { signal: request.signal })) hash.update(chunk);
      artifact.sha256 = `sha256:${hash.digest("hex")}`;
    }
    return Response.json(ViewerArtifactSchema.parse(artifact), { headers: JSON_HEADERS });
  }
  if (artifact.format !== (gpkg ? "gpkg" : "parquet")) {
    return errorResponse(415, "FORMAT_NOT_SUPPORTED", gpkg ? "Expected a GeoPackage" : "Expected a Parquet artifact");
  }
  const worker = await previewWorkerBundle(gpkg ? "geopackage" : "parquet");
  const layer = url.searchParams.get("layer");
  const json = await runPreviewWorker(worker, layer === null ? { absolute } : { absolute, layer }, request.signal);
  return new Response(json, { headers: { ...JSON_HEADERS, "Content-Type": "application/json; charset=utf-8" } });
}

export function startViewer({
  projectDir, port = 0, launcher = launchWithOs, env = process.env, fetchTianditu = fetch,
}: ViewerOptions): Bun.Server<undefined> {
  const root = fs.realpathSync(projectDir);
  if (!fs.statSync(root).isDirectory()) throw new Error("The Viewer requires a Project directory");
  assertNotFrozenLegacy([root], projectDir);
  const tianditu = createTianditu(env.TIANDITU_API_KEY, fetchTianditu);
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: 64 * 1024,
    async fetch(request, server) {
      if (request.headers.get("Host") !== server.url.host) {
        return errorResponse(403, "HOST_FORBIDDEN", "Use the active loopback Viewer address");
      }
      const url = new URL(request.url);
      try {
        switch (url.pathname) {
          case "/api/open-explorer":
            return await handleHandoff(request, server.url.origin, root, "open-explorer", launcher);
          case "/api/open-file":
            return await handleHandoff(request, server.url.origin, root, "open-file", launcher);
          case "/api/artifact":
          case "/api/artifact/raw":
          case "/api/artifact/parquet":
          case "/api/artifact/gpkg":
            return await handleArtifact(request, url, root, env);
          case "/api/tianditu":
          case "/api/tianditu/tile": {
            if (request.method !== "GET") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET for the basemap", "GET");
            const origin = request.headers.get("Origin");
            const fetchSite = request.headers.get("Sec-Fetch-Site");
            if ((origin !== null && origin !== server.url.origin) ||
                (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none")) {
              return errorResponse(403, "ORIGIN_FORBIDDEN", "Basemap requests require the active Viewer origin");
            }
            if (url.pathname === "/api/tianditu") {
              if (url.search !== "") return errorResponse(400, "INVALID_QUERY", "The basemap status accepts no query parameters");
              const status = await tianditu.status(server.url.href, request.signal);
              return Response.json(ViewerTiandituStatusSchema.parse(status), { headers: JSON_HEADERS });
            }
            const query = TiandituTileQuerySchema.safeParse(uniqueQuery(url.searchParams));
            if (!query.success) return errorResponse(400, "INVALID_QUERY", "Supply a basemap layer and valid x/y/z tile coordinates");
            const tile = await tianditu.tile(query.data, server.url.href, request.signal);
            return tile ?? errorResponse(503, "TIANDITU_UNAVAILABLE", "Basemap tiles are unavailable; vector data is unaffected");
          }
          case "/api/timeline": {
            if (request.method !== "GET") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET for the Timeline", "GET");
            if (url.search !== "") return errorResponse(400, "INVALID_QUERY", "The Timeline accepts no query parameters");
            const timeline = readProjectTimeline(root);
            return Response.json(TimelineSchema.parse(timeline), { headers: JSON_HEADERS });
          }
          case "/api/star-map": {
            if (request.method !== "GET") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET for the Star-Map", "GET");
            const query = StarMapQuerySchema.safeParse(uniqueQuery(url.searchParams));
            if (!query.success) return errorResponse(400, "INVALID_QUERY", "Supply at most one Delivery folder or Current Slot as focus");
            const graph = readStarMap(root, query.data.focus);
            if (graph === undefined) {
              return query.data.focus?.startsWith("slot:")
                ? errorResponse(404, "SLOT_NOT_FOUND", "Focused Current Slot or its target Package not found")
                : errorResponse(404, "DELIVERY_NOT_FOUND", "Focused Delivery not found");
            }
            return Response.json(StarMapSchema.parse(graph), { headers: JSON_HEADERS });
          }
          default:
            return (await serveViewerAsset(request, url.pathname))
              ?? errorResponse(404, "NOT_FOUND", "No Viewer route matches this URL");
        }
      } catch (error) {
        if (error instanceof ViewerPathError) return errorResponse(error.status, "INVALID_TARGET", error.message);
        if (error instanceof ArtifactUnavailable) {
          return errorResponse(error.code === "SOURCE_OFFLINE" ? 503 : 422, error.code, error.message);
        }
        if (error instanceof PreviewWorkerError) {
          return errorResponse(error.code === "PREVIEW_TIMEOUT" ? 504 : 422, error.code, error.message);
        }
        return errorResponse(500, "VIEWER_READ_FAILED", "Unable to read Project data for the Viewer");
      }
    },
  });
}
