import path from "node:path";
import { z } from "zod";
import type { VolumeIdentifier } from "../schemas/blob-volume.ts";

const LinuxMountsSchema = z.object({
  filesystems: z.array(z.object({ target: z.string(), uuid: z.string().nullable() }).strict()),
}).strict();

export interface SystemVolumeMount {
  readonly mountRoot: string;
  readonly volume: VolumeIdentifier | { readonly kind: "macos-volume-uuid"; readonly id: string } | null;
}

function discoverWindowsVolumeMounts(): SystemVolumeMount[] {
  const proc = Bun.spawnSync(["mountvol.exe"], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`mountvol.exe failed (exit ${proc.exitCode})`);
  const mounts: SystemVolumeMount[] = [];
  let id: string | undefined;
  for (const line of proc.stdout.toString("utf8").split(/\r?\n/)) {
    const text = line.trim();
    const volume = /^\\\\\?\\Volume\{([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\}\\$/i.exec(text);
    if (volume?.[1] !== undefined) {
      id = volume[1];
    } else if (id !== undefined && /^[A-Za-z]:\\/.test(text)) {
      mounts.push({ mountRoot: path.resolve(text), volume: { kind: "windows-volume-guid", id } });
    } else {
      id = undefined;
    }
  }
  return mounts;
}

function discoverLinuxVolumeMounts(): SystemVolumeMount[] {
  const proc = Bun.spawnSync(["findmnt", "--json", "--list", "--output", "TARGET,UUID"], {
    stdout: "pipe", stderr: "pipe",
  });
  if (proc.exitCode !== 0) throw new Error(`findmnt failed (exit ${proc.exitCode})`);
  const parsed = LinuxMountsSchema.parse(JSON.parse(proc.stdout.toString("utf8")));
  return parsed.filesystems.flatMap(({ target, uuid }) =>
    path.isAbsolute(target)
      ? [{ mountRoot: path.resolve(target), volume: uuid ? { kind: "linux-filesystem-uuid", id: uuid } : null }]
      : [],
  );
}

function discoverMacVolumeMounts(roots: readonly string[]): SystemVolumeMount[] {
  const mounts: SystemVolumeMount[] = [];
  for (const mountRoot of roots) {
    const disk = Bun.spawnSync(["/usr/sbin/diskutil", "info", "-plist", mountRoot], {
      stdout: "pipe", stderr: "pipe",
    });
    if (disk.exitCode !== 0) {
      continue;
    }
    const mount = Bun.spawnSync(["/usr/bin/plutil", "-extract", "MountPoint", "raw", "-o", "-", "-"], {
      stdin: disk.stdout, stdout: "pipe", stderr: "pipe",
    });
    if (mount.exitCode !== 0 || mount.stdout.toString("utf8").trim() !== mountRoot) {
      continue;
    }
    const uuid = Bun.spawnSync(["/usr/bin/plutil", "-extract", "VolumeUUID", "raw", "-o", "-", "-"], {
      stdin: disk.stdout, stdout: "pipe", stderr: "pipe",
    });
    if (uuid.exitCode === 0) {
      const id = uuid.stdout.toString("utf8").trim();
      if (id) mounts.push({ mountRoot, volume: { kind: "macos-volume-uuid", id } });
    }
  }
  return mounts;
}

export function discoverSystemVolumes(macRoots: readonly string[] = []): SystemVolumeMount[] {
  switch (process.platform) {
    case "win32": return discoverWindowsVolumeMounts();
    case "linux": return discoverLinuxVolumeMounts();
    case "darwin": return discoverMacVolumeMounts(macRoots);
    default: return [];
  }
}
