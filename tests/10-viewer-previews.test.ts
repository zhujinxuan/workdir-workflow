import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { getBlobPath, getMirrorBlobPath } from "../src/core/blobs.ts";
import { PackageManifestSchema } from "../src/schemas/package.ts";
import {
  ViewerErrorSchema, ViewerGeoPackageSchema, ViewerParquetSchema, ViewerTiandituStatusSchema,
} from "../src/schemas/viewer.ts";
import { startViewer, type ViewerOptions } from "../src/viewer/server.ts";
import type { readWorkerPreview } from "../src/viewer/ui/preview-worker-client.ts";

function write(root: string, relative: string, data: string | Uint8Array): string {
  const absolute = path.join(root, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, data);
  return absolute;
}

function snapshot(absolute: string): unknown {
  const stat = fs.lstatSync(absolute);
  if (stat.isSymbolicLink()) return [stat.mtimeMs, fs.readlinkSync(absolute)];
  if (stat.isDirectory()) {
    return [stat.mtimeMs, fs.readdirSync(absolute).sort().map((name) => [name, snapshot(path.join(absolute, name))])];
  }
  return [stat.mtimeMs, stat.mode, digest(fs.readFileSync(absolute))];
}

function digest(data: Uint8Array): string {
  return `sha256:${new Bun.CryptoHasher("sha256").update(data).digest("hex")}`;
}

async function withProject(
  run: (fixture: { tmp: string; project: string; start: (options?: Omit<ViewerOptions, "defaultRoot" | "projectDir">) => URL }) => Promise<void>,
) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-previews-"));
  const project = path.join(tmp, "workdirs", "project");
  fs.mkdirSync(path.join(project, "registry"), { recursive: true });
  const servers: Bun.Server<undefined>[] = [];
  try {
    await run({ tmp, project, start(options) {
      const { server, entryUrl } = startViewer({ projectDir: project, env: {}, ...options });
      servers.push(server);
      return entryUrl;
    } });
  } finally {
    await Promise.all(servers.map((server) => server.stop(true)));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function projectApi(entryUrl: URL, route: string): URL {
  return new URL(`/api${entryUrl.pathname}${route}`, entryUrl);
}

function endpoint(base: URL, route: string, relative: string): URL {
  const url = projectApi(base, route);
  url.searchParams.set("path", relative);
  return url;
}

const raw = (base: URL, file: string) => endpoint(base, "artifact/raw", file);
const info = (base: URL, file: string) => endpoint(base, "artifact", file);

async function errorCode(response: Response): Promise<string> {
  return ViewerErrorSchema.parse(await response.json()).error.code;
}

test("serves exact CSV and TSV byte ranges and a consistent BOM-free text representation", async () => {
  await withProject(async ({ project, start }) => {
    write(project, "甲 #%.csv", "id,字\r\n1,風\r\n");
    write(project, "example.tsv", "n\ts\n1\tx\n");
    write(project, "spec.yaml", "\uFEFFfirst: 一\n");
    const base = start();

    const csv = await fetch(raw(base, "甲 #%.csv"), { headers: { Range: "bytes=3-7" } });
    expect(csv.status).toBe(206);
    expect(csv.headers.get("Content-Range")).toBe("bytes 3-7/15");
    expect(csv.headers.get("Content-Type")).toStartWith("text/csv");
    expect(csv.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect([...await csv.bytes()]).toEqual([0xe5, 0xad, 0x97, 13, 10]);

    const suffix = await fetch(raw(base, "example.tsv"), { headers: { Range: "bytes=-2" } });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("Content-Type")).toStartWith("text/tab-separated-values");
    expect(await suffix.text()).toBe("x\n");
    const invalid = await fetch(raw(base, "example.tsv"), { headers: { Range: "bytes=999-" } });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("Content-Range")).toBe("bytes */8");

    const yaml = await fetch(raw(base, "spec.yaml"), { headers: { Range: "bytes=0-4" } });
    expect(yaml.status).toBe(206);
    expect(yaml.headers.get("Content-Range")).toBe("bytes 0-4/11");
    expect([...await yaml.bytes()]).toEqual([102, 105, 114, 115, 116]);
    const head = await fetch(raw(base, "spec.yaml"), { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Length")).toBe("11");
    expect(await head.text()).toBe("");
    expect([...await (await fetch(raw(base, "spec.yaml"))).bytes()].slice(0, 3)).toEqual([102, 105, 114]);
  });
});

test("the browser preview client starts the served module worker for CSV and KML", async () => {
  await withProject(async ({ project, start }) => {
    const csv = "hour,scaled\n1,81\n2,74\n";
    const kml = '<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><Point>'
      + '<coordinates>12,34</coordinates></Point></Placemark></kml>';
    write(project, "result.csv", csv);
    write(project, "site.kml", kml);
    const base = start();
    const asset = new URL("/assets/preview-worker.js", base);
    const response = await fetch(asset);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("text/javascript");

    const client = await Bun.build({
      entrypoints: [path.resolve(import.meta.dir, "../src/viewer/ui/preview-worker-client.ts")],
      target: "browser",
      format: "cjs",
    });
    const entry = client.outputs[0];
    if (!client.success || entry === undefined) throw new Error("Could not bundle the preview client");
    const workerSource = URL.createObjectURL(await response.blob());
    try {
      const module: { exports: { readWorkerPreview?: typeof readWorkerPreview } } = { exports: {} };
      // Isolate the browser constructor contract; Bun needs a Blob URL for the actual downloaded worker.
      runInNewContext(await entry.text(), {
        module,
        Worker: function Worker(url: string, options?: WorkerOptions) {
          expect(new URL(url, base).href).toBe(asset.href);
          expect(options?.type).toBe("module");
          return new globalThis.Worker(workerSource, options);
        },
      });
      const readPreview = module.exports.readWorkerPreview;
      if (readPreview === undefined) throw new Error("Missing browser preview client");
      expect(await readPreview({
        kind: "delimited", url: raw(base, "result.csv").href, size: Buffer.byteLength(csv), delimiter: ",",
      }, AbortSignal.timeout(3000))).toEqual({
        rows: [["hour", "scaled"], ["1", "81"], ["2", "74"]],
        clippedColumns: false, clippedRows: false,
      });
      expect(await readPreview({
        kind: "kml", url: raw(base, "site.kml").href, size: Buffer.byteLength(kml),
      }, AbortSignal.timeout(3000))).toEqual({
        featureCollection: {
          type: "FeatureCollection",
          features: [{ type: "Feature", geometry: { type: "Point", coordinates: [12, 34] }, properties: null }],
        },
        truncated: false,
      });
    } finally {
      URL.revokeObjectURL(workerSource);
    }
  });
});

test("caps HTML and PDF even through Range, exposes Tier 3 metadata and sandboxes active content on direct navigation", async () => {
  await withProject(async ({ project, start }) => {
    for (const [relative, limit] of [["large.html", 15 * 1024 ** 2], ["large.pdf", 30 * 1024 ** 2]] as const) {
      fs.truncateSync(write(project, relative, "x"), limit + 1);
    }
    fs.truncateSync(write(project, "long.txt", "\uFEFFprefix"), 512 * 1024 + 10);
    write(project, "report.html", "<script>parent.fetch('/api/p/project/open-file')</script>");
    write(project, "vector.svg", '<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("/")</script></svg>');
    write(project, "report.pdf", "%PDF-1.7\n");
    write(project, "report.xlsx", "abc");
    let launches = 0;
    const base = start({ launcher: () => { ++launches; } });

    for (const [file, limit] of [["large.html", 15 * 1024 ** 2], ["large.pdf", 30 * 1024 ** 2]] as const) {
      const metadata = await fetch(info(base, file));
      expect(metadata.status).toBe(200);
      expect(await metadata.json()).toMatchObject({ tier: 3, size: limit + 1, refusal: { code: "SIZE_LIMIT", limit } });
      const refused = await fetch(raw(base, file), { headers: { Range: "bytes=0-0" } });
      expect(refused.status).toBe(413);
      expect(await refused.json()).toMatchObject({ tier: 3, refusal: { code: "SIZE_LIMIT", limit } });
    }
    const oversizedText = await fetch(raw(base, "long.txt"));
    expect(oversizedText.status).toBe(206);
    expect((await oversizedText.bytes()).length).toBe(512 * 1024);
    const pdf = await fetch(raw(base, "report.pdf"));
    expect(pdf.headers.get("Content-Type")).toBe("application/pdf");
    expect(await pdf.text()).toBe("%PDF-1.7\n");
    expect(await (await fetch(info(base, "report.xlsx"))).json()).toMatchObject({
      tier: 3, format: "metadata", sha256: "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", size: 3,
    });
    expect((await fetch(raw(base, "report.xlsx"))).status).toBe(415);

    for (const [file, mime] of [["report.html", "text/html"], ["vector.svg", "image/svg+xml"]] as const) {
      const response = await fetch(raw(base, file), { headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" } });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toStartWith(mime);
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const csp = response.headers.get("Content-Security-Policy");
      expect(csp).toContain(file.endsWith(".html") ? "sandbox allow-scripts;" : "sandbox;");
      expect(csp).not.toContain("allow-same-origin");
      expect(csp).toContain("default-src 'none'");
      expect(await response.text()).toContain("<script>");
    }
    const handoff = await fetch(projectApi(base, "open-file"), {
      method: "POST", headers: { Origin: "null", "Content-Type": "application/json" },
      body: JSON.stringify({ path: "report.html" }),
    });
    expect(handoff.status).toBe(403);
    expect(await errorCode(handoff)).toBe("ORIGIN_FORBIDDEN");
    expect(launches).toBe(0);
  });
});

test("refuses traversal, duplicate parameters, external junctions and frozen workdirs on every artifact route", async () => {
  await withProject(async ({ tmp, project, start }) => {
    const outside = path.join(tmp, "outside");
    write(outside, "secret.html", "outside");
    fs.symlinkSync(outside, path.join(project, "alias"), process.platform === "win32" ? "junction" : "dir");
    write(project, "legacy/workdir-dag.yaml", "version: 4");
    write(project, "legacy/page.html", "legacy");
    const base = start();
    for (const route of ["artifact", "artifact/raw", "artifact/parquet", "artifact/gpkg"]) {
      for (const malicious of ["../outside/secret.html", path.join(outside, "secret.html"), "x\\..\\secret.html", "page.html:stream"]) {
        expect((await fetch(endpoint(base, route, malicious))).status).toBe(400);
      }
      for (const forbidden of ["alias/secret.html", "legacy/page.html"]) {
        expect((await fetch(endpoint(base, route, forbidden))).status).toBe(403);
      }
      const duplicate = endpoint(base, route, "a.txt");
      duplicate.searchParams.append("path", "b.txt");
      expect((await fetch(duplicate)).status).toBe(400);
    }
  });
});

// DuckDB 1.4: 150 int32 rows, ZSTD, file-level source_txt and an Arrow IPC
// Schema with its own turbine_profile.metadata. Do not generate this with the reader under test.
const PARQUET = Buffer.from(
  "UEFSMRUAFb4JFa4ELBWsAhUAFQYVBgAAKLUv/WBfAW0IALZlQSZQUrcbAAAAAAAAAABVVVVVVVVVVVVVVT0AA8AAMAAMAAPATMmWAjUANQA2AM85zm9u85rTfOYyjznMX+7ylrN85SpPOcpPbvKSk3zkIg85yD/u8Y5zfOMaz/jvvsfwvfgvf93rXef61rWedaxf3epVp/rUpR51qD/d6U1n+tKVnnSkH93oRSf60IUedKD/3Oc95/nOdQITHMEP3MALnMAHXMADHMD3rve84/3udq873ecu97jD/e1ubzvb1672tKP97GYvO9nHLvawgw138RZn8RVX8RRH8RM38RIn8REX8RAH8Q/38A7n8A3X8AzH8Au38Aqn8AmX8AiH8Ad38AZn8AVXcAEACIoXFQIZLDUAGA1kdWNrZGJfc2NoZW1hFQIAFQIlAhgBaSUiABasAhkcGRwmABwVAhkVABkYAWkVDBasAhbmCRbWBCYIPBgElQAAABgEAAAAABYAKASVAAAAGAQAAAAAEREAAAAW5gkWrAImCBbWBAAZLBgMQVJST1c6c2NoZW1hGKwCLy8vLy85Z0FBQUFRQUFBQUNnQU1BQVFBQmdBSUFBQUFEQUFBQUFRQUFRQVFBQUFBQ2dBTUFBQUFCQUFJQUFBQURBQUFBQWdBQUFCUUFBQUFBUUFBQUJRQUFBQVFBQlFBQkFBSUFBa0FEQUFBQUJBQUVBQUFBQ2dBQUFBQkFnQUFFQUFBQUJnQUFBQUlBQXdBQkFBSUFBZ0FBQUFnQUFBQUFRQUFBQUFBQUFBQkFBQUFhUUFBQUFFQUFBQU1BQUFBQ0FBTUFBUUFDQUFJQUFBQUNBQUFBQ1FBQUFBWUFBQUFkSFZ5WW1sdVpWOXdjbTltYVd4bExtMWxkR0ZrWVhSaEFBQUFBQklBQUFCN0ltRnljbTkzVDI1c2VTSTZkSEoxWlgwQUFBQUFBQUE9ABgKc291cmNlX3R4dBgJaW5wdXQudHh0ABgoRHVja0RCIHZlcnNpb24gdjEuNC4wIChidWlsZCBiOGEwNmU0YTIyKQDxAQAAUEFSMQ==",
  "base64",
);

test("reads a ZSTD Parquet footer by byte range and exposes separate Arrow and Thrift metadata with at most 100 rows", async () => {
  await withProject(async ({ project, start }) => {
    expect(PARQUET.length).toBe(808);
    write(project, "dual.parquet", PARQUET);
    write(project, "broken.parquet", "PAR1fakePAR1");
    const base = start();
    const trailer = await fetch(raw(base, "dual.parquet"), { headers: { Range: "bytes=-8" } });
    expect(trailer.status).toBe(206);
    expect(trailer.headers.get("Content-Range")).toBe("bytes 800-807/808");
    expect([...await trailer.bytes()]).toEqual([241, 1, 0, 0, 80, 65, 82, 49]);

    const response = await fetch(endpoint(base, "artifact/parquet", "dual.parquet"));
    expect(response.status).toBe(200);
    const preview = ViewerParquetSchema.parse(await response.json());
    expect(preview.rowCount).toBe("150");
    expect(preview.schema).toEqual([expect.objectContaining({ name: "i" })]);
    expect(preview.arrowSchema?.fields).toEqual([expect.objectContaining({ name: "i", nullable: true })]);
    expect(preview.arrowSchema?.metadata).toEqual([{
      key: "turbine_profile.metadata", value: '{"arrowOnly":true}', formatted: '{\n  "arrowOnly": true\n}',
    }]);
    expect(preview.fileMetadata.find(({ key }) => key === "source_txt")).toMatchObject({ value: "input.txt" });
    expect(preview.fileMetadata.some(({ key }) => key === "turbine_profile.metadata")).toBe(false);
    expect(preview.rows).toHaveLength(100);
    expect(preview.rows[0]).toEqual({ i: 0 });
    expect(preview.rows[99]).toEqual({ i: 99 });

    const malformed = await fetch(endpoint(base, "artifact/parquet", "broken.parquet"));
    expect(malformed.status).toBe(422);
    expect(await errorCode(malformed)).toBe("PREVIEW_READ_FAILED");
    expect((await fetch(projectApi(base, "timeline"))).status).toBe(200);
  });
});

function gpkgFixture(absolute: string) {
  const point = Buffer.alloc(29);
  point.set([0x47, 0x50, 0, 1]);
  point.writeInt32LE(4529, 4);
  point[8] = 1;
  point.writeUInt32LE(1, 9);
  point.writeDoubleLE(41_500_000, 13);
  point.writeDoubleLE(0, 21);
  const db = new Database(absolute);
  try {
    db.exec(`
      PRAGMA application_id = 0x47504b47;
      PRAGMA user_version = 10400;
      PRAGMA journal_mode = WAL;
      CREATE TABLE gpkg_spatial_ref_sys (
        srs_name TEXT NOT NULL, srs_id INTEGER PRIMARY KEY, organization TEXT NOT NULL,
        organization_coordsys_id INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT
      );
      INSERT INTO gpkg_spatial_ref_sys VALUES
        ('Undefined Cartesian', -1, 'NONE', -1, 'undefined', NULL),
        ('Undefined geographic', 0, 'NONE', 0, 'undefined', NULL),
        ('WGS 84', 4326, 'EPSG', 4326, 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]', NULL),
        ('CGCS2000 zone 41', 4529, 'EPSG', 4529, 'PROJCS["CGCS2000 / 3-degree Gauss-Kruger zone 41",GEOGCS["China Geodetic Coordinate System 2000",DATUM["China_2000",SPHEROID["CGCS2000",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",123],PARAMETER["scale_factor",1],PARAMETER["false_easting",41500000],PARAMETER["false_northing",0],UNIT["metre",1]]', NULL);
      CREATE TABLE gpkg_contents (
        table_name TEXT PRIMARY KEY, data_type TEXT NOT NULL, identifier TEXT UNIQUE, description TEXT DEFAULT '',
        last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE, srs_id INTEGER
      );
      INSERT INTO gpkg_contents (table_name, data_type, identifier, srs_id) VALUES ('plots', 'features', 'plots', 4529);
      CREATE TABLE gpkg_geometry_columns (
        table_name TEXT NOT NULL, column_name TEXT NOT NULL, geometry_type_name TEXT NOT NULL,
        srs_id INTEGER NOT NULL, z TINYINT NOT NULL, m TINYINT NOT NULL, PRIMARY KEY (table_name, column_name)
      );
      INSERT INTO gpkg_geometry_columns VALUES ('plots', 'geom', 'POINT', 4529, 0, 0);
      CREATE TABLE plots (fid INTEGER PRIMARY KEY AUTOINCREMENT, geom POINT, name TEXT);
    `);
    db.query(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<5001)
      INSERT INTO plots (geom, name) SELECT ?, '測点' FROM seq`).run(point);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close(true);
  }
}

test("reads a real WAL GeoPackage immutably, reprojects and truncates the GeoJSON layer", async () => {
  await withProject(async ({ project, start }) => {
    const name = "測点 #%.gpkg";
    const gpkg = path.join(project, name);
    gpkgFixture(gpkg);
    expect([...fs.readFileSync(gpkg).subarray(18, 20)]).toEqual([2, 2]);
    const before = snapshot(project);
    const base = start();
    const url = endpoint(base, "artifact/gpkg", name);
    url.searchParams.set("layer", "plots");
    const response = await fetch(url);
    expect(response.status).toBe(200);
    const result = ViewerGeoPackageSchema.parse(await response.json());
    expect(result.layers).toEqual([{ name: "plots", srsId: 4529 }]);
    expect(result.layer).toBe("plots");
    expect(result.truncated).toBe(true);
    expect(result.featureCollection.features).toHaveLength(5_000);
    const first = result.featureCollection.features[0];
    expect(first?.properties.name).toBe("測点");
    const point = first?.geometry;
    expect(point?.type).toBe("Point");
    if (point?.type !== "Point") throw new Error("Expected a WGS84 point");
    expect(point.coordinates[0]).toBeCloseTo(123, 8);
    expect(point.coordinates[1]).toBeCloseTo(0, 8);
    expect(fs.existsSync(`${gpkg}-wal`)).toBe(false);
    expect(fs.existsSync(`${gpkg}-shm`)).toBe(false);
    expect(snapshot(project)).toEqual(before);
  });
});

test("serves KML without XML sniffing and reports optional Tianditu without exposing credentials", async () => {
  await withProject(async ({ project, start }) => {
    const kml = '<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><Point><coordinates>123,43</coordinates></Point></Placemark></kml>';
    write(project, "points.kml", kml);
    const offline = start();
    const overlay = await fetch(raw(offline, "points.kml"));
    expect(overlay.headers.get("Content-Type")).toStartWith("application/vnd.google-earth.kml+xml");
    expect(overlay.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await overlay.text()).toBe(kml);
    const status = (base: URL) => fetch(new URL("/api/tianditu", base));
    expect(ViewerTiandituStatusSchema.parse(await (await status(offline)).json())).toEqual({
      status: "unconfigured", reason: "missing-key",
    });

    const key = "test-not-exposed";
    let upstreamStatus = 403;
    const calls: URL[] = [];
    const base = start({
      env: { TIANDITU_API_KEY: key },
      fetchTianditu: async (url) => {
        calls.push(url);
        return upstreamStatus >= 400
          ? new Response(key, { status: upstreamStatus })
          : new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } });
      },
    });
    for (upstreamStatus of [403, 418]) {
      const response = await status(base);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain(key);
      expect(ViewerTiandituStatusSchema.parse(JSON.parse(text))).toEqual({ status: "unavailable", reason: "rejected" });
    }
    upstreamStatus = 200;
    expect(ViewerTiandituStatusSchema.parse(await (await status(base)).json())).toEqual({ status: "available" });
    expect(calls[0]?.hostname).toBe("t0.tianditu.gov.cn");
    expect(calls[0]?.searchParams.get("tk")).toBe(key);
    const tile = await fetch(new URL("/api/tianditu/tile?layer=labels&x=1&y=0&z=1", base));
    expect(tile.status).toBe(200);
    expect(tile.headers.get("Content-Type")).toBe("image/png");
    expect([...await tile.bytes()]).toEqual([137, 80, 78, 71]);
    expect(calls.at(-1)?.searchParams.get("T")).toBe("cva_w");
    const invalidTile = await fetch(new URL("/api/tianditu/tile?layer=vector&x=2&y=0&z=1", base));
    expect(invalidTile.status).toBe(400);
    expect(calls).toHaveLength(4);
  });
});

test("reads a dehydrated Source from verified backing bytes without rehydrating it or permitting an OS handoff", async () => {
  await withProject(async ({ project, tmp, start }) => {
    const root = path.dirname(project);
    const mirror = path.join(tmp, "mounted", "wpkg-blobs");
    const config = write(tmp, "wpkg.json", JSON.stringify({ defaultRoot: root, mirrors: { rustfsRoot: mirror } }));
    const bytes = Buffer.from("name,value\nA,2\n");
    const id = `sha256:${"a".repeat(64)}`;
    const output = { path: "nested/data.csv", size: bytes.length, sha256: digest(bytes) };
    const packageDir = "case-fixture/store/source-aaaaaaaa";
    const relative = `${packageDir}/out/${output.path}`;
    const manifest = PackageManifestSchema.parse({
      schema: "workdir-pkg-manifest/v5", pkg_id: id,
      identity: {
        schema: "workdir-pkg-spec/v5", role: "source", inputs: {}, params: {}, config_tree: [],
        source_tree: [output], out_tree: [output], impl: { mode: "hosted", runtime: { kind: "system", name: "bun", version: "1" } },
      },
      hashes: { inputs: id, spec: id, impl: id },
      meta: {
        slug: "source", origin_case: "case-fixture", origin_workdirs_root: root,
        created_at: "2026-11-30T08:00:00.000Z", created_host: "fixture", hermeticity: "pure",
      },
      outputs: [output],
    });
    fs.mkdirSync(path.join(project, "case-fixture/drafts"), { recursive: true });
    fs.mkdirSync(path.join(project, packageDir, "out"), { recursive: true });
    write(project, `${packageDir}/manifest.json`, JSON.stringify(manifest));
    const localBlob = getBlobPath(root, output.sha256);
    const mirrorBlob = getMirrorBlobPath(mirror, output.sha256);
    write(path.dirname(mirrorBlob), path.basename(mirrorBlob), bytes);
    let launches = 0;
    const base = start({ env: { WPKG_CONFIG: config, WPKG_MIRROR_SCAN_DIRS: "" }, launcher: () => { ++launches; } });
    const offline = await fetch(raw(base, relative));
    expect(offline.status).toBe(503);
    const offlineBody = ViewerErrorSchema.parse(await offline.json());
    expect(offlineBody.error.code).toBe("SOURCE_OFFLINE");
    expect(offlineBody.error.message).toContain(`wpkg blob pull ${id}`);
    expect((await fetch(raw(base, `${packageDir}/out/undeclared.csv`))).status).toBe(404);

    write(path.dirname(localBlob), path.basename(localBlob), bytes);
    const beforeLocalRead = snapshot(tmp);
    expect(await (await fetch(raw(base, relative))).text()).toBe("name,value\nA,2\n");
    expect(snapshot(tmp)).toEqual(beforeLocalRead);

    fs.writeFileSync(localBlob, Buffer.alloc(bytes.length, 0x21)); // Same length, wrong digest.
    const rejected = await fetch(raw(base, relative));
    expect(rejected.status).toBe(422);
    expect(await errorCode(rejected)).toBe("SOURCE_CORRUPT");
    write(tmp, "mounted/.keep", "");
    const beforeMirrorRead = snapshot(tmp);
    const mirrorRange = await fetch(raw(base, relative), { headers: { Range: "bytes=11-13" } });
    expect(mirrorRange.status).toBe(206);
    expect(await mirrorRange.text()).toBe("A,2");
    expect(await (await fetch(info(base, relative))).json()).toMatchObject({ format: "csv", sha256: output.sha256 });
    const handoff = await fetch(projectApi(base, "open-file"), {
      method: "POST", headers: { "Content-Type": "application/json", Origin: base.origin }, body: JSON.stringify({ path: relative }),
    });
    expect(handoff.status).toBe(404);
    expect(launches).toBe(0);
    expect(snapshot(tmp)).toEqual(beforeMirrorRead);
  });
});
