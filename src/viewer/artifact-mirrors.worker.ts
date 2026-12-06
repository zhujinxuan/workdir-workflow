import { z } from "zod";
import { discoverMirrors } from "../core/blobs.ts";
import { loadWpkgConfig } from "../core/config.ts";
import { ArtifactMirrorRootsSchema } from "./artifact-path.ts";
import { postPreviewResult } from "./preview-worker-result.ts";

const MirrorEnvSchema = z.object({
  WPKG_CONFIG: z.string().optional(),
  WPKG_MIRROR_SCAN_DIRS: z.string().optional(),
}).strict();

self.onmessage = (event: MessageEvent<unknown>) => {
  void postPreviewResult(() => {
    const env = MirrorEnvSchema.parse(event.data);
    const { config } = loadWpkgConfig(undefined, env);
    return discoverMirrors(config, env).flatMap((mirror) => mirror.online && mirror.mirrorRoot !== undefined
      ? [{ root: mirror.mirrorRoot, mountRoot: mirror.mountRoot }]
      : []);
  }, ArtifactMirrorRootsSchema);
};
