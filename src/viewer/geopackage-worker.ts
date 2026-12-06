import { ViewerGeoPackageSchema } from "../schemas/viewer.ts";
import { readGeoPackage } from "./geopackage.ts";
import { postPreviewResult } from "./preview-worker-result.ts";

self.addEventListener("message", ({ data }: MessageEvent<{ absolute: string; layer?: string }>) => {
  postPreviewResult(() => readGeoPackage(data.absolute, data.layer), ViewerGeoPackageSchema);
}, { once: true });
