/**
 * Command-method capture (ticket 06, spec §3): bind the code state that
 * produced a command publication — the enclosing VCS repository (commit,
 * tree and hashed dirty overlays/deletions) or, when no VCS applies, a
 * canonical non-VCS code-file list of the producer step directory — plus the
 * applicable runtime/platform/dependency-lock environment.
 *
 * Capture is best-effort provenance of the producer's working sources at
 * publication time; it never executes the recorded command. Absolute machine
 * paths never enter the descriptor: repository identity is the origin URL
 * (or the repository root basename), overlay paths are repo-root-relative,
 * and code-file paths are producer-step-relative.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { sha256Hex } from './canonical.ts';
import { walkFiles } from './fsutil.ts';
import { canonicalListHash, descriptorOfAbs } from './verification.ts';
import { UsageRefusedError } from './contract.ts';
import type { ByteDescriptor, CommandMethod } from './schema.ts';

const toPosix = (p: string): string => p.split('\\').join('/');

/** Dependency-lock file names recognized for the environment block, in the
 *  walk order applied from the producer step up to the workdir root. */
const LOCK_FILE_NAMES = [
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'uv.lock',
  'poetry.lock',
];

interface VcsCapture {
  repo: string;
  commit: string;
  tree: string;
  dirty_overlays: ByteDescriptor[];
  dirty_overlays_sha256: string;
  dirty_deletions: string[];
  dirty_deletions_sha256: string;
}

/**
 * The VCS identity of the repository enclosing `stepDirAbs`, or undefined
 * when no repository (or an unborn HEAD) applies — the non-VCS code-file
 * list takes over in that case. Dirty state is hashed, not summarized: the
 * overlay/deletion lists bind every working-tree divergence from HEAD.
 */
function captureVcs(stepDirAbs: string): VcsCapture | undefined {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: stepDirAbs, encoding: 'utf8', windowsHide: true,
  });
  if (top.status !== 0 || !top.stdout.trim()) return undefined;
  const repoRoot = resolve(top.stdout.trim());
  // Further reads run against the repository root so porcelain paths are
  // repo-root-relative and machine-independent.
  const git = (args: string[]): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const commitOut = git(['rev-parse', 'HEAD']);
  if (commitOut.status !== 0 || !commitOut.stdout.trim()) return undefined;
  const treeOut = git(['rev-parse', 'HEAD^{tree}']);
  if (treeOut.status !== 0 || !treeOut.stdout.trim()) return undefined;
  const origin = git(['remote', 'get-url', 'origin']);
  const repo = origin.status === 0 && origin.stdout.trim() ? origin.stdout.trim() : basename(repoRoot);
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status.status !== 0) {
    throw new UsageRefusedError(
      `cannot read the git status of the repository at ${repoRoot}: ${status.stderr.trim()}`
        + ' — a command method binds the full dirty state, so publication cannot proceed without it',
    );
  }
  const overlayPaths = new Set<string>();
  const deletionPaths = new Set<string>();
  const entries = status.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue; // trailing NUL sentinel or malformed fragment
    const x = entry[0];
    const y = entry[1];
    const path1 = entry.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      // porcelain -z rename/copy entries carry the original path after the NUL
      const orig = entries[i + 1] ?? '';
      i += 1;
      if (path1) overlayPaths.add(path1);
      if (orig) deletionPaths.add(orig);
      continue;
    }
    if (x === 'D' || y === 'D') {
      if (path1) deletionPaths.add(path1);
      continue;
    }
    if (path1) overlayPaths.add(path1); // M/A/T/? — the worktree carries current bytes
  }
  const dirty_overlays: ByteDescriptor[] = [];
  for (const p of [...overlayPaths].sort()) {
    const abs = join(repoRoot, ...p.split('/'));
    try {
      dirty_overlays.push(descriptorOfAbs(p, abs));
    } catch {
      // vanished between status and read — it is a deletion now, not an overlay
      deletionPaths.add(p);
    }
  }
  const dirty_deletions = [...deletionPaths].sort();
  return {
    repo,
    commit: commitOut.stdout.trim(),
    tree: treeOut.stdout.trim(),
    dirty_overlays,
    dirty_overlays_sha256: canonicalListHash(dirty_overlays),
    dirty_deletions,
    dirty_deletions_sha256: canonicalListHash(dirty_deletions),
  };
}

/** Canonical non-VCS code identity: every file under the producer step
 *  directory as a sorted step-relative descriptor. */
function captureCodeFiles(stepDirAbs: string): ByteDescriptor[] {
  return walkFiles(stepDirAbs).map((f) => descriptorOfAbs(f.rel, f.abs));
}

/**
 * The applicable runtime/platform/dependency-lock environment observed by
 * the publishing CLI. The dependency lock is the nearest lock file between
 * the producer step and the workdir root (inclusive); absent locks omit the
 * field instead of inventing one.
 */
function captureEnvironment(workdirDir: string, stepDirAbs: string): CommandMethod['environment'] {
  const runtime = typeof process.versions.bun === 'string'
    ? `bun/${process.versions.bun}`
    : `node/${process.versions.node ?? 'unknown'}`;
  const platform = `${process.platform}/${process.arch}`;
  const stop = resolve(workdirDir);
  let dir = resolve(stepDirAbs);
  for (;;) {
    for (const name of LOCK_FILE_NAMES) {
      const abs = join(dir, name);
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      return {
        runtime,
        platform,
        dependency_lock: { path: toPosix(relative(stop, abs)), sha256: sha256Hex(readFileSync(abs)) },
      };
    }
    if (dir === stop) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { runtime, platform };
}

/**
 * The public capture entry point (ticket 06, spec §3): the closed command
 * method descriptor for one publication — ordered argv plus the code state
 * (VCS or canonical non-VCS list) and the applicable environment. Runs
 * outside the lock; git reads only, never the recorded command itself.
 */
export function captureCommandMethod(workdirDir: string, stepDirAbs: string, argv: string[]): CommandMethod {
  const vcs = captureVcs(stepDirAbs);
  return {
    kind: 'command',
    argv: [...argv],
    ...(vcs !== undefined ? { vcs } : { code_files: captureCodeFiles(stepDirAbs) }),
    environment: captureEnvironment(workdirDir, stepDirAbs),
  };
}
