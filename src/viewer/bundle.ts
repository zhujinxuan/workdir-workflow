import { basename, join } from "node:path";

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Work Package Viewer</title>
  <link rel="stylesheet" href="/assets/app.css">
</head>
<body>
  <div id="viewer"></div>
  <noscript>The Work Package Viewer needs JavaScript.</noscript>
  <script type="module" src="/assets/app.js"></script>
</body>
</html>`;

const PAGE_POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
  + "connect-src 'self'; img-src 'self' data: blob:; frame-src 'self' blob:; worker-src 'self'; "
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const ASSET_HEADERS = {
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

type Assets = ReadonlyMap<string, Bun.BuildArtifact>;

async function build(config: Bun.BuildConfig): Promise<Assets> {
  const result = await Bun.build(config);
  if (!result.success) throw new Error("Unable to bundle the Viewer");
  return new Map(result.outputs.map((output) => [basename(output.path), output]));
}

let browserBuild: Promise<Assets> | undefined;
function browserAssets() {
  return browserBuild ??= build({
    entrypoints: [join(import.meta.dir, "ui", "app.tsx"), join(import.meta.dir, "ui", "preview-worker.ts")],
    target: "browser",
    format: "esm",
    minify: true,
    loader: { ".png": "file" },
    naming: "[name].[ext]",
  });
}

export async function serveViewerPage(request: Request): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { ...ASSET_HEADERS, Allow: "GET, HEAD" } });
  }

  // A successful entry page always has a complete build behind it.
  await browserAssets();
  return new Response(request.method === "HEAD" ? null : PAGE, {
    headers: {
      ...ASSET_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(PAGE.length),
      "Content-Security-Policy": PAGE_POLICY,
    },
  });
}

export async function serveViewerAsset(request: Request, pathname: string): Promise<Response | undefined> {
  if (!pathname.startsWith("/assets/")) return undefined;
  const asset = (await browserAssets()).get(pathname.slice("/assets/".length));
  if (asset === undefined) return undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { ...ASSET_HEADERS, Allow: "GET, HEAD" } });
  }
  return new Response(request.method === "HEAD" ? null : asset, {
    headers: { ...ASSET_HEADERS, "Content-Type": asset.type, "Content-Length": String(asset.size) },
  });
}

// These workers read confined server-side files. They are bundled with their
// parsers but never published to /assets, and no intermediate file is written.
let serverBuild: Promise<Assets> | undefined;
export async function previewWorkerBundle(name: "parquet" | "geopackage"): Promise<Blob> {
  const assets = await (serverBuild ??= build({
    entrypoints: [join(import.meta.dir, "parquet-worker.ts"), join(import.meta.dir, "geopackage-worker.ts")],
    target: "bun",
    format: "esm",
    minify: true,
    naming: "[name].[ext]",
  }));
  const asset = assets.get(`${name}-worker.js`);
  if (asset === undefined) throw new Error(`Missing ${name} preview worker`);
  return asset;
}
