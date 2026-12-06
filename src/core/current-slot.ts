import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/cli.ts";
import { SlotSlugSchema, SlotYamlSchema, type SlotYaml } from "../schemas/delivery.ts";
import { WpkgError } from "./exit.ts";
import { withFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { createDirectoryLink, removeDirectoryLink, type CreateLinkOptions } from "./links.ts";
import { publishDirectoryPointer } from "./native-filesystem.ts";

interface SlotStorage {
  readonly dir: string;
  readonly kind: "static" | "relative" | "junction";
  readonly moved: boolean;
}

function generationPrefix(slotDir: string): string {
  return `.wpkg-slot-${path.basename(slotDir)}-`;
}

/** Pin one locally owned generation without following the public link. A moved junction
 * still names its exact committed generation; its original absolute path is never followed. */
export function resolveSlotStorage(slotDir: string): SlotStorage | undefined {
  const currentDir = path.dirname(slotDir);
  if (!SlotSlugSchema.safeParse(path.basename(slotDir)).success ||
      !fs.lstatSync(path.dirname(currentDir), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(currentDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const entry = fs.lstatSync(slotDir, { throwIfNoEntry: false });
  if (entry?.isDirectory()) return { dir: slotDir, kind: "static", moved: false };
  if (!entry?.isSymbolicLink()) return undefined;
  const raw = fs.readlinkSync(slotDir);
  const written = process.platform === "win32"
    ? raw.replace(/^(?:\\\\\?\\|\\\?\?\\)UNC\\/i, "\\\\").replace(/^(?:\\\\\?\\|\\\?\?\\)/, "")
    : raw;
  const name = path.basename(written);
  const prefix = generationPrefix(slotDir);
  if (!name.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(name.slice(prefix.length))) return undefined;
  const dir = path.join(currentDir, name);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  if (written === name) return { dir, kind: "relative", moved: false };
  if (process.platform === "win32" && path.isAbsolute(written)) {
    const expected = path.join(fs.realpathSync(currentDir), name);
    return { dir, kind: "junction", moved: path.relative(written, expected) !== "" };
  }
  return undefined;
}

export function readSlotYaml(slotYamlPath: string): SlotYaml {
  if (!fs.lstatSync(slotYamlPath, { throwIfNoEntry: false })?.isFile()) {
    throw new WpkgError(EXIT_PRECONDITION, "SLOT_NOT_FOUND", `Expected an ordinary slot.yaml file at '${slotYamlPath}'.`, { slotYamlPath });
  }
  let rawYaml: unknown;
  try {
    rawYaml = YAML.parse(fs.readFileSync(slotYamlPath, "utf8"));
  } catch (error) {
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "SLOT_YAML_CORRUPT", `Cannot read slot.yaml at '${slotYamlPath}': ${error instanceof Error ? error.message : String(error)}`, { slotYamlPath });
  }
  const parsed = SlotYamlSchema.safeParse(rawYaml);
  if (!parsed.success) {
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "INVALID_SLOT_YAML", `Invalid slot.yaml at '${slotYamlPath}': ${parsed.error.message}`, { slotYamlPath, issues: parsed.error.issues });
  }
  return parsed.data;
}

export function readSlotSnapshot(slotDir: string, storage = resolveSlotStorage(slotDir)) {
  if (storage === undefined) return undefined;
  const slotYamlPath = path.join(storage.dir, "slot.yaml");
  if (storage.kind === "static" && !fs.existsSync(slotYamlPath)) return undefined;
  const slotData = readSlotYaml(slotYamlPath);
  if (slotData.slot !== path.basename(slotDir)) {
    throw new WpkgError(EXIT_IO_OR_CORRUPT, "SLOT_NAME_MISMATCH", `Slot name in '${storage.dir}' does not match '${slotDir}'.`, { slotDir, slotYamlPath });
  }
  return { storage, slotData };
}

export function withSlotWriter<T>(slotDir: string, cwd: string, run: () => T): T {
  const currentDir = path.dirname(slotDir);
  const registryDir = path.dirname(currentDir);
  const lockPath = path.join(currentDir, `.wpkg-slot-${path.basename(slotDir)}.lock`);
  assertNotFrozenLegacy([slotDir, lockPath], cwd);
  for (const dir of [registryDir, currentDir]) {
    const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (entry === undefined) {
      try {
        fs.mkdirSync(dir);
      } catch (error) {
        if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) throw error;
      }
    }
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new WpkgError(EXIT_PRECONDITION, "REAL_PATH_CONFLICT", `Refused: expected an ordinary Current Slot container, not a Link or file: '${dir}'.`, { dir });
    }
  }
  return withFileLock(lockPath, run);
}

export function assertReplaceableSlot(slotDir: string, prior: SlotStorage | undefined): void {
  if (prior?.kind === "static" || (prior === undefined && fs.lstatSync(slotDir, { throwIfNoEntry: false }) !== undefined)) {
    throw new WpkgError(EXIT_PRECONDITION, "REAL_PATH_CONFLICT", `Refused: '${slotDir}' is not a managed Current Slot pointer. Leave it untouched and use a new slot name.`, { slotDir });
  }
}

export function publishSlotGeneration(slotDir: string, generation: string, kind: SlotStorage["kind"] | undefined, options: CreateLinkOptions): void {
  if (kind === undefined) {
    createDirectoryLink(fs.realpathSync(generation), slotDir, options);
    return;
  }
  const staged = path.join(path.dirname(slotDir), `.wpkg-slot-publish-${randomUUID()}`);
  fs.symlinkSync(kind === "junction" ? fs.realpathSync(generation) : path.basename(generation), staged, kind === "junction" ? "junction" : "dir");
  try {
    publishDirectoryPointer(staged, slotDir);
  } finally {
    // If POSIX rename consumed the staged link, this is a no-op. Do not
    // report a committed update as failed merely because cleanup was denied.
    try { removeDirectoryLink(staged); } catch { /* hidden staged pointer */ }
  }
}

export function installSlotGeneration(slotDir: string, previous: SlotStorage | undefined, slotData: SlotYaml, targetOut: string, options: CreateLinkOptions) {
  const dir = fs.mkdtempSync(path.join(path.dirname(slotDir), generationPrefix(slotDir)));
  try {
    fs.writeFileSync(path.join(dir, "slot.yaml"), YAML.stringify(slotData), { encoding: "utf8", flag: "wx" });
    const outLink = createDirectoryLink(targetOut, path.join(dir, "out"), options);
    publishSlotGeneration(slotDir, dir, previous?.kind, options);
    return outLink;
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
