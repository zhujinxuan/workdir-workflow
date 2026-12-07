import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { Sha256PrefixedSchema } from "../schemas/package.ts";
import {
  ViewerArtifactQuerySchema, ViewerArtifactSchema, ViewerGeoPackageQuerySchema, ViewerPathSchema,
} from "../schemas/viewer.ts";
import { resolveArtifact } from "./artifact-path.ts";
import { describeArtifact, serveArtifact } from "./artifact-response.ts";
import { previewWorkerBundle } from "./bundle.ts";
import { runPreviewWorker } from "./preview-worker.ts";
import { errorResponse, JSON_HEADERS, uniqueQuery } from "./responses.ts";

function packagePrefix(projectPath: string, pkgId: string, caseName: string, packageName: string): string {
  return `${projectPath}artifacts/${encodeURIComponent(pkgId)}/${encodeURIComponent(caseName)}/${encodeURIComponent(packageName)}/`;
}

export async function handleArtifactApi(
  request: Request, url: URL, root: string, env: NodeJS.ProcessEnv,
  route: "" | "raw" | "parquet" | "gpkg", projectPath: string,
): Promise<Response> {
  const raw = route === "raw";
  const gpkg = route === "gpkg";
  if (request.method !== "GET" && !(raw && request.method === "HEAD")) {
    return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET to read an artifact", raw ? "GET, HEAD" : "GET");
  }
  const query = (gpkg ? ViewerGeoPackageQuerySchema : ViewerArtifactQuerySchema).safeParse(uniqueQuery(url.searchParams));
  if (!query.success) return errorResponse(400, "INVALID_QUERY", "Supply one confined project-relative artifact path");

  const relative = query.data.path;
  const { absolute, size, sha256, storeOutput } = await resolveArtifact(root, relative, env, request.signal);
  const artifact = describeArtifact(relative, size, sha256);
  if (raw) return serveArtifact(request, absolute, ViewerArtifactSchema.parse(artifact));
  if (route === "") {
    if (storeOutput !== undefined) {
      const { pkgRef, caseName, packageName, output } = storeOutput;
      artifact.rawUrl = packagePrefix(projectPath, pkgRef, caseName, packageName)
        + output.path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
    }
    if (artifact.tier === 3 && artifact.sha256 === undefined) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(absolute, { signal: request.signal })) hash.update(chunk);
      artifact.sha256 = `sha256:${hash.digest("hex")}`;
    }
    return Response.json(ViewerArtifactSchema.parse(artifact), { headers: JSON_HEADERS });
  }
  if (artifact.format !== route) {
    return errorResponse(415, "FORMAT_NOT_SUPPORTED", gpkg ? "Expected a GeoPackage" : "Expected a Parquet artifact");
  }
  const worker = await previewWorkerBundle(gpkg ? "geopackage" : "parquet");
  const layer = url.searchParams.get("layer");
  const json = await runPreviewWorker(worker, layer === null ? { absolute } : { absolute, layer }, request.signal);
  return new Response(json, { headers: { ...JSON_HEADERS, "Content-Type": "application/json; charset=utf-8" } });
}

function parsePackageArtifact(artifactPath: string) {
  let segments: string[];
  try {
    segments = artifactPath.split("/").map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }
  const [pkgId, caseName, packageName, ...member] = segments;
  if (pkgId === undefined || caseName === undefined || packageName === undefined || member.length === 0 ||
      !Sha256PrefixedSchema.safeParse(pkgId).success || segments.some((segment) => segment.includes("/"))) return undefined;
  const relative = `${caseName}/store/${packageName}/out/${member.join("/")}`;
  if (!ViewerPathSchema.safeParse(relative).success) return undefined;
  return { pkgId, caseName, packageName, relative };
}

export async function handlePackageArtifact(
  request: Request, url: URL, root: string, env: NodeJS.ProcessEnv, projectPath: string, artifactPath: string,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, "METHOD_NOT_ALLOWED", "Use GET to read an artifact", "GET, HEAD");
  }
  const target = parsePackageArtifact(artifactPath);
  if (url.search !== "" || target === undefined) {
    return errorResponse(400, "INVALID_TARGET", "Supply a full Package ID, its Case and Store copy, and an output path");
  }

  const { pkgId, caseName, packageName, relative } = target;
  const { absolute, size, sha256 } = await resolveArtifact(root, relative, env, request.signal, pkgId);
  const artifact = ViewerArtifactSchema.parse(describeArtifact(relative, size, sha256));
  const imageSource = artifact.format === "html" ? `${url.origin}${packagePrefix(projectPath, pkgId, caseName, packageName)}` : undefined;
  const response = await serveArtifact(request, absolute, artifact, imageSource);
  if (response.ok && artifact.format === "image" && request.method === "GET" &&
      request.headers.get("Sec-Fetch-Dest") === "image") {
    // The report sandbox has an opaque origin. Let it embed this image without
    // granting CORS access; the report's CSP still confines requests to its exact copy.
    response.headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  }
  return response;
}
