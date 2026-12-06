import { z } from "zod";
import type { ViewerTiandituStatus } from "../schemas/viewer.ts";

const IntegerParameter = z.string().regex(/^(0|[1-9]\d{0,5})$/).transform(Number);
export const TiandituTileQuerySchema = z.object({
  layer: z.enum(["vector", "labels"]),
  x: IntegerParameter,
  y: IntegerParameter,
  z: IntegerParameter.pipe(z.number().max(18)),
}).strict().refine(({ x, y, z }) => x < 2 ** z && y < 2 ** z, "Tile is outside this zoom level");
type Tile = z.infer<typeof TiandituTileQuerySchema>;
export type FetchTianditu = (url: URL, init: RequestInit) => Promise<Response>;

const PROBE_TILE: Tile = { layer: "vector", x: 0, y: 0, z: 0 };
const TILE_MAX_BYTES = 1024 * 1024;
const RASTER_MIME_TYPES: Readonly<Partial<Record<string, true>>> = {
  "image/png": true, "image/jpeg": true, "image/webp": true, "image/gif": true,
};

export function createTianditu(key: string | undefined, upstream: FetchTianditu) {
  const token = key?.trim();

  async function fetchTile(tile: Tile, referer: string, signal: AbortSignal) {
    if (!token) return { status: "unconfigured", reason: "missing-key" } as const;
    const url = new URL("https://t0.tianditu.gov.cn/DataServer");
    url.search = new URLSearchParams({
      T: tile.layer === "vector" ? "vec_w" : "cva_w",
      x: String(tile.x), y: String(tile.y), l: String(tile.z), tk: token,
    }).toString();
    try {
      const response = await upstream(url, {
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
        headers: { Referer: referer },
      });
      const mime = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
      const length = Number(response.headers.get("Content-Length"));
      if (response.ok && response.body && mime && RASTER_MIME_TYPES[mime] === true && length <= TILE_MAX_BYTES) {
        return { status: "available", body: response.body, mime } as const;
      }
      await response.body?.cancel();
      return {
        status: "unavailable", reason: response.status === 403 || response.status === 418 ? "rejected" : "network",
      } as const;
    } catch {
      return { status: "unavailable", reason: "network" } as const;
    }
  }

  return {
    async status(referer: string, signal: AbortSignal): Promise<ViewerTiandituStatus> {
      const result = await fetchTile(PROBE_TILE, referer, signal);
      if (result.status !== "available") return result;
      await result.body.cancel();
      return { status: "available" };
    },
    async tile(tile: Tile, referer: string, signal: AbortSignal): Promise<Response | undefined> {
      const result = await fetchTile(tile, referer, signal);
      if (result.status !== "available") return undefined;
      let bytes = 0;
      const body = result.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(value, controller) {
          bytes += value.byteLength;
          if (bytes > TILE_MAX_BYTES) controller.error(new Error("Basemap tile exceeds its byte budget"));
          else controller.enqueue(value);
        },
      }));
      return new Response(body, { headers: {
        "Content-Type": result.mime,
        "Cache-Control": "no-store",
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
      } });
    },
  };
}
