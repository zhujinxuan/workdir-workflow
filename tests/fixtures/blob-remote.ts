import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliEnvelope } from "../../src/schemas/cli.ts";

const ENTRY = path.resolve(import.meta.dir, "../../src/cli/wpkg.ts");
const env = { WPKG_CONFIG: undefined, WPKG_TEST_S3_ACCESS: "test-access", WPKG_TEST_S3_SECRET: "test-secret" };

interface TargetRequest {
  readonly method: string;
  readonly path: string;
}

type TargetObject = (request: Request) => Response | Promise<Response>;

export function startBlobRemoteFixture(put?: TargetObject) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wpkg-blob-remote-"));
  const configPath = path.join(dir, "wpkg.config.json");
  const objects = new Map<string, TargetObject>();
  const requests: TargetRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const requestPath = url.pathname;
      requests.push({ method: request.method, path: requestPath });
      if (request.method !== "GET" && request.method !== "HEAD" &&
          !(request.method === "PUT" && put !== undefined)) return new Response(null, { status: 405 });
      const auth = request.headers.get("authorization");
      if (!auth?.startsWith(`AWS4-HMAC-SHA256 Credential=${env.WPKG_TEST_S3_ACCESS}/`) ||
          !/Signature=[0-9a-f]{64}$/.test(auth) ||
          url.search !== (request.method === "PUT" ? "?x-id=PutObject" : "") ||
          request.headers.has("x-amz-security-token")) return new Response(null, { status: 403 });
      if (request.method === "PUT" && put !== undefined) return put(request);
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
  return {
    dir,
    config,
    configPath,
    requests,
    objects,
    setObject(requestPath: string, bytes: string | Uint8Array<ArrayBuffer>) {
      objects.set(requestPath, request => new Response(request.method === "HEAD" ? null : bytes, {
        headers: { "Content-Length": String(typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes.length) },
      }));
    },
    async run(args: readonly string[], envOverrides: Record<string, string | undefined> = {}) {
      const command = [process.execPath, ENTRY, ...args, "--json", "--config", configPath];
      const proc = Bun.spawn(command, {
        cwd: dir, env: { ...process.env, ...env, ...envOverrides }, stdout: "pipe", stderr: "pipe",
      });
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
