import type { ZodType } from "zod";

export async function postPreviewResult(read: () => unknown, schema: ZodType<unknown>): Promise<void> {
  try {
    const json = JSON.stringify(schema.parse(await read()));
    if (Buffer.byteLength(json) > 32 * 1024 ** 2) throw new Error("Preview payload exceeds its byte budget");
    postMessage({ ok: true, json });
  } catch {
    postMessage({ ok: false });
  }
}
