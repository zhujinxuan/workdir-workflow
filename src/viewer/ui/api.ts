import type { ZodType, ZodTypeDef } from "zod";
import { ViewerErrorSchema, ViewerHandoffRequestSchema, ViewerHandoffSchema } from "../../schemas/viewer.ts";

async function readJson<T>(response: Response, schema: ZodType<T, ZodTypeDef, unknown>): Promise<T> {
  if (!response.ok) {
    const failure = ViewerErrorSchema.safeParse(await response.json().catch(() => undefined));
    throw new Error(failure.success ? failure.data.error.message : `Viewer request failed (${response.status})`);
  }
  const parsed = schema.safeParse(await response.json());
  if (!parsed.success) throw new Error("The Viewer returned unexpected data");
  return parsed.data;
}

export async function getJson<T>(url: string, schema: ZodType<T, ZodTypeDef, unknown>, signal: AbortSignal): Promise<T> {
  return readJson(await fetch(url, { signal, redirect: "error" }), schema);
}

export function artifactUrl(route: "" | "raw" | "parquet" | "gpkg", path: string, layer?: string): string {
  const params = new URLSearchParams({ path });
  if (layer !== undefined) params.set("layer", layer);
  return `/api/artifact${route === "" ? "" : `/${route}`}?${params}`;
}

export async function handoff(kind: "open-explorer" | "open-file", path: string): Promise<void> {
  const response = await fetch(`/api/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(ViewerHandoffRequestSchema.parse({ path })),
    redirect: "error",
  });
  await readJson(response, ViewerHandoffSchema);
}
