import { test, expect } from "bun:test";
import path from "node:path";
import fs from "node:fs";
import { portableFixture, snapshot } from "./fixtures/portable.ts";
import { DeliverResultSchema } from "../src/schemas/delivery.ts";

test("sync requires an explicit host and keeps existing Project decisions off limits to the executor", () => {
  using f = portableFixture();
  const dir = f.create("local");
  const raw = f.ingest(dir);
  const build = f.seal(dir, "result", raw.pkgId, "wind.csv");
  const qa = f.seal(dir, "check", build.pkgId, "value.txt", "verify");
  const { folderName } = DeliverResultSchema.parse(f.run(dir, ["project", "deliver", build.pkgId, "--slug", "result"]).data);
  const before = snapshot(path.dirname(dir));
  const sync = { defaultRoot: f.root, projectSync: { authority: "asus", root: path.join(f.tmp, "nas") } };
  fs.writeFileSync(f.config, JSON.stringify(sync));
  expect(f.run(dir, ["project", "retitle", build.pkgId, "Lost"], 2).error?.code).toBe("PROJECT_HOST_REQUIRED");
  fs.writeFileSync(f.config, JSON.stringify({ ...sync, hostId: "e14" }));
  for (const args of [
    ["retitle", build.pkgId, "New title"], ["retitle", `delivery:${folderName}`, "Changed"],
    ["deliver", build.pkgId, "--slug", "other"], ["deliver", "attach-verify", folderName, qa.pkgId, "--name", "review"],
    ["deliver", "cancel", folderName, "--reason", "Unauthorized"], ["deliver", "pack", folderName],
    ["slot", "set", "baseline", build.pkgId, "--note", "Unauthorized"],
  ]) expect(f.run(dir, ["project", ...args], 3).error?.code).toBe("PROJECT_AUTHORITY_REQUIRED");
  expect(snapshot(path.dirname(dir))).toEqual(before);
  expect(fs.existsSync(sync.projectSync.root)).toBe(false);
}, 60000);
