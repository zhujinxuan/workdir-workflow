import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { CliEnvelopeSchema, type CliEnvelope, type WpkgExitCode } from "../src/schemas/cli.ts";
import {
  AttachVerifyResultSchema,
  CancelDeliveryResultSchema,
  DeliverResultSchema,
  DeliveryYamlSchema,
  DispatchResultSchema,
  PackDeliveryResultSchema,
  type DeliverResult,
} from "../src/schemas/delivery.ts";
import { DraftCreateResultSchema, SealResultSchema, type SealResult } from "../src/schemas/draft.ts";
import { PackageManifestSchema } from "../src/schemas/package.ts";
import { TimelineSchema } from "../src/schemas/viewer.ts";
import { startViewer } from "../src/viewer/server.ts";

const cli = path.join(import.meta.dir, "..", "src", "cli", "wpkg.ts");
const payload = "actual bytes for the recipient\n";

interface Fixture {
  readonly build: SealResult;
  readonly delivery: DeliverResult;
  readonly sealVerify: () => SealResult;
  readonly pack: (...flags: string[]) => string[];
  readonly dispatch: (recipient: string, ...flags: string[]) => string[];
  readonly project: (args: string[], exit?: WpkgExitCode, preload?: string) => CliEnvelope;
  readonly concurrently: (args: string[][]) => Promise<CliEnvelope[]>;
  readonly ledger: () => string;
  readonly projectDir: string;
}

function setup(root: string): Fixture {
  const workdirs = path.join(root, "workdirs");
  fs.mkdirSync(workdirs);
  const config = path.join(root, "config.json");
  fs.writeFileSync(config, JSON.stringify({ defaultRoot: workdirs }));
  const cmd = (args: string[], preload?: string) => [
    process.execPath, ...(preload === undefined ? [] : ["--preload", preload]),
    cli, ...args, "--config", config, "--json",
  ];
  const options = { cwd: root, stdout: "pipe", stderr: "pipe" } as const;
  const decode = (status: number, stdout: string, stderr: string, expected: WpkgExitCode) => {
    if (status !== expected) throw new Error(`Expected exit ${expected}, got ${status}: ${stdout}\n${stderr}`);
    const result = CliEnvelopeSchema.parse(JSON.parse(stdout));
    expect(result.exitCode).toBe(expected);
    return result;
  };
  const run = (args: string[], exit: WpkgExitCode = 0, preload?: string) => {
    const result = Bun.spawnSync(cmd(args, preload), options);
    return decode(result.exitCode, result.stdout.toString(), result.stderr.toString(), exit);
  };
  const projectArgs = (args: string[]) => ["project", ...args, "--project", "fixture"];
  const project = (args: string[], exit: WpkgExitCode = 0, preload?: string) => run(projectArgs(args), exit, preload);
  const concurrently = async (args: string[][]) => {
    const procs = args.map((arg) => Bun.spawn(cmd(projectArgs(arg)), options));
    return Promise.all(procs.map(async (proc) => {
      const [status, stdout, stderr] = await Promise.all([
        proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
      ]);
      return decode(status, stdout, stderr, 0);
    }));
  };
  run(["case", "new", "source", "--project", "fixture"]);
  const projectDir = path.join(workdirs, "fixture");
  const [caseFolder] = fs.readdirSync(projectDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (caseFolder === undefined) throw new Error("Case was not created");
  const caseDir = path.join(projectDir, caseFolder.name);
  const seal = (slug: string, role: "build" | "verify", inputs: Record<string, { pkg: string }> = {}) => {
    const draft = DraftCreateResultSchema.parse(run([
      "pkg", "draft", "new", slug, "--case", caseDir, "--role", role, "--mode", "scripted",
    ]).data);
    fs.writeFileSync(path.join(draft.draftDir, "scripts", "run.ts"), `
      import fs from "node:fs";
      import path from "node:path";
      const context = JSON.parse(fs.readFileSync(process.env.V5_CONTEXT, "utf8"));
      fs.writeFileSync(path.join(context.out_dir, "report.txt"), ${JSON.stringify(payload)});
    `);
    fs.writeFileSync(path.join(draft.draftDir, "spec.yaml"), YAML.stringify({
      schema: "workdir-pkg-spec/v5", role, inputs, params: {},
      impl: { mode: "scripted", runtime: { kind: "system", name: "bun", version: "1.x" }, entrypoint: ["bun", "scripts/run.ts"] },
    }));
    return SealResultSchema.parse(run(["pkg", "seal", draft.draftId, "--case", caseDir]).data);
  };
  const build = seal("report", "build");
  const sealVerify = () => seal("qa", "verify", { target: { pkg: build.pkgId } });
  const delivery = DeliverResultSchema.parse(project([
    "deliver", "create", build.pkgId, "--slug", "bundle", "--title", "Recipient report",
  ]).data);
  const pack = (...flags: string[]) => ["deliver", "pack", delivery.folderName, ...flags];
  const dispatch = (recipient: string, ...flags: string[]) => [
    "dispatch", delivery.folderName, "--channel", "email", "--recipient", recipient, "--operator", "Analyst", ...flags,
  ];
  const ledger = () => fs.readFileSync(delivery.deliveryYamlPath, "utf8");
  return { build, delivery, sealVerify, pack, dispatch, project, concurrently, ledger, projectDir };
}

async function withFixture(perform: (fixture: Fixture, root: string) => void | Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wpkg-delivery-review-"));
  try {
    await perform(setup(root), root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("Delivery cancel marks an unsent ledger without changing its existing facts", async () => {
  await withFixture(({ delivery, project, ledger }) => {
    const before = DeliveryYamlSchema.parse(YAML.parse(ledger()));
    expect(before.do_not_send).toBeUndefined();
    const reason = "旧试打包，不发送";
    const result = CancelDeliveryResultSchema.parse(project([
      "deliver", "cancel", delivery.folderName, "--reason", reason,
    ]).data);
    const after = DeliveryYamlSchema.parse(YAML.parse(ledger()));

    expect(after).toEqual({
      ...before,
      do_not_send: { marked_at: expect.stringMatching(/Z$/), reason },
    });
    const expected = {
      projectDir: delivery.projectDir, folderName: delivery.folderName, deliveryDir: delivery.deliveryDir,
      delivery: after,
    };
    expect(result).toEqual<typeof expected>(expected);
  });
});

test("Delivery cancel refuses an already-dispatched Delivery without changing its ledger", async () => {
  await withFixture(({ delivery, dispatch, project, ledger }) => {
    project(dispatch("Review"));
    const dispatched = ledger();

    const result = project(["deliver", "cancel", delivery.folderName, "--reason", "Too late"], 3);
    expect(result.error).toMatchObject({
      code: "DELIVERY_ALREADY_DISPATCHED",
      message: expect.stringContaining("Cannot mark an already-dispatched Delivery as do-not-send"),
    });
    expect(ledger()).toBe(dispatched);
  });
});

test("Delivery cancel is permanent and blocks Dispatch and Pack without archive side effects", async () => {
  await withFixture(({ delivery, dispatch, pack, project, ledger }, root) => {
    const cancel = ["deliver", "cancel", `delivery:${delivery.folderName}`, "--reason"];
    project([...cancel, "Abandoned review"]);
    const cancelled = ledger();
    const external = path.join(root, "external", "bundle.zip");

    expect(project([...cancel, "A different reason"], 3).error?.code).toBe("DELIVERY_DO_NOT_SEND");
    expect(project(dispatch("Review"), 3).error?.code).toBe("DELIVERY_DO_NOT_SEND");
    expect(project(dispatch("Review", "--bundle", "missing.zip"), 3).error?.code).toBe("DELIVERY_DO_NOT_SEND");
    expect(project(pack(), 3).error?.code).toBe("DELIVERY_DO_NOT_SEND");
    expect(project(pack("--dest", external), 3).error?.code).toBe("DELIVERY_DO_NOT_SEND");
    expect(fs.existsSync(path.join(delivery.deliveryDir, "outbound"))).toBe(false);
    expect(fs.existsSync(path.dirname(external))).toBe(false);
    expect(ledger()).toBe(cancelled);
  });
});

test("Delivery cancel, Dispatch, and Pack use the same Delivery lock", async () => {
  await withFixture(({ delivery, dispatch, pack, project, ledger }) => {
    const before = ledger();
    fs.mkdirSync(path.join(delivery.deliveryDir, ".delivery.lock"));
    const cancel = ["deliver", "cancel", delivery.folderName, "--reason", "Abandoned review"];

    for (const args of [cancel, dispatch("Review"), pack()]) {
      expect(project(args, 3).error?.code).toBe("REAL_PATH_CONFLICT");
    }
    expect(ledger()).toBe(before);
    expect(fs.existsSync(path.join(delivery.deliveryDir, "outbound"))).toBe(false);
  });
});

test("Delivery cancel refuses a blank reason or a malformed cancellation record", async () => {
  await withFixture(({ delivery, project, ledger }) => {
    const cancel = ["deliver", "cancel", delivery.folderName, "--reason"];
    const before = ledger();
    expect(project([...cancel, "   "], 2).error?.code).toBe("INVALID_USAGE");
    expect(ledger()).toBe(before);

    const malformed = YAML.stringify({
      ...DeliveryYamlSchema.parse(YAML.parse(before)),
      do_not_send: { marked_at: "2026-12-06T14:00:00Z", reason: "Abandoned review", unexpected: true },
    });
    fs.writeFileSync(delivery.deliveryYamlPath, malformed);
    expect(project([...cancel, "Valid reason"], 4).error?.code).toBe("INVALID_DELIVERY_YAML");
    expect(ledger()).toBe(malformed);
  });
});

test("Delivery rejects a ledger that records both do-not-send and an actual Dispatch", async () => {
  await withFixture(({ delivery, dispatch, project, ledger }) => {
    project(dispatch("Review"));
    const contradictory = YAML.stringify({
      ...DeliveryYamlSchema.parse(YAML.parse(ledger())),
      do_not_send: { marked_at: "2026-12-06T14:00:00Z", reason: "Abandoned review" },
    });
    fs.writeFileSync(delivery.deliveryYamlPath, contradictory);

    const result = project(["deliver", "cancel", delivery.folderName, "--reason", "Second review"], 4);
    expect(result.error?.code).toBe("INVALID_DELIVERY_YAML");
    expect(ledger()).toBe(contradictory);
  });
});

test("Failed Verify ledger publication rolls back only the new Link and permits a retry", async () => {
  await withFixture(({ delivery, sealVerify, project, ledger }, root) => {
    const verify = sealVerify();
    const verificationDir = path.join(delivery.deliveryDir, "verification");
    const verificationLink = path.join(verificationDir, "qa");
    const attach = ["deliver", "attach-verify", delivery.folderName, verify.pkgId, "--name", "qa"];
    const originalLedger = ledger();

    fs.mkdirSync(verificationLink, { recursive: true });
    fs.writeFileSync(path.join(verificationLink, "keep.txt"), "real directory");
    expect(project(attach, 3).error?.code).toBe("REAL_PATH_CONFLICT");
    expect(fs.readFileSync(path.join(verificationLink, "keep.txt"), "utf8")).toBe("real directory");
    expect(ledger()).toBe(originalLedger);
    fs.rmSync(verificationLink, { recursive: true });

    const substituteDirectory = path.join(root, "substitute-directory");
    const preload = path.join(root, "reject-delivery-rename.mjs");
    fs.writeFileSync(preload, `
      import fs from "node:fs";
      import path from "node:path";
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (path.basename(String(to)) === "delivery.yaml") {
          if (!fs.lstatSync(${JSON.stringify(verificationLink)}).isSymbolicLink()) {
            throw new Error("Verify Link was not present at publication");
          }
          if (fs.existsSync(${JSON.stringify(substituteDirectory)})) {
            const link = ${JSON.stringify(verificationLink)};
            if (process.platform === "win32") fs.rmdirSync(link);
            else fs.unlinkSync(link);
            fs.mkdirSync(link);
          }
          throw Object.assign(new Error("injected ledger publication failure"), { code: "EACCES" });
        }
        return rename(from, to);
      };
    `);
    const failed = project(attach, 4, preload);
    expect(failed.error).toMatchObject({ code: "YAML_WRITE_ERROR", message: expect.stringContaining("injected ledger publication failure") });
    expect(ledger()).toBe(originalLedger);
    expect(fs.lstatSync(verificationLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readdirSync(delivery.deliveryDir).filter((name) => name.startsWith(".delivery.yaml.tmp."))).toEqual([]);

    fs.writeFileSync(substituteDirectory, "");
    const replaced = project(attach, 4, preload);
    expect(replaced.error).toMatchObject({ code: "YAML_WRITE_ERROR", message: expect.stringContaining("Verify Link rollback failed") });
    expect(ledger()).toBe(originalLedger);
    expect(fs.lstatSync(verificationLink).isDirectory()).toBe(true);
    fs.rmdirSync(verificationLink);

    const retry = AttachVerifyResultSchema.parse(project(attach).data);
    expect(retry.verificationLink).toBe(verificationLink);
    expect(fs.readFileSync(path.join(verificationLink, "report.txt"), "utf8")).toBe(payload);
    expect(DeliveryYamlSchema.parse(YAML.parse(ledger())).verifications).toEqual([
      expect.objectContaining({ name: "qa", pkg_id: verify.pkgId }),
    ]);
  });
});

test("an empty Dispatch bundle is a usage error in both output modes", async () => {
  await withFixture(({ dispatch, project, ledger }, root) => {
    const before = ledger();
    const args = dispatch("Review", "--bundle", "");
    const json = project(args, 2);
    expect(json.error?.code).toBe("INVALID_USAGE");
    const human = Bun.spawnSync([
      process.execPath, cli, "project", ...args, "--project", "fixture", "--config", path.join(root, "config.json"),
    ], { cwd: root, stdout: "pipe", stderr: "pipe" });
    expect(human.exitCode).toBe(2);
    expect(human.stderr.toString()).toBe(`error [INVALID_USAGE]: ${json.error?.message}\n`);
    expect(ledger()).toBe(before);
  });
});

test("Delivery create reports a missing Build Link target as a precondition in both output modes", async () => {
  await withFixture(({ build, project, delivery }, root) => {
    const output = path.join(build.storeDir, "out");
    fs.renameSync(output, path.join(build.storeDir, "unavailable"));
    const args = ["deliver", "create", build.pkgId, "--slug", "missing-out"];
    const json = project(args, 3);
    expect(json.error).toMatchObject({ code: "LINK_TARGET_MISSING", details: { targetPath: output } });
    const human = Bun.spawnSync([
      process.execPath, cli, "project", ...args, "--project", "fixture", "--config", path.join(root, "config.json"),
    ], { cwd: root, stdout: "pipe", stderr: "pipe" });
    expect(human.exitCode).toBe(3);
    expect(human.stderr.toString()).toBe(`error [LINK_TARGET_MISSING]: ${json.error?.message}\n`);
    expect(fs.readdirSync(path.dirname(delivery.deliveryDir))).toEqual([delivery.folderName]);
  });
});

test("Pack publishes complete archives without hardlinks and refuses a destination created after preflight", async () => {
  await withFixture(({ pack, project, ledger }, root) => {
    const portableDir = path.join(root, "portable");
    const collisionDir = path.join(root, "collision");
    fs.mkdirSync(collisionDir);
    const dest = path.join(portableDir, "便携.zip");
    const competing = path.join(collisionDir, "bundle.zip");
    const preload = path.join(root, "portable-filesystem.mjs");
    fs.writeFileSync(preload, `
      import fs from "node:fs";
      import path from "node:path";
      fs.linkSync = () => {
        throw Object.assign(new Error("injected hardlink rejection"), { code: "ENOTSUP" });
      };
      const mkdtemp = fs.mkdtempSync;
      fs.mkdtempSync = (prefix, ...options) => {
        const staged = mkdtemp(prefix, ...options);
        if (path.dirname(String(prefix)) === ${JSON.stringify(fs.realpathSync.native(collisionDir))}) {
          fs.writeFileSync(${JSON.stringify(competing)}, "competing writer's archive", { flag: "wx" });
        }
        return staged;
      };
    `);
    const originalLedger = ledger();
    const archive = PackDeliveryResultSchema.parse(project(pack("--dest", dest), 0, preload).data);
    expect(archive.bundleSha256).toBe(`sha256:${createHash("sha256").update(fs.readFileSync(dest)).digest("hex")}`);
    const unpack = Bun.spawnSync(["7z", "x", "-so", dest, "deliverable/report.txt"]);
    expect(unpack.exitCode).toBe(0);
    expect(unpack.stdout.toString()).toBe(payload);
    expect(fs.readdirSync(portableDir)).toEqual([path.basename(dest)]);

    expect(project(pack("--dest", competing), 3, preload).error?.code).toBe("PACK_DESTINATION_EXISTS");
    expect(fs.readFileSync(competing, "utf8")).toBe("competing writer's archive");
    expect(fs.readdirSync(collisionDir)).toEqual([path.basename(competing)]);
    expect(ledger()).toBe(originalLedger);
  });
});

for (const role of ["Build", "Verify"] as const) {
  test(`Pack refuses a frozen ${role} source before creating the Delivery lock`, async () => {
    await withFixture(({ build, delivery, sealVerify, pack, project, ledger }) => {
      let source = build;
      if (role === "Verify") {
        source = sealVerify();
        project(["deliver", "attach-verify", delivery.folderName, source.pkgId, "--name", "qa"]);
      }
      const lock = path.join(delivery.deliveryDir, ".delivery.lock");
      fs.rmSync(lock, { force: true });
      const originalLedger = ledger();
      const marker = path.join(source.storeDir, "workdir-dag.yaml");
      fs.writeFileSync(marker, "schema: v4\n");

      expect(project(pack(...(role === "Verify" ? ["--include-verify"] : [])), 2).error?.code)
        .toBe("FROZEN_V1_V4_WORKTREE");
      expect(fs.existsSync(lock)).toBe(false);
      expect(fs.existsSync(path.join(delivery.deliveryDir, "outbound"))).toBe(false);
      expect(ledger()).toBe(originalLedger);
    });
  });
}

test("Pack refuses destinations that could write Store or Project evidence, including linked ancestors", async () => {
  await withFixture(({ build, delivery, pack, project, ledger }, root) => {
    const originalLedger = ledger();
    const artifact = path.join(build.storeDir, "out", "report.txt");
    const missingArtifact = path.join(delivery.deliverableLink, "nested", "archive.zip");
    const alias = path.join(root, "project-alias");
    const linkKind = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(delivery.deliveryDir, alias, linkKind);
    const missingEvidence = path.join(alias, "receipt.zip");
    for (const dest of [artifact, delivery.deliveryYamlPath, missingArtifact, missingEvidence]) {
      expect(project(pack("--dest", dest), 3).error?.code).toBe("PACK_DESTINATION_PROTECTED");
    }
    expect(fs.readFileSync(artifact, "utf8")).toBe(payload);
    expect(ledger()).toBe(originalLedger);
    expect(fs.existsSync(path.dirname(missingArtifact))).toBe(false);
    expect(fs.existsSync(missingEvidence)).toBe(false);

    fs.symlinkSync(path.dirname(artifact), path.join(delivery.deliveryDir, "outbound"), linkKind);
    expect(project(pack(), 3).error?.code).toBe("PACK_DESTINATION_PROTECTED");
    expect(fs.readdirSync(path.dirname(artifact))).toEqual(["report.txt"]);

    const external = path.join(root, "outside.zip");
    fs.writeFileSync(external, "prior evidence");
    expect(project(pack("--dest", external), 3).error?.code).toBe("PACK_DESTINATION_EXISTS");
    expect(fs.readFileSync(external, "utf8")).toBe("prior evidence");
    const exportPath = path.join(root, "external", "new-bundle.zip");
    const archive = PackDeliveryResultSchema.parse(project(pack("--dest", exportPath)).data);
    const unpack = Bun.spawnSync(["7z", "x", "-so", archive.bundleAbsPath, "deliverable/report.txt"]);
    expect(unpack.exitCode).toBe(0);
    expect(unpack.stdout.toString()).toBe(payload);
    expect(archive.fileCount).toBe(1);
    expect(ledger()).toBe(originalLedger);
  });
});

test("Only explicit dispatches append send facts; packed bytes and existing receipts are never overwritten", async () => {
  await withFixture(async ({ delivery, pack, dispatch, project, concurrently, ledger }, root) => {
    const originalLedger = ledger();
    project(pack("--channel", "email", "--recipient", "Someone", "--operator", "Analyst"), 2);
    expect(ledger()).toBe(originalLedger);
    const bundle = PackDeliveryResultSchema.parse(project(pack()).data);
    const bytes = fs.readFileSync(bundle.bundleAbsPath);
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    expect(bundle.bundleSha256).toBe(digest);
    expect(ledger()).toBe(originalLedger);

    expect(project(dispatch("No archive", "--include-verify"), 2).error?.code).toBe("INVALID_USAGE");
    expect(project(dispatch("Missing archive", "--bundle", "missing.zip"), 3).error?.code).toBe("BUNDLE_NOT_FOUND");
    expect(project(dispatch("Not an archive", "--bundle", delivery.deliveryYamlPath), 3).error?.code).toBe("BUNDLE_NOT_ARCHIVE");
    const frozen = path.join(root, "frozen-send");
    fs.mkdirSync(frozen);
    fs.writeFileSync(path.join(frozen, "workdir-dag.yaml"), "schema: v4\n");
    fs.writeFileSync(path.join(frozen, "sent.zip"), bytes);
    const alias = path.join(root, "send-alias");
    fs.symlinkSync(frozen, alias, process.platform === "win32" ? "junction" : "dir");
    for (const directory of [frozen, alias]) {
      expect(project(dispatch("Frozen archive", "--bundle", path.join(directory, "sent.zip")), 2).error?.code)
        .toBe("FROZEN_V1_V4_WORKTREE");
    }
    expect(ledger()).toBe(originalLedger);
    const first = DispatchResultSchema.parse(project(dispatch("Original co-op", "--bundle", bundle.bundleAbsPath)).data);
    expect(first.dispatch).toMatchObject({ id: "d01", bundle_file: bundle.bundleFile, bundle_sha256: digest, included_verify: false });
    expect(project(dispatch("Contradictory evidence", "--bundle", bundle.bundleAbsPath, "--include-verify"), 3).error?.code)
      .toBe("BUNDLE_FACT_MISMATCH");

    const simultaneous = await concurrently([
      dispatch("North team"),
      dispatch("South team"),
      ["retitle", `delivery:${delivery.folderName}`, "New display title"],
    ]);
    const newRecords = simultaneous.slice(0, 2).map((result) => DispatchResultSchema.parse(result.data).dispatch);
    expect(newRecords.map((entry) => entry.id).sort()).toEqual(["d02", "d03"]);
    const ledgerAfterSends = ledger();
    const parsed = DeliveryYamlSchema.parse(YAML.parse(ledgerAfterSends));
    expect(parsed.title).toBe("New display title");
    expect(parsed.dispatches).toEqual([first.dispatch, ...newRecords.sort((a, b) => a.id.localeCompare(b.id))]);

    project(pack("--dispatch-id", "d01"), 2);
    expect(project(pack(), 3).error?.code).toBe("PACK_DESTINATION_EXISTS");
    expect(fs.readFileSync(bundle.bundleAbsPath)).toEqual(bytes);
    fs.appendFileSync(bundle.bundleAbsPath, "different bytes");
    expect(project(dispatch("Changed archive", "--bundle", bundle.bundleAbsPath), 3).error?.code).toBe("BUNDLE_FACT_MISMATCH");
    expect(ledger()).toBe(ledgerAfterSends);
    fs.rmSync(bundle.bundleAbsPath);
    expect(project(pack(), 3).error?.code).toBe("PACK_DESTINATION_RECORDED");
    expect(fs.existsSync(bundle.bundleAbsPath)).toBe(false);
    expect(ledger()).toBe(ledgerAfterSends);
  });
});

test("Repair Links refuses a manifest with a correct claimed ID but different identity", async () => {
  await withFixture(({ build, delivery, project }) => {
    const manifestPath = path.join(build.storeDir, "manifest.json");
    const original = fs.readFileSync(manifestPath, "utf8");
    const manifest = PackageManifestSchema.parse(JSON.parse(original));
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, identity: { ...manifest.identity, params: { fabricated: true } } }));
    if (process.platform === "win32") fs.rmdirSync(delivery.deliverableLink);
    else fs.unlinkSync(delivery.deliverableLink);

    expect(project(["repair-links"], 3).error?.code).toBe("LINK_TARGET_MISMATCH");
    expect(fs.existsSync(delivery.deliverableLink)).toBe(false);
    fs.writeFileSync(manifestPath, original);
    project(["repair-links"]);
    expect(fs.readFileSync(path.join(delivery.deliverableLink, "report.txt"), "utf8")).toBe(payload);

    if (process.platform === "win32") fs.rmdirSync(delivery.deliverableLink);
    else fs.unlinkSync(delivery.deliverableLink);
    const frozen = path.join(path.dirname(build.storeDir), "frozen");
    fs.mkdirSync(frozen);
    fs.writeFileSync(path.join(frozen, "workdir-dag.yaml"), "schema: v4\n");
    fs.symlinkSync(frozen, delivery.deliverableLink, process.platform === "win32" ? "junction" : "dir");
    expect(project(["repair-links"], 2).error?.code).toBe("FROZEN_V1_V4_WORKTREE");
    expect(fs.realpathSync(delivery.deliverableLink)).toBe(fs.realpathSync(frozen));
  });
});

test("Viewer still shows authored timeline chapters and links them to Deliveries", async () => {
  await withFixture(async ({ delivery, projectDir }) => {
    const directory = path.join(projectDir, "registry");
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, "timeline.md");
    const story = [
      "\uFEFF## 2026-10 — Design accepted",
      `[Recipient report](../deliveries/${delivery.folderName})`,
      "```md", "## 2026-10-07 — Sample heading", "```", "",
      "## 2026-11-12 — Field handoff", "Field team received the report.",
    ].join("\r\n");
    fs.writeFileSync(file, story);
    const { server, entryUrl } = startViewer({ projectDir, port: 0 });
    try {
      const response = await fetch(new URL(`/api${entryUrl.pathname}timeline`, entryUrl));
      expect(response.status).toBe(200);
      const timeline = TimelineSchema.parse(await response.json());
      expect(timeline.chapters.map(({ title, deliveryRefs }) => [title, deliveryRefs])).toEqual([
        ["Design accepted", [delivery.folderName]], ["Field handoff", []],
      ]);
      expect(timeline.deliveries[0]?.chapterLines).toEqual([1]);
      expect(fs.readFileSync(file, "utf8")).toBe(story);
    } finally {
      await server.stop(true);
    }
  });
});
