import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AwsV4Signer } from "aws4fetch";
import type { CliEnvelope } from "../../src/schemas/cli.ts";

const ENTRY = path.resolve(import.meta.dir, "../../src/cli/wpkg.ts");
const env = { WPKG_CONFIG: undefined, WPKG_TEST_S3_ACCESS: "test-access", WPKG_TEST_S3_SECRET: "test-secret" };

interface TargetRequest {
  readonly method: string;
  readonly path: string;
}

type TargetObject = (request: Request) => Response | Promise<Response>;

/** Model the two signed preconditions on a lock, separately from the immutable objects. */
export async function conditionalBlobLock(locks: Map<string, string>, request: Request): Promise<Response> {
  const key = new URL(request.url).pathname;
  const auth = request.headers.get("authorization") ?? "";
  if (request.method === "PUT" && request.headers.get("if-none-match") === "*" &&
      /SignedHeaders=[^,]*\bif-none-match\b/.test(auth)) {
    const owner = await request.text();
    if (!/^[0-9a-f-]{36}$/.test(owner)) return new Response(null, { status: 400 });
    if (locks.has(key)) return new Response(null, { status: 412 });
    const etag = `"${new Bun.CryptoHasher("md5").update(owner).digest("hex")}"`;
    locks.set(key, etag);
    return new Response(null, { headers: { etag } });
  }
  if (request.method === "DELETE" && /SignedHeaders=[^,]*\bif-match\b/.test(auth)) {
    if (request.headers.get("if-match") !== locks.get(key)) return new Response(null, { status: 412 });
    locks.delete(key);
    return new Response(null, { status: 204 });
  }
  return new Response(null, { status: 400 });
}

export function startBlobRemoteFixture(mutate?: TargetObject, sessionToken?: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wpkg-blob-remote-"));
  const configPath = path.join(dir, "wpkg.config.json");
  const objects = new Map<string, TargetObject>();
  const requests: TargetRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const requestPath = url.pathname;
      requests.push({ method: request.method, path: requestPath });
      if (request.method !== "GET" && request.method !== "HEAD" &&
          !((request.method === "PUT" || request.method === "DELETE") && mutate !== undefined)) return new Response(null, { status: 405 });
      const auth = request.headers.get("authorization");
      if (!auth?.startsWith(`AWS4-HMAC-SHA256 Credential=${env.WPKG_TEST_S3_ACCESS}/`) ||
          !/Signature=[0-9a-f]{64}$/.test(auth) ||
          url.search !== (request.method === "PUT" && /\/sha256\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(requestPath) ? "?x-id=PutObject" : "") ||
          (request.headers.get("x-amz-security-token") ?? undefined) !== sessionToken) return new Response(null, { status: 403 });
      if (sessionToken !== undefined) {
        const signed = /SignedHeaders=([^,]+),/.exec(auth)?.[1];
        const datetime = request.headers.get("x-amz-date");
        if (signed === undefined || datetime === null) return new Response(null, { status: 403 });
        const headers = new Headers();
        for (const name of signed.split(";")) {
          const value = request.headers.get(name);
          if (value === null) return new Response(null, { status: 403 });
          headers.set(name, value);
        }
        const signer = new AwsV4Signer({
          url: request.url, method: request.method, headers, datetime, sessionToken, allHeaders: true,
          accessKeyId: env.WPKG_TEST_S3_ACCESS, secretAccessKey: env.WPKG_TEST_S3_SECRET, region: "us-east-1", service: "s3",
        });
        if (auth !== await signer.authHeader()) return new Response(null, { status: 403 });
      }
      if (request.method !== "GET" && request.method !== "HEAD" && mutate !== undefined) return mutate(request);
      return objects.get(requestPath)?.(request) ?? new Response(null, { status: 404 });
    },
  });
  const config = {
    defaultRoot: path.join(dir, "no-workdirs"),
    blobRemote: {
      endpoint: server.url.origin,
      credentials: { accessKeyIdEnv: "WPKG_TEST_S3_ACCESS", secretAccessKeyEnv: "WPKG_TEST_S3_SECRET" },
      managedStore: "managed",
      stores: {
        managed: { bucket: "wpkg-test", prefix: "wpkg-blobs" },
        "fsp-archive": { bucket: "wpkg-test", prefix: "test-archive" },
      },
    },
  };
  writeFileSync(configPath, JSON.stringify(config));
  function spawnCli(args: readonly string[], envOverrides: Record<string, string | undefined> = {}, preload?: string) {
    const bunArgs = preload === undefined ? [] : ["--preload", preload];
    const command = [process.execPath, ...bunArgs, ENTRY, ...args, "--json", "--config", configPath];
    return Bun.spawn(command, {
      cwd: dir, env: { ...process.env, ...env, ...envOverrides }, stdout: "pipe", stderr: "pipe",
    });
  }
  return {
    dir,
    config,
    configPath,
    requests,
    objects,
    spawnCli,
    setObject(requestPath: string, bytes: string | Uint8Array<ArrayBuffer>) {
      objects.set(requestPath, request => new Response(request.method === "HEAD" ? null : bytes, {
        headers: { "Content-Length": String(typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes.length) },
      }));
    },
    async run(args: readonly string[], envOverrides: Record<string, string | undefined> = {}, preload?: string) {
      const proc = spawnCli(args, envOverrides, preload);
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
      ]);
      return { exitCode, stdout, stderr, envelope: JSON.parse(stdout) as CliEnvelope };
    },
    disconnect: () => server.stop(true),
    async close() {
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
