import path from "node:path";
import {
  StarMapQuerySchema, StarMapSchema, TimelineSchema, ViewerProjectsSchema, ViewerTiandituStatusSchema,
  ViewerHandoffRequestSchema, ViewerHandoffSchema,
} from "../schemas/viewer.ts";
import { handleArtifactApi, handlePackageArtifact } from "./artifact-routes.ts";
import { ArtifactUnavailable } from "./artifact-path.ts";
import { serveViewerAsset, serveViewerPage } from "./bundle.ts";
import { createProjectCatalog } from "./catalog.ts";
import { projectRelativePath, resolveViewerPath, ViewerPathError } from "./paths.ts";
import { readProjectTimeline, readStarMap } from "./project-data.ts";
import { PreviewWorkerError } from "./preview-worker.ts";
import { errorResponse, JSON_HEADERS, uniqueQuery } from "./responses.ts";
import { projectHref } from "./routes.ts";
import { createTianditu, TiandituTileQuerySchema, type FetchTianditu } from "./tianditu.ts";

export type ViewerLaunch =
  | { readonly kind: "open-explorer"; readonly path: string; readonly select: boolean }
  | { readonly kind: "open-file"; readonly path: string };

export type ViewerOptions = (
  | { readonly defaultRoot: string; readonly projectDir?: string }
  | { readonly defaultRoot?: never; readonly projectDir: string }
) & {
  readonly port?: number;
  readonly launcher?: (launch: ViewerLaunch) => void | Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchTianditu?: FetchTianditu;
};

// Default-app launch is an allowlist, not a filter a new executable association can bypass.
const DOCUMENT_EXTENSIONS = new Set([
  ".md", ".txt", ".log", ".csv", ".tsv", ".yaml", ".yml", ".json", ".toml", ".ini", ".xml",
  ".html", ".htm", ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".tif", ".tiff", ".bmp",
  ".parquet", ".gpkg", ".kml", ".kmz", ".geojson", ".shp", ".rsf", ".wtg", ".nc",
  ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".zip", ".7z", ".tar", ".gz", ".rar",
]);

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

function handleProjectApi(
  request: Request,
  url: URL,
  root: string,
  project: string,
  route: string,
  env: NodeJS.ProcessEnv,
  launcher: NonNullable<ViewerOptions["launcher"]>,
): Response | Promise<Response> {
  switch (route) {
    case "open-explorer":
    case "open-file":
      return handleHandoff(request, url.origin, root, route, launcher);
    case "artifact":
      return handleArtifactApi(request, url, root, env, "", projectHref(project));
    case "artifact/raw":
      return handleArtifactApi(request, url, root, env, "raw", projectHref(project));
    case "artifact/parquet":
      return handleArtifactApi(request, url, root, env, "parquet", projectHref(project));
    case "artifact/gpkg":
      return handleArtifactApi(request, url, root, env, "gpkg", projectHref(project));
    case "timeline": {
      if (request.method !== "GET") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET for the Timeline", "GET");
      if (url.search !== "") return errorResponse(400, "INVALID_QUERY", "The Timeline accepts no query parameters");
      const timeline = readProjectTimeline(root);
      return Response.json(TimelineSchema.parse(timeline), { headers: JSON_HEADERS });
    }
    case "star-map": {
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
      return errorResponse(404, "NOT_FOUND", "No Viewer route matches this URL");
  }
}

export function startViewer({
  defaultRoot, projectDir, port = 0, launcher = launchWithOs, env = process.env, fetchTianditu = fetch,
}: ViewerOptions): { server: Bun.Server<undefined>; entryUrl: URL } {
  const catalog = createProjectCatalog(defaultRoot, projectDir);
  const tianditu = createTianditu(env.TIANDITU_API_KEY, fetchTianditu);
  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port,
    reusePort: false,
    id: null,
    maxRequestBodySize: 64 * 1024,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (request.headers.get("Host") !== server.url.host || url.origin !== server.url.origin) {
        return errorResponse(403, "HOST_FORBIDDEN", "Use the active loopback Viewer address");
      }
      try {
        switch (url.pathname) {
          case "/":
            return await serveViewerPage(request);
          case "/api/projects":
            if (request.method !== "GET") return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET for the Project index", "GET");
            if (url.search !== "") return errorResponse(400, "INVALID_QUERY", "The Project index accepts no query parameters");
            return Response.json(ViewerProjectsSchema.parse({ projects: catalog.list() }), { headers: JSON_HEADERS });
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
          default: {
            const match = /^(\/api)?\/p\/([^/]+)\/(.*)$/.exec(url.pathname);
            const segment = match?.[2];
            const route = match?.[3];
            if (segment === undefined || route === undefined) {
              return (await serveViewerAsset(request, url.pathname))
                ?? errorResponse(404, "NOT_FOUND", "No Viewer route matches this URL");
            }
            let project: string;
            try {
              project = decodeURIComponent(segment);
            } catch {
              return errorResponse(404, "PROJECT_NOT_FOUND", "This Project is not available in the Viewer");
            }
            const root = catalog.resolve(project);
            if (root === undefined) return errorResponse(404, "PROJECT_NOT_FOUND", "This Project is not available in the Viewer");
            if (match?.[1] !== undefined) return await handleProjectApi(request, url, root, project, route, env, launcher);
            if (route === "") return await serveViewerPage(request);
            if (route.startsWith("artifacts/")) {
              return await handlePackageArtifact(request, url, root, env, projectHref(project), route.slice("artifacts/".length));
            }
            return errorResponse(404, "NOT_FOUND", "No Viewer route matches this URL");
          }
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
  return { server, entryUrl: new URL(catalog.selected === undefined ? "/" : projectHref(catalog.selected), server.url) };
}
