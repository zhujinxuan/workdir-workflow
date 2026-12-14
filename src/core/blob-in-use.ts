import fs from "node:fs";
import path from "node:path";
import { Sha256PrefixedSchema, type Sha256Prefixed } from "../schemas/package.ts";
import { localBlobPolicyDir } from "./blob-policy.ts";
import { withCurrentSlotPublicationLock } from "./current-slot.ts";
import { tryAcquireFileLock } from "./file-lock.ts";
import { assertNotFrozenLegacy } from "./freeze.ts";

function leaseDirectory(workdirsRoot: string, mode: "read" | "write"): string | undefined {
  const cache = localBlobPolicyDir(workdirsRoot, mode);
  if (cache === null) return;
  const directory = path.join(cache, "in-use");
  let stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (stat === undefined && mode === "write") {
    assertNotFrozenLegacy([directory], workdirsRoot);
    fs.mkdirSync(directory);
    stat = fs.lstatSync(directory);
  }
  if (stat === undefined) return;
  if (!stat.isDirectory()) throw new Error(`Expected an ordinary Source-use lease directory at '${directory}'`);
  return directory;
}

/** The publication lock is held only while making the lease visible, never during consumption. */
export function acquireBlobUseLease(
  workdirsRoot: string, cwd: string, digests: ReadonlySet<Sha256Prefixed>,
): Disposable | undefined {
  if (digests.size === 0) return;
  return withCurrentSlotPublicationLock(workdirsRoot, cwd, () => {
    const directory = leaseDirectory(workdirsRoot, "write");
    if (directory === undefined) throw new Error("Could not create local Source-use lease directory");
    assertNotFrozenLegacy([directory], workdirsRoot);
    const base = path.join(directory, crypto.randomUUID());
    const lock = `${base}.lock`;
    const record = `${base}.json`;
    const stage = `${base}.stage`;
    const release = tryAcquireFileLock(lock, true);
    if (!release) throw new Error(`Could not acquire Source-use lease '${lock}'`);
    try {
      fs.writeFileSync(stage, JSON.stringify([...digests]), { flag: "wx", mode: 0o600 });
      fs.renameSync(stage, record);
    } catch (error) {
      release();
      throw error;
    }
    return {
      [Symbol.dispose]() {
        try {
          fs.rmSync(record, { force: true });
        } catch {
          // An abandoned record is inert once the OS lease is no longer held.
          return;
        } finally {
          release();
        }
        try {
          fs.rmSync(lock, { force: true });
        } catch {
          // A read-only plan may be concurrently probing the inert lock file.
        }
      },
    };
  });
}

export type ActiveBlobUses =
  | { readonly state: "known"; readonly digests: ReadonlySet<Sha256Prefixed> }
  | { readonly state: "unknown"; readonly reason: string };

const LeaseDigestsSchema = Sha256PrefixedSchema.array().nonempty();

/** A read-only snapshot. Execution refreshes it inside the final publication lock. */
export function readActiveBlobUses(workdirsRoot: string): ActiveBlobUses {
  try {
    const digests = new Set<Sha256Prefixed>();
    const directory = leaseDirectory(workdirsRoot, "read");
    if (directory === undefined) return { state: "known", digests };
    for (const name of fs.readdirSync(directory)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      const record = path.join(directory, name);
      const release = tryAcquireFileLock(path.join(directory, `${name.slice(0, -5)}.lock`), false);
      if (release) {
        release();
        continue; // Process exit, including a killed CLI, has released the lease.
      }
      const stat = fs.lstatSync(record, { throwIfNoEntry: false });
      if (stat === undefined) continue; // The consumer has completed since readdir.
      if (release === null || !stat.isFile() || stat.nlink !== 1) {
        throw new Error(`Could not verify Source-use lease record '${record}'`);
      }
      let raw: string;
      try {
        raw = fs.readFileSync(record, "utf8");
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
        throw error;
      }
      for (const digest of LeaseDigestsSchema.parse(JSON.parse(raw))) digests.add(digest);
    }
    return { state: "known", digests };
  } catch (error) {
    return { state: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}
