import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { EXIT_IO_OR_CORRUPT, EXIT_PRECONDITION } from "../schemas/cli.ts";
import { SlotSlugSchema, SlotYamlSchema, type SlotYaml } from "../schemas/delivery.ts";
import { WpkgError } from "./exit.ts";
import { withFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";
import { createDirectoryLink, readDirectoryLinkTarget, removeDirectoryLink, type CreateLinkOptions } from "./links.ts";
import { publishDirectoryPointer } from "./native-filesystem.ts";

interface SlotPointer {
  readonly name: string;
  readonly kind: "relative" | "junction";
  readonly moved: boolean;
}

type SlotStorage =
  | { readonly dir: string; readonly kind: "static"; readonly needsRepair: false }
  | {
      readonly dir: string;
      readonly kind: "managed";
      readonly needsRepair: boolean;
      readonly authority: SlotPointer;
      readonly legacy: boolean;
      readonly publicPointer: SlotPointer | undefined;
    };

const slotControlPrefix = ".wpkg-slot-";
const activeSuffix = ".active";
const generationSuffix = /^[a-zA-Z0-9]{6}$/;

function generationPrefix(slotDir: string): string {
  return `${slotControlPrefix}${path.basename(slotDir)}-`;
}

function activeSlotPath(slotDir: string): string {
  return path.join(path.dirname(slotDir), `${slotControlPrefix}${path.basename(slotDir)}${activeSuffix}`);
}

function readSlotPointer(link: string): SlotPointer | undefined {
  if (!fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
  const written = readDirectoryLinkTarget(link);
  const name = path.basename(written);
  if (written === name) return { name, kind: "relative", moved: false };
  if (process.platform === "win32" && path.isAbsolute(written)) {
    const expected = path.join(fs.realpathSync(path.dirname(link)), name);
    return { name, kind: "junction", moved: path.relative(written, expected) !== "" };
  }
  return undefined;
}

/** Read exactly the selected local generation; do not traverse either link against
 * a moved Project's old path or use creation times as commitment evidence. */
export function resolveSlotStorage(slotDir: string): SlotStorage | undefined {
  const currentDir = path.dirname(slotDir);
  if (!SlotSlugSchema.safeParse(path.basename(slotDir)).success ||
      !fs.lstatSync(path.dirname(currentDir), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(currentDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const active = activeSlotPath(slotDir);
  const activePresent = fs.lstatSync(active, { throwIfNoEntry: false }) !== undefined;
  const visible = readSlotPointer(slotDir);
  if (!activePresent && fs.lstatSync(slotDir, { throwIfNoEntry: false })?.isDirectory()) {
    return { dir: slotDir, kind: "static", needsRepair: false };
  }
  const authority = activePresent ? readSlotPointer(active) : visible;
  const prefix = generationPrefix(slotDir);
  if (authority === undefined || !authority.name.startsWith(prefix) || !generationSuffix.test(authority.name.slice(prefix.length))) return undefined;
  const dir = path.join(currentDir, authority.name);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const activeName = path.basename(active);
  const publicPointer = visible?.name === activeName || visible?.name === authority.name ? visible : undefined;
  return {
    dir,
    kind: "managed",
    authority,
    publicPointer,
    legacy: !activePresent,
    needsRepair: authority.moved || (activePresent && (publicPointer?.name !== activeName || publicPointer.moved)),
  };
}

/** Slot names remain discoverable if the public alias is missing. Only repair also
 * considers orphan names, to report missing commitment evidence explicitly. */
export function listSlotNames(currentDir: string, includeOrphans = false): string[] {
  if (!fs.lstatSync(path.dirname(currentDir), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(currentDir, { throwIfNoEntry: false })?.isDirectory()) return [];
  const names = new Set<string>();
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    let name = entry.name;
    if (name.startsWith(slotControlPrefix)) {
      if (name.endsWith(activeSuffix)) {
        name = name.slice(slotControlPrefix.length, -activeSuffix.length);
      } else if (includeOrphans && entry.isDirectory() && name.at(-7) === "-" && generationSuffix.test(name.slice(-6))) {
        name = name.slice(slotControlPrefix.length, -7);
      }
    }
    if (SlotSlugSchema.safeParse(name).success) names.add(name);
  }
  return [...names].sort();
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

/** Lock ordering for Slot writers: Project, Slot, then Workdirs root for publication only. */
export function withCurrentSlotPublicationLock<T>(workdirsRoot: string, cwd: string, run: () => T): T {
  const lockPath = path.join(workdirsRoot, ".wpkg-current-slot-prune.lock");
  assertNotFrozenLegacy([lockPath], cwd);
  return withFileLock(lockPath, run);
}

export function withSlotWriter<T>(slotDir: string, cwd: string, run: () => T): T {
  const currentDir = path.dirname(slotDir);
  const registryDir = path.dirname(currentDir);
  const lockPath = path.join(currentDir, `.wpkg-slot-${path.basename(slotDir)}.lock`);
  assertNotFrozenLegacy([currentDir, lockPath], cwd);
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

function isPendingSlotAlias(slotDir: string, active: string): boolean {
  const publicPointer = readSlotPointer(slotDir);
  return publicPointer?.name === path.basename(active) && !publicPointer.moved;
}

export function assertReplaceableSlot(slotDir: string, prior: SlotStorage | undefined): void {
  const publicOccupied = fs.lstatSync(slotDir, { throwIfNoEntry: false }) !== undefined;
  const active = activeSlotPath(slotDir);
  const anchorOccupied = fs.lstatSync(active, { throwIfNoEntry: false }) !== undefined;
  if (prior?.kind === "static" ||
      (prior?.kind === "managed" && prior.publicPointer === undefined && publicOccupied) ||
      (prior === undefined && (anchorOccupied || (publicOccupied && !isPendingSlotAlias(slotDir, active))))) {
    throw new WpkgError(EXIT_PRECONDITION, "REAL_PATH_CONFLICT", `Refused: '${slotDir}' is not a managed Current Slot pointer. Leave it untouched and use a new slot name.`, { slotDir });
  }
}

function writeSlotPointer(link: string, name: string, options: CreateLinkOptions, previous?: SlotPointer): SlotPointer {
  const parent = path.dirname(link);
  const staged = previous === undefined ? link : path.join(parent, `.wpkg-slot-publish-${randomUUID()}`);
  let kind = previous?.kind;
  if (kind === undefined && process.platform === "win32" && (options.env ?? process.env).WPKG_FORCE_JUNCTION === "1") kind = "junction";
  if (kind !== "junction") {
    try {
      fs.symlinkSync(name, staged, "dir");
      kind = "relative";
    } catch (err) {
      if (previous !== undefined || process.platform !== "win32" || !(err instanceof Error && "code" in err && err.code === "EPERM")) throw err;
      kind = "junction";
    }
  }
  if (kind === "junction") {
    fs.symlinkSync(path.join(fs.realpathSync(parent), name), staged, "junction");
  }
  if (previous !== undefined) {
    try {
      publishDirectoryPointer(staged, link);
    } finally {
      // POSIX consumes this link; cleanup must not invalidate a committed update.
      try { removeDirectoryLink(staged); } catch { /* hidden staged pointer */ }
    }
  }
  return { name, kind, moved: false };
}

function ensureSlotPointers(slotDir: string, prior: Extract<SlotStorage, { kind: "managed" }>, options: CreateLinkOptions): SlotPointer {
  const active = activeSlotPath(slotDir);
  // A legacy one-hop pointer is still authority for its exact generation.
  // Giving that same generation a stable anchor changes neither YAML nor out.
  const authority = prior.legacy ? writeSlotPointer(active, prior.authority.name, options)
    : prior.authority.moved ? writeSlotPointer(active, prior.authority.name, options, prior.authority)
    : prior.authority;
  const activeName = path.basename(active);
  if (prior.publicPointer?.name !== activeName || prior.publicPointer.moved) {
    writeSlotPointer(slotDir, activeName, options, prior.publicPointer);
  }
  return authority;
}

export function repairSlotPointers(slotDir: string, storage: SlotStorage, options: CreateLinkOptions): boolean {
  if (storage.kind !== "managed" || (!storage.needsRepair && !storage.legacy)) return false;
  assertReplaceableSlot(slotDir, storage);
  ensureSlotPointers(slotDir, storage, options);
  return true;
}

export function installSlotGeneration(
  slotDir: string, previous: SlotStorage | undefined, slotData: SlotYaml, targetOut: string,
  options: CreateLinkOptions,
  publication: { workdirsRoot: string; cwd: string; beforeActivation(generation: string): (() => void) | undefined },
) {
  const dir = fs.mkdtempSync(path.join(path.dirname(slotDir), generationPrefix(slotDir)));
  try {
    fs.writeFileSync(path.join(dir, "slot.yaml"), YAML.stringify(slotData), { encoding: "utf8", flag: "wx" });
    const outLink = createDirectoryLink(targetOut, path.join(dir, "out"), options);
    const recheck = publication.beforeActivation(path.basename(dir));
    withCurrentSlotPublicationLock(publication.workdirsRoot, publication.cwd, () => {
      recheck?.();
      const active = activeSlotPath(slotDir);
      if (previous?.kind === "managed") {
        const authority = ensureSlotPointers(slotDir, previous, options);
        writeSlotPointer(active, path.basename(dir), options, authority);
      } else {
        // The public alias initially dangles. Both public paths become reachable
        // together when the only mutable pointer (active) is published.
        const alreadyLinked = isPendingSlotAlias(slotDir, active);
        if (!alreadyLinked) writeSlotPointer(slotDir, path.basename(active), options);
        try {
          writeSlotPointer(active, path.basename(dir), options);
        } catch (error) {
          if (!alreadyLinked) removeDirectoryLink(slotDir);
          throw error;
        }
      }
    });
    return outLink;
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
