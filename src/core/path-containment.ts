import path from "node:path";

/** Lexical containment only; callers choose whether to canonicalize either input first. */
export function relativeWithin(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return relative;
}

export function pathContains(root: string, target: string): boolean {
  return relativeWithin(root, target) !== undefined;
}
