import { hostname } from "node:os";
import path from "node:path";
import type { VolumeBinding, VolumeBlobLocation, VolumeIdentifier } from "../schemas/blob-volume.ts";
import { BlobSourceError, type BlobByteReader, type BlobCandidate } from "./blob-read.ts";
import { discoverSystemVolumes, type SystemVolumeMount } from "./system-volumes.ts";

function sameVolume(a: SystemVolumeMount["volume"], b: VolumeIdentifier): boolean {
  return a?.kind === b.kind && a.id.toLowerCase() === b.id.toLowerCase();
}

export function volumeBlobCandidate(
  location: VolumeBlobLocation,
  bindings: readonly VolumeBinding[] | undefined,
  openLocalBlob: (root: string, relativePath: string) => Promise<BlobByteReader>,
): BlobCandidate {
  return {
    location,
    async open() {
      const host = location.host.toLowerCase();
      if (host !== hostname().toLowerCase() &&
          !bindings?.some(binding => binding.host.toLowerCase() === host && sameVolume(binding.volume, location.volume))) {
        throw new BlobSourceError("invalid_location", `Volume registered on ${location.host} is not explicitly bound on this host`);
      }
      const systemKind = process.platform === "win32" ? "windows-volume-guid"
        : process.platform === "linux" ? "linux-filesystem-uuid" : undefined;
      if (location.volume.kind !== systemKind) {
        throw new BlobSourceError("unavailable", `Volume type ${location.volume.kind} cannot be resolved on ${process.platform}`);
      }

      let mounts: SystemVolumeMount[];
      try {
        mounts = discoverSystemVolumes();
      } catch (error) {
        throw new BlobSourceError("unavailable", `Could not query system volumes: ${error instanceof Error ? error.message : String(error)}`);
      }
      const matches = mounts.filter(mount => sameVolume(mount.volume, location.volume));
      if (matches.length === 0) {
        throw new BlobSourceError("unavailable", `No mounted volume matches ${location.volume.kind} ${location.volume.id}`);
      }
      const mountRoot = matches[0]!.mountRoot;
      if (matches.some(mount => path.relative(mountRoot, mount.mountRoot) !== "") ||
          mounts.some(mount => path.relative(mountRoot, mount.mountRoot) === "" && !sameVolume(mount.volume, location.volume))) {
        throw new BlobSourceError("invalid_location", `System mount resolution is ambiguous for ${location.volume.kind} ${location.volume.id}`);
      }
      return openLocalBlob(mountRoot, location.path);
    },
  };
}
