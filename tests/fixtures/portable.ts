import { expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliEnvelopeSchema, type CliEnvelope, type WpkgExitCode } from "../../src/schemas/cli.ts";
import { CaseNewResultSchema } from "../../src/schemas/case.ts";
import { IngestResultSchema } from "../../src/schemas/ingest.ts";
import { DraftCreateResultSchema, SealResultSchema } from "../../src/schemas/draft.ts";

const cli = path.resolve(import.meta.dir, "../../src/cli/wpkg.ts");

export function snapshot(dir: string) {
  const entries = new Map<string, unknown>();
  function visit(file: string) {
    const stat = fs.lstatSync(file);
    entries.set(path.relative(dir, file), [stat.mode, stat.ino, stat.mtimeMs, stat.ctimeMs,
      stat.isSymbolicLink() ? fs.readlinkSync(file) : stat.isFile() ? fs.readFileSync(file) : null]);
    if (stat.isDirectory()) for (const name of fs.readdirSync(file)) visit(path.join(file, name));
  }
  visit(dir);
  return entries;
}

export interface PortableCli {
  run(cwd: string, args: string[], exit?: WpkgExitCode): CliEnvelope;
}

export function portableFixture(options: Record<string, unknown> = {}) {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "wpkg-portable-"));
  const root = path.join(tmp, "root");
  const config = path.join(tmp, "config.json");
  fs.writeFileSync(config, JSON.stringify({ defaultRoot: root, ...options }));
  const env = { ...process.env, WPKG_CONFIG: config, WPKG_MIRROR_SCAN_DIRS: "", WPKG_FORCE_JUNCTION: "" };
  function run(cwd: string, args: string[], exit: WpkgExitCode = 0, preload?: string) {
    const proc = Bun.spawnSync([process.execPath, ...(preload ? ["--preload", preload] : []), cli, ...args, "--config", config, "--json"], { cwd, env });
    expect(proc.exitCode, `${args.join(" ")}\n${proc.stdout}\n${proc.stderr}`).toBe(exit);
    const result = CliEnvelopeSchema.parse(JSON.parse(proc.stdout.toString()));
    expect(result.exitCode).toBe(exit);
    expect(result.ok).toBe(exit === 0);
    return result;
  }
  function create(slug: string, project = "sample") {
    return CaseNewResultSchema.parse(run(tmp, ["case", "new", slug, "--project", project]).data).caseDir;
  }
  function ingest(dir: string, slug = "weather", files: Record<string, string> = { "wind.csv": "8.2\n", "README.md": "# Output\r\n" }) {
    const raw = fs.mkdtempSync(path.join(tmp, "input-"));
    for (const [name, bytes] of Object.entries(files)) {
      const file = path.join(raw, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
    }
    return IngestResultSchema.parse(run(dir, ["pkg", "ingest", slug, "--from", raw]).data);
  }
  const audit = path.join(tmp, "execution.log");
  function seal(dir: string, slug: string, pkg: string, file: string, role: "build" | "verify" = "build") {
    const draft = DraftCreateResultSchema.parse(run(dir, ["pkg", "draft", "new", slug, "--role", role, "--mode", "scripted"]).data);
    fs.writeFileSync(path.join(draft.draftDir, "scripts", "sample.mjs"), `import fs from 'node:fs';
      const audit = ${JSON.stringify(audit)};
      fs.appendFileSync(audit, ${JSON.stringify(slug + "\n")});
      if (fs.existsSync(audit + '.stop')) process.exit(77);
      const ctx = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, 'utf8'));
      fs.writeFileSync(ctx.out_dir + '/value.txt', '42\\n');`);
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), JSON.stringify({
      schema: "workdir-pkg-spec/v5", role, inputs: { selected: { pkg, path: file } }, params: {},
      impl: { mode: "scripted", runtime: { kind: "system", name: "bun", version: Bun.version }, entrypoint: ["bun", "scripts/sample.mjs"] },
    }));
    return SealResultSchema.parse(run(dir, ["pkg", "seal", draft.draftId]).data);
  }
  return { tmp, root, config, env, run, create, ingest, seal, audit,
    [Symbol.dispose]() { fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}
