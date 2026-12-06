import fs from "node:fs";
import path from "node:path";
import { assertNotFrozenLegacy, isFrozenLegacyDir } from "./freeze.ts";

function assertNoNestedFrozenDirs(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    // Like removal, walk real directories only; unlinking an alias does not touch its target.
    if (!entry.isDirectory()) continue;
    const child = path.join(dir, entry.name);
    if (isFrozenLegacyDir(child)) assertNotFrozenLegacy([child], child);
    assertNoNestedFrozenDirs(child);
  }
}

/** Finish the freeze preflight for a recursive cleanup before deleting any entries. */
export function assertDraftTreeRemovable(target: string, cwd: string): void {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  assertNotFrozenLegacy([stat?.isSymbolicLink() ? path.dirname(target) : target], cwd);
  if (stat?.isDirectory()) assertNoNestedFrozenDirs(target);
}
