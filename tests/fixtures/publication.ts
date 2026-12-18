import { expect } from "bun:test";
import { AwsV4Signer } from "aws4fetch";
import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { z } from "zod";
import { CliEnvelopeSchema, type WpkgExitCode } from "../../src/schemas/cli.ts";
import { conditionalBlobLock } from "./blob-remote.ts";
import { portableFixture } from "./portable.ts";

const cli = path.resolve(import.meta.dir, "../../src/cli/wpkg.ts");
const credentials = { accessKeyIdEnv: "WPKG_FIXTURE_WRITER", secretAccessKeyEnv: "WPKG_FIXTURE_WRITER_SECRET" };
const receiverCredentials = { accessKeyIdEnv: "WPKG_FIXTURE_READER", secretAccessKeyEnv: "WPKG_FIXTURE_READER_SECRET" };
const identities = {
  reader: { accessKeyId: "fixture-read-key", secretAccessKey: "fixture-read-secret" },
  writer: { accessKeyId: "fixture-write-key", secretAccessKey: "fixture-write-secret" },
};
export interface S3Request {
  method: string;
  path: string;
  identity: keyof typeof identities;
  prefix?: string;
  versionId?: string;
  ifMatch?: string;
  versions?: boolean;
  versioning?: boolean;
}
export const base = "/wpkg-test/isolated";
export const managed = `${base}/wpkg-blobs`;
export const packages = `${base}/wpkg-packages`;

const bucket = "/wpkg-test";
const catalog = /^\/wpkg-test\/isolated\/wpkg-packages\/[^/]+\/index\/catalog\.jsonl$/;
const etag = (body: Buffer) => `"${new Bun.CryptoHasher("md5").update(body).digest("hex")}"`;
const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Model a gateway that can lose the origin response after persistence. Never record signed headers. */
export async function publicationFixture() {
  const objects = new Map<string, Buffer>();
  const versions = new Map<string, Buffer>();
  const currentIds = new Map<string, string>();
  let serial = 0;
  const requests: S3Request[] = [];
  const locks = new Map<string, string>();
  const faults: {
    intercept?: (request: S3Request) => number | undefined;
    loseResponse?: (request: S3Request) => boolean;
    interruptRead?: (request: S3Request) => boolean;
    versionId?: string;
    versioning?: "Enabled" | "Suspended";
    pageSize?: number;
    pause?: (request: S3Request) => Promise<void>;
  } = {};
  const server = createServer(async (req, res) => {
    const method = req.method!;
    const url = `http://${req.headers.host}${req.url}`;
    const { pathname, searchParams } = new URL(url);
    const key = decodeURIComponent(pathname);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const auth = req.headers.authorization ?? "";
    const identity = auth.includes(`Credential=${identities.writer.accessKeyId}/`) ? "writer" : "reader";
    const names = /SignedHeaders=([^,]+),/.exec(auth)?.[1]?.split(";") ?? [];
    const headers = new Headers();
    for (const name of names) headers.set(name, String(req.headers[name]));
    const signer = new AwsV4Signer({ ...identities[identity], url, method, headers, allHeaders: true,
      datetime: headers.get("x-amz-date")!, service: "s3", region: "us-east-1" });
    const reject = (status: number) => { res.writeHead(status).end("fixture-read-secret: private service diagnostic"); };
    const prefix = searchParams.get("prefix");
    const versionId = searchParams.get("versionId");
    const ifMatch = headers.get("if-match");
    const isVersions = searchParams.has("versions");
    const isVersioning = searchParams.has("versioning");
    const isList = searchParams.get("list-type") === "2";
    const allowed = isVersioning ? ["versioning"] : isVersions ? ["versions", "prefix"] :
      isList ? ["list-type", "prefix", "continuation-token"] : ["versionId"];
    if (auth !== await signer.authHeader() || [...searchParams.keys()].some(k => !allowed.includes(k)) ||
        (key === bucket ? method !== "GET" || (!isVersioning && (!(isVersions || isList) || !prefix?.startsWith("isolated/"))) :
          !key.startsWith(`${base}/`) || isList || isVersions || isVersioning) ||
        (identity === "reader" && method !== "GET" && method !== "HEAD") ||
        (method === "PUT" && ((headers.get("if-none-match") !== "*") === !ifMatch || versionId !== null ||
          headers.get("x-amz-content-sha256") !== new Bun.CryptoHasher("sha256").update(body).digest("hex")))) return reject(403);
    const request: S3Request = { method, path: key, identity, ...(ifMatch && { ifMatch }), ...(prefix && { prefix }),
      ...(versionId && { versionId }), ...(isVersions && { versions: true }), ...(isVersioning && { versioning: true }) };
    requests.push(request);
    const status = faults.intercept?.(request);
    if (status) return reject(status);
    if (faults.pause) await faults.pause(request);
    const sendXml = (tag: string, content: string) => {
      res.writeHead(200, { "content-type": "application/xml" }).end(`<${tag} xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${content}</${tag}>`);
    };
    if (isVersioning) return sendXml("VersioningConfiguration", `<Status>${faults.versioning ?? "Enabled"}</Status>`);
    if (prefix && isList) {
      const keys = [...objects.keys()].filter(k => k.startsWith(`${bucket}/${prefix}`)).sort();
      const token = searchParams.get("continuation-token");
      const start = token ? Number(token.split(":")[1]) : 0;
      const page = keys.slice(start, start + (faults.pageSize ?? 1000));
      const end = start + page.length;
      const more = end < keys.length;
      return sendXml("ListBucketResult", `<Name>wpkg-test</Name><Prefix>${xml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount>` +
        `<IsTruncated>${more}</IsTruncated>` + (more ? `<NextContinuationToken>next+/=:${end}</NextContinuationToken>` : "") +
        page.map(k => `<Contents><Key>${xml(k.slice(bucket.length + 1))}</Key><ETag>${etag(objects.get(k)!)}</ETag></Contents>`).join(""));
    }
    if (prefix && isVersions) {
      const path = `${bucket}/${prefix}`;
      if (!catalog.test(path)) return reject(403);
      const current = objects.has(path) ? currentIds.get(path) : undefined;
      const old = [...versions.keys()].filter(k => k.startsWith(`${path}?versionId=`)).reverse();
      const ids = [...(current ? [current] : []), ...old.map(k => k.slice(path.length + "?versionId=".length))];
      return sendXml("ListVersionsResult", `<Name>wpkg-test</Name><Prefix>${xml(prefix)}</Prefix><IsTruncated>false</IsTruncated>` +
        ids.map(id => `<Version><Key>${xml(prefix)}</Key><VersionId>${xml(id)}</VersionId><IsLatest>${id === current}</IsLatest></Version>`).join(""));
    }
    if (key.startsWith(`${managed}/locks/`)) {
      headers.set("authorization", auth);
      const response = await conditionalBlobLock(locks, new Request(url, { method, headers, ...(method === "PUT" ? { body } : {}) }));
      res.writeHead(response.status, Object.fromEntries(response.headers)).end();
      return;
    }
    const current = objects.get(key);
    const currentId = currentIds.get(key) ?? faults.versionId;
    if (method === "PUT") {
      if (ifMatch ? !current || etag(current) !== ifMatch : current) return reject(412);
      if (catalog.test(key) && faults.versioning !== "Suspended") {
        if (current && currentId) versions.set(`${key}?versionId=${currentId}`, current);
        const id = `snapshot+${++serial}/=`;
        currentIds.set(key, id);
        res.setHeader("x-amz-version-id", id);
      }
      objects.set(key, body);
      if (faults.loseResponse?.(request)) return reject(504);
      res.writeHead(200, { etag: etag(body) }).end();
      return;
    }
    if (method === "DELETE" && catalog.test(key) && versionId && versionId !== currentId) {
      versions.delete(`${key}?versionId=${versionId}`);
      return res.writeHead(204).end();
    }
    if (method !== "GET" && method !== "HEAD") return reject(405);
    const bytes = versionId && versionId !== currentId ? versions.get(`${key}?versionId=${versionId}`) : current;
    if (!bytes) return reject(404);
    const id = versionId ?? currentId;
    if (id) res.setHeader("x-amz-version-id", id);
    res.setHeader("etag", etag(bytes));
    if (method === "GET" && faults.interruptRead?.(request)) {
      res.writeHead(200, { "content-length": bytes.length, connection: "close" });
      res.write(bytes.subarray(0, bytes.length >>> 1), () => res.destroy());
      return;
    }
    res.writeHead(200, { "content-length": bytes.length }).end(method === "HEAD" ? undefined : bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local endpoint");
  const endpoint = `http://127.0.0.1:${address.port}`;
  function machine(hostId: string, writable: boolean, sources = ["asus", "e14"]) {
    const options = { hostId, packageRemote: { sources, ...(writable ? { receiverCredentials } : {}) },
      blobRemote: { endpoint, credentials: writable ? credentials : receiverCredentials, managedStore: "managed",
        stores: { managed: { bucket: "wpkg-test", prefix: "isolated/wpkg-blobs" }, photos: { bucket: "wpkg-test", prefix: "isolated/photos" } },
        fspBackends: { rustfs: "photos" } } };
    const fixture = portableFixture(options);
    const env = { ...fixture.env,
      WPKG_FIXTURE_WRITER: writable ? identities.writer.accessKeyId : undefined,
      WPKG_FIXTURE_WRITER_SECRET: writable ? identities.writer.secretAccessKey : undefined,
      WPKG_FIXTURE_READER: identities.reader.accessKeyId, WPKG_FIXTURE_READER_SECRET: identities.reader.secretAccessKey };
    async function runRemote(cwd: string, args: string[], exit: WpkgExitCode = 0) {
      const proc = Bun.spawn([process.execPath, cli, ...args, "--config", fixture.config, "--json"], { cwd, env, stdout: "pipe", stderr: "pipe" });
      const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(stdout + stderr).not.toMatch(/fixture-(read|write)-(key|secret)|Credential=|Signature=/);
      expect(code, `${args.join(" ")}\n${stdout}\n${stderr}`).toBe(exit);
      const result = CliEnvelopeSchema.parse(JSON.parse(stdout));
      expect(result.exitCode).toBe(exit);
      return result;
    }
    function pin(dir: string, pkgId: string) {
      const { recordId } = z.object({ recordId: z.string() }).parse(fixture.run(dir,
        ["pkg", "verify", pkgId, "--writers-stopped", "--writeback-drained", "--direct-verified"]).data);
      return [pkgId, recordId] as const;
    }
    return { ...fixture, env, options, runRemote, pin };
  }
  const disconnect = () => { server.close(); server.closeAllConnections(); };
  return { machine, objects, versions, requests, faults, disconnect, [Symbol.dispose]: disconnect };
}
