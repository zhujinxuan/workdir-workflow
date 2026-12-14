import { hostname } from "node:os";
import type { HostBlobLocation } from "../schemas/blob-host.ts";
import { BlobSourceError, type BlobByteReader, type BlobCandidate } from "./blob-read.ts";

export function hostBlobCandidate(
  location: HostBlobLocation,
  roots: Readonly<Record<string, string>> | undefined,
  openLocalBlob: (root: string, relativePath: string) => Promise<BlobByteReader>,
): BlobCandidate {
  return {
    location,
    async open() {
      if (hostname().toLowerCase() !== location.host.toLowerCase()) {
        throw new BlobSourceError("unavailable", "Blob location is registered to a different host");
      }
      if (roots === undefined || !Object.hasOwn(roots, location.root)) {
        throw new BlobSourceError("invalid_location", "Blob root is not configured on this host");
      }
      const root = roots[location.root]!;
      if (/^[\\/]{2}/.test(root) || /^[a-z]:($|[^\\/])/i.test(root)) {
        throw new BlobSourceError("invalid_location", "Blob root must name a local directory, not a network or drive-relative path");
      }
      return openLocalBlob(root, location.path);
    },
  };
}
